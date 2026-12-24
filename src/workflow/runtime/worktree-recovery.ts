import type { Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { WorktreeLedger } from './worktree-schema.js';
import { ConfigurationError } from './configuration-error.js';
import type { ReadFileResult } from './file-model.js';
import { replaceFile, snapshotFile } from './files.js';
import { digest } from './json.js';

type WorktreeCache = WorktreeLedger['caches'][string];

/** `lstat`, or undefined when nothing is there. @internal */
export async function lstatIfPresent(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  });
}

/**
 * The reason of the lock that `git worktree add` holds on a registration until its checkout is
 * complete. `WorktreeGit` fixes the locale, so Git never translates it. @internal
 */
export const creationLockReason = 'initializing';

/** A cache directory name: `RunWorktrees` names each cache by a SHA-256 digest. */
const cacheName = /^[0-9a-f]{64}$/u;

/**
 * Whether the directory of a ledger cache exists, after checking that quiet-choir may delete it
 * without Git. The record is the operator's own state and its namespace a schema-validated UUID, so
 * these structural checks only keep a corrupt ledger from having anything deleted but a cache that
 * `RunWorktrees` could have created: an absolute root; a path that is exactly
 * `<root>/<runId>-<namespace>/<sha256 hex>`, keyed by its own digest; a namespace and a cache that
 * are real directories, not symbolic links. Throws when one fails. @internal
 */
export async function ownedCacheExists(
  ledger: WorktreeLedger,
  runId: string,
  cache: WorktreeCache,
): Promise<boolean> {
  const refuse = (reason: string): never => {
    throw new Error(`${reason}; quiet-choir refuses to delete it.`);
  };
  const { path } = cache;
  const namespace = join(ledger.root, `${runId}-${ledger.namespace}`);
  if (!isAbsolute(ledger.root)) refuse(`Worktree root ${ledger.root} of ${path} is not absolute`);
  if (path !== join(namespace, basename(path)))
    refuse(`Worktree cache ${path} is outside ${namespace}`);
  if (!cacheName.test(basename(path)))
    refuse(`Worktree cache ${path} is not named by a SHA-256 digest`);
  if (ledger.caches[digest(path)] !== cache)
    refuse(`Worktree cache ${path} does not match its ledger key`);
  const directory = await lstatIfPresent(namespace);
  if (!directory) return false;
  if (!directory.isDirectory()) refuse(`Worktree namespace ${namespace} is not a directory`);
  const entry = await lstatIfPresent(path);
  if (!entry) return false;
  if (!entry.isDirectory()) refuse(`Worktree cache ${path} is not a directory`);
  return true;
}

/**
 * Delete what is left of a checkout that lost its `.git` file, or that Git did not finish removing.
 * Git refuses such a directory, but it removes the registration once the directory is gone. Never
 * call it for a checkout that may still be used. @internal
 */
export async function deleteOwnedCache(
  ledger: WorktreeLedger,
  runId: string,
  cache: WorktreeCache,
): Promise<void> {
  if (await ownedCacheExists(ledger, runId, cache))
    await rm(cache.path, { recursive: true, force: true });
}

/** Whether a checkout has no `.git` file, as when its removal or creation was stopped. @internal */
export async function isUnlinked(path: string): Promise<boolean> {
  return (await lstatIfPresent(join(path, '.git'))) === undefined;
}

/** The checkout that a registration belongs to, or undefined when it names none. */
async function registeredCheckout(metadata: string): Promise<string | undefined> {
  const backlink = await readFile(join(metadata, 'gitdir'), 'utf8').catch(() => undefined);
  if (!backlink?.trim()) return undefined;
  const checkout = dirname(resolve(metadata, backlink.trimEnd()));
  return realpath(checkout).catch(() => checkout);
}

/**
 * Put the `.git` file of the checkout at `path` back when it names the registration of another
 * checkout, as after a copy of a whole linked worktree. Every Git command in the checkout would
 * otherwise change the `HEAD` and the index of that other one, which is usually the user's. Reads two
 * small files when nothing is wrong. Returns the other checkout, or undefined. @internal
 */
