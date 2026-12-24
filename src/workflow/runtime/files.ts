import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { syncDirectory, syncHandle } from './storage-io.js';
import { FileEffectError, fileFailure } from './file-error.js';
import type { ReadFileResult, WriteFileOptions, WriteFileResult } from './file-model.js';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
/** @internal */
export const readFileOptionsSchema = z.strictObject({
  maxBytes: z.number().int().positive().max(2_147_483_647).optional(),
  allowOutsideCwd: z.boolean().optional(),
  onError: z.enum(['throw', 'return']).optional(),
});
/** @internal */
export const writeFileOptionsSchema = z.strictObject({
  ifMatch: sha256.nullable().optional(),
  allowOutsideCwd: z.boolean().optional(),
  onError: z.enum(['throw', 'return']).optional(),
});
/** @internal */
export const readFileResultSchema = z.object({ content: z.string(), sha256 });
/** @internal */
export const writeFileResultSchema = z.object({
  path: z.string(),
  sha256,
  bytes: z.number().int().nonnegative(),
  previousSha256: sha256.nullable(),
});
/** @internal */
export function fileDigest(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}
function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
/** Whether a path is `cwd` or lies in it, by name. @internal */
export function contained(cwd: string, path: string): boolean {
  const rel = relative(cwd, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
/** Resolve existing symlinks, including parents of a target which does not exist yet. */
async function canonical(target: string, label: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (error) {
    if (!missing(error)) throw error;
    // A dangling symlink is not a missing regular file and must not be replaced implicitly.
    const info = await lstat(target).catch((cause: unknown) => {
      if (!missing(cause)) throw cause;
      return null;
    });
    if (info?.isSymbolicLink())
      throw new FileEffectError('not-regular', label, 'Dangling file symlinks are unsupported.', {
        cause: error,
      });
    const parent = dirname(target);
    if (parent === target) throw error;
    return resolve(await canonical(parent, label), basename(target));
  }
}
/**
 * The canonical path, or the lexical one with the error that kept it from resolving. A path that
 * may not be used at all, because it is invalid or outside cwd, throws instead.
 */
async function resolveFile(
  cwd: string,
  path: string,
  allowOutsideCwd: boolean,
): Promise<{ readonly path: string; readonly error?: Error }> {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0'))
    throw new Error('File path must be a nonempty string without NUL.');
  const lexical = resolve(cwd, path);
  if (!allowOutsideCwd && !contained(cwd, lexical))
    throw new Error('File path escapes cwd; allowOutsideCwd is required.');
  let resolved: string;
  try {
    resolved = await canonical(lexical, path);
  } catch (error) {
    return { path: lexical, error: error as Error };
  }
  if (!allowOutsideCwd && !contained(cwd, resolved))
    throw new Error('File symlink target escapes cwd; allowOutsideCwd is required.');
  return { path: resolved };
}
/** The canonical path; one that does not resolve throws. @internal */
export async function filePath(
  cwd: string,
  path: string,
  allowOutsideCwd = false,
): Promise<string> {
  const { path: resolved, error } = await resolveFile(cwd, path, allowOutsideCwd);
  if (error !== undefined) throw error;
  return resolved;
}
/** What one file effect works on. @internal */
export interface FileTarget {
  /** The canonical path, or the lexical one when it did not resolve; part of the step's identity. */
  readonly path: string;
  /** Why the path did not resolve. */
  readonly unresolved?: Error;
  /**
   * Do one attempt's file work on `path`, and name its failure by the path the workflow passed.
   * A path that did not resolve is never opened: it may lead outside cwd. The attempt resolves it
   * again, so a retry sees a repaired one, but only the path in the step's identity is used.
   */
  readonly attempt: <T>(signal: AbortSignal, work: (path: string) => Promise<T>) => Promise<T>;
}
/**
 * Resolve the path of a file effect. An invalid path or one outside cwd throws, before the effect
 * starts; one that does not resolve is the effect's own failure. @internal
 */
export async function fileTarget(
  verb: 'read' | 'write',
  cwd: string,
  path: string,
  allowOutsideCwd = false,
): Promise<FileTarget> {
  const first = await resolveFile(cwd, path, allowOutsideCwd);
  return {
    path: first.path,
    ...(first.error === undefined ? {} : { unresolved: fileFailure(verb, path, first.error) }),
    attempt: async (signal, work) => {
      try {
        if (first.error !== undefined) {
          // No containment check: only the path in the identity is used, and it has passed one.
          const again = await resolveFile(cwd, path, true);
          if (again.error !== undefined) throw again.error;
          if (again.path !== first.path) throw first.error;
        }
        return await work(first.path);
      } catch (error) {
        throw fileFailure(verb, path, error, signal);
      }
    },
  };
}
async function regular(path: string, label: string) {
  const notRegular = (options?: ErrorOptions): FileEffectError =>
    new FileEffectError('not-regular', label, 'File effects require a regular file.', options);
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  ).catch(async (error: unknown) => {
    // A socket cannot be opened at all, and a directory perhaps not by this user.
    const info = await lstat(path).catch(() => null);
    if (info !== null && !info.isFile()) throw notRegular({ cause: error });
    throw error;
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw notRegular();
    return { handle, info };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
/**
 * Bounded actual read, independent of a potentially stale stat size. `label` names the file in
 * failures: the path as the workflow passed it. @internal
 */
export async function snapshotFile(
  path: string,
  maxBytes: number,
  signal: AbortSignal,
  label: string = path,
): Promise<ReadFileResult> {
  const tooLarge = (): FileEffectError =>
    new FileEffectError(
      'too-large',
      label,
      `File exceeds its ${String(maxBytes)}-byte snapshot limit.`,
    );
  const { handle, info } = await regular(path, label);
  try {
    if (info.size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      signal.throwIfAborted();
      const buffer = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - bytes));
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > maxBytes) throw tooLarge();
      chunks.push(buffer.subarray(0, bytesRead));
    }
    const content = Buffer.concat(chunks);
    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new FileEffectError(
        'not-utf8',
        label,
        'File is not valid UTF-8; use a local callback for binary content.',
        { cause: error },
      );
    }
    return { content: decoded, sha256: fileDigest(content) };
  } finally {
    await handle.close();
  }
}
async function currentFile(
  path: string,
  signal: AbortSignal,
  label: string,
): Promise<{ sha256: string; mode: number } | null> {
  const opened = await regular(path, label).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return null;
  });
  if (!opened) return null;
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await opened.handle.read(buffer);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return { sha256: hash.digest('hex'), mode: opened.info.mode & 0o777 };
  } finally {
    await opened.handle.close();
  }
}
/**
 * The permissions of what a write creates: `private` lets only the owner in (0600 for a file, 0700
 * for a directory), and `umask` leaves them to the process's umask, as Git and Node do. @internal
 */