export async function repairGitFile(path: string, common: string): Promise<string | undefined> {
  const file = join(path, '.git');
  // A directory here, or no file, is a repository of its own or none, and never the user's.
  const pointer = await readFile(file, 'utf8').catch(() => undefined);
  const target = /^gitdir: (.+)\n?$/u.exec(pointer ?? '')?.[1];
  const other = target && (await registeredCheckout(resolve(path, target)));
  if (!other || other === path) return undefined;
  const registrations = join(common, 'worktrees');
  for (const name of await readdir(registrations)) {
    const metadata = join(registrations, name);
    if ((await registeredCheckout(metadata)) !== path) continue;
    const temporary = `${file}-${randomUUID()}`;
    try {
      await writeFile(temporary, `gitdir: ${metadata}\n`, { flag: 'wx' });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    return other;
  }
  throw new ConfigurationError(
    `The .git file in the worktree checkout ${path} is that of ${other}, and the checkout has no registration of its own. Delete the directory and resume.`,
  );
}

// `.git`, `gitdir` and `commondir` are all small control files Git itself writes atomically.
// A missing file is a normal race with Git's own writer (never linked yet); a non-regular file
// (symlink, directory, FIFO, …) or a validation failure inside `snapshotFile` (over the byte
// limit, not valid UTF-8) means something other than Git wrote it and is registration corruption,
// not a filesystem crash. Cancellation and infrastructure failures (EACCES, EIO, EMFILE, …) are
// reported as-is so they are never retried or journaled as workflow data.
async function registrationFile(
  path: string,
  signal: AbortSignal,
): Promise<ReadFileResult | undefined> {
  const info = await lstatIfPresent(path);
  if (info === undefined) return undefined;
  if (!info.isFile())
    throw new ConfigurationError('Interrupted worktree registration file is malformed.');
  try {
    return await snapshotFile(path, 4096, signal);
  } catch (error) {
    if (signal.aborted || (error instanceof Error && 'code' in error)) throw error;
    throw new ConfigurationError('Interrupted worktree registration file is malformed.', {
      cause: error,
    });
  }
}

async function regularText(path: string, signal: AbortSignal): Promise<string | undefined> {
  return (await registrationFile(path, signal))?.content;
}

/** Publish a repaired control file, keeping a mid-flight change a configuration failure too. */
async function replaceRegistrationFile(
  path: string,
  content: string,
  expected: ReadFileResult,
  signal: AbortSignal,
): Promise<void> {
  try {
    await replaceFile(path, content, { ifMatch: expected.sha256 }, signal);
  } catch (error) {
    if (signal.aborted || (error instanceof Error && 'code' in error)) throw error;
    throw new ConfigurationError('Interrupted worktree registration changed.', { cause: error });
  }
}

/**
 * Whether a checkout that Git does not list lost its registration: Git had not linked it yet, or its
 * `.git` file names a registration of this repository that is gone. A checkout linked to anything
 * else is not ours to judge. @internal
 */
export async function lostRegistration(
  path: string,
  common: string,
  signal: AbortSignal,
): Promise<boolean> {
  const pointer = await regularText(join(path, '.git'), signal);
  if (pointer === undefined) return true;
  const target = /^gitdir: (.+)\n?$/u.exec(pointer)?.[1];
  if (target === undefined) return false;
  const metadata = resolve(path, target);
  return (
    dirname(metadata) === join(common, 'worktrees') &&
    (await lstatIfPresent(metadata)) === undefined
  );
}

// A path below a file, a symlink loop, or a directory that disappears between two checks is
// validation, not a filesystem crash: surface it the same way as every other pre-launch
// registration check.
const missingMetadataCodes = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

/** `lstat`, or undefined when nothing is there. A path below a file or a symlink loop is refused. */
async function metadataLstat(path: string): Promise<Stats | undefined> {
  try {
    return await lstatIfPresent(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && missingMetadataCodes.has(error.code as string))
      throw new ConfigurationError('Interrupted worktree metadata is missing.', { cause: error });
    throw error;
  }
}

async function metadataRealpath(path: string): ReturnType<typeof realpath> {
  try {
    return await realpath(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && missingMetadataCodes.has(error.code as string))
      throw new ConfigurationError('Interrupted worktree metadata is missing.', { cause: error });
    throw error;
  }
}

/** Reconcile one narrow Git add interruption, only after prior process ownership is recovered. @internal */
export async function repairWorktreeRegistrations(
  ledger: WorktreeLedger,
  runId: string,
  common: string,
  signal: AbortSignal,
): Promise<string[]> {
  const repaired: string[] = [];
  const ownedRoot = join(ledger.root, `${runId}-${ledger.namespace}`);
  for (const cache of Object.values(ledger.caches)) {
    if (cache.state !== 'planned') continue;
    const part = relative(ownedRoot, cache.path);
    if (!part || isAbsolute(part) || part === '..' || part.startsWith(`..${sep}`))
      throw new ConfigurationError('Interrupted worktree cache escaped its run directory.');
    const pointer = await regularText(join(cache.path, '.git'), signal);
    if (!pointer) continue; // Git had not linked this checkout yet.
    const match = /^gitdir: (.+)\n?$/u.exec(pointer);
    if (!match?.[1])
      throw new ConfigurationError('Interrupted worktree has an invalid Git pointer.');
    const metadata = resolve(cache.path, match[1]);
    const info = await metadataLstat(metadata);
    if (info === undefined) {
      // Git was killed while it undid this creation, after it had deleted the registration. The next
      // use or removal of the checkout deletes the rest.
      if (await lostRegistration(cache.path, common, signal)) continue;
      throw new ConfigurationError('Interrupted worktree metadata is missing.');
    }
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      dirname(metadata) !== join(common, 'worktrees') ||
      (await metadataRealpath(metadata)) !== metadata
    )
      throw new ConfigurationError(
        'Interrupted worktree metadata escaped its recorded repository.',
      );
    const backlink = await regularText(join(metadata, 'gitdir'), signal);
    if (backlink?.trimEnd() !== join(cache.path, '.git'))
      throw new ConfigurationError(
        'Interrupted worktree registration has a different checkout owner.',
      );
    const path = join(metadata, 'commondir');
    const content = await regularText(path, signal);
    // Both exact links above prove this planned registration's owner; only its commondir is
    // still unverified. Git itself only ever leaves it at the expected value or, if interrupted
    // mid-write, empty (which makes even unrelated `git worktree add` calls fail, and which Git's
    // own repair cannot read either) — that empty case alone is repaired. Anything else, missing
    // or corrupt, is registration data this recovery cannot trust.
    if (content?.trimEnd() === '../..') continue;
    // Git was killed before it wrote commondir. It can still list this registration, so the next
    // use or removal of the checkout discards both.
    if (
      content === undefined &&
      (await regularText(join(metadata, 'locked'), signal))?.trimEnd() === creationLockReason
    )
      continue;
    if (content !== '')
      throw new ConfigurationError('Interrupted worktree registration has an invalid commondir.');
    const expected = await registrationFile(path, signal);
    if (expected?.content !== '')
      throw new ConfigurationError('Interrupted worktree registration changed.');
    await replaceRegistrationFile(path, '../..\n', expected, signal);
    repaired.push(cache.path);
  }
  return repaired;
}