export type CreationModes = 'private' | 'umask';
const creationModes = {
  private: { file: 0o600, directory: 0o700 },
  umask: { file: 0o666, directory: 0o777 },
} as const;
async function parents(path: string, modes: CreationModes): Promise<void> {
  const parent = dirname(path);
  if (parent === path) return;
  try {
    await mkdir(path, { mode: creationModes[modes].directory });
    await syncDirectory(parent);
  } catch (error) {
    if (missing(error)) {
      await parents(parent, modes);
      await parents(path, modes);
    } else if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
}
/** The refusal of a write whose `ifMatch` baseline met other content, or no file, at `label`. */
function ifMatchFailure(
  prefix: string,
  label: string,
  expected: string | null,
  found: string | null,
  options?: ErrorOptions & { readonly code?: string },
): FileEffectError {
  const [reason, what] =
    expected === null
      ? ([
          'exists',
          `already exists${found === null ? '' : ` (sha256 ${found})`}; ifMatch: null creates only a missing file.`,
        ] as const)
      : found === null
        ? (['missing', `is missing; ifMatch expected sha256 ${expected}.`] as const)
        : (['changed', `has sha256 ${found}, not the expected ${expected}.`] as const);
  return new FileEffectError(reason, label, `${prefix} ${label} ${what}`, {
    ...options,
    // A creator that won the race may leave nothing to read, so only a real answer is recorded.
    foundSha256: expected === null && found === null ? undefined : found,
  });
}
/**
 * Atomic publication with an optimistic baseline check; not a lock against external writers.
 * `label` names the file in failures: the path as the workflow passed it. `modes` applies to a new
 * file and the parents it needs; an existing file keeps its mode. @internal
 */
export async function replaceFile(
  path: string,
  content: string,
  options: WriteFileOptions,
  signal: AbortSignal,
  label: string = path,
  modes: CreationModes = 'private',
): Promise<WriteFileResult> {
  const bytes = Buffer.from(content);
  const sha256 = fileDigest(bytes);
  const before = await currentFile(path, signal, label);
  const receipt = { path, sha256, bytes: bytes.length, previousSha256: before?.sha256 ?? null };
  if (before?.sha256 === sha256) return receipt;
  if (options.ifMatch !== undefined && options.ifMatch !== (before?.sha256 ?? null))
    throw ifMatchFailure('File ifMatch failed:', label, options.ifMatch, before?.sha256 ?? null);
  const raced = 'File ifMatch failed before publication: baseline changed;';
  await parents(dirname(path), modes);
  const temporary = resolve(dirname(path), `.quiet-choir-${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, 'wx', before?.mode ?? creationModes[modes].file);
    try {
      if (before) await handle.chmod(before.mode);
      await handle.writeFile(bytes);
      await syncHandle(handle);
    } finally {
      await handle.close();
    }
    signal.throwIfAborted();
    if (options.ifMatch !== undefined) {
      const current = await currentFile(path, signal, label);
      if (current?.sha256 === sha256) return { ...receipt, previousSha256: current.sha256 };
      if ((current?.sha256 ?? null) !== options.ifMatch)
        throw ifMatchFailure(raced, label, options.ifMatch, current?.sha256 ?? null);
    }
    if (options.ifMatch === null)
      await link(temporary, path).catch(async (error: unknown) => {
        // A creator raced the check above; name what it published rather than the temporary file.
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
        const winner = await currentFile(path, signal, label).catch(() => null);
        throw ifMatchFailure(raced, label, null, winner?.sha256 ?? null, {
          cause: error,
          code: error.code,
        });
      });
    else await rename(temporary, path);
    await syncDirectory(dirname(path));
    return receipt;
  } finally {
    await rm(temporary, { force: true });
  }
}
