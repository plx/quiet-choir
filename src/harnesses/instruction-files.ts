import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { Dirent } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { InstructionSource } from '../harness-kit.js';

/*
 * Shared file inspection for the native instruction detectors (Codex and Claude). Detection records
 * paths and digests only, never contents, and turns read problems into warnings: only an abort of
 * the caller's signal rejects.
 */

/**
 * Files of one sort (skills, and for Claude also rules, commands and imports) listed individually
 * per detection before the remainder is only counted. @internal
 */
export const maxListed = 64;

/**
 * Directory levels below a skill root that are searched for SKILL.md files. Measured against
 * codex-cli 0.157.1 to 0.180.0 (contract case codex-restricted-skill-layout): a skill directory six
 * levels below the root loads, one seven levels below does not. @internal
 */
export const maxSkillDepth = 6;

/** Directories read per skill or rule root before the listing stops with a warning. */
const maxDirectories = 2000;

/**
 * The home directory a child with this environment resolves. An unset or empty HOME resolves to the
 * OS account home, not to the parent process's own (possibly overridden) HOME. @internal
 */
export function userHomeOf(env: Readonly<Record<string, string | undefined>>): string {
  const home = env['HOME'];
  return home === undefined || home === '' ? accountHome() : home;
}

/** The account's home directory from the OS user database, independent of the HOME variable. */
function accountHome(): string {
  try {
    const { homedir: account } = userInfo();
    if (account !== '') return account;
  } catch {
    // userInfo throws when the user database has no entry for the uid.
  }
  return homedir();
}

/** Whether a filesystem error means the path does not exist. @internal */
export const absent = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error.code === 'ENOENT' || error.code === 'ENOTDIR');

/** The type of `path`, following symbolic links; only unexpected errors reject. @internal */
export async function kindOf(path: string): Promise<'file' | 'directory' | 'absent' | 'other'> {
  try {
    const entry = await stat(path);
    return entry.isFile() ? 'file' : entry.isDirectory() ? 'directory' : 'other';
  } catch (error) {
    if (absent(error)) return 'absent';
    throw error;
  }
}

const nonWhitespace = /[^\p{White_Space}]/u;

/** One inspected instruction file. @internal */
export interface InspectedFile {
  /** SHA-256 hex digest of the raw bytes. */
  readonly sha256: string;
  /** Whether the file holds any character that is not Unicode White_Space. */
  readonly hasContent: boolean;
  /** The leading characters a caller asked for, to parse only; detection never records them. */
  readonly head: string;
}

/**
 * Digest of the raw bytes, whether the file has content, and its first `keep` characters, found in
 * one streaming pass that buffers no more than those characters. @internal
 */
export async function inspect(
  path: string,
  signal: AbortSignal | undefined,
  keep = 0,
): Promise<InspectedFile> {
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let hasContent = false;
  let head = '';
  const decode = (chunk?: Buffer): void => {
    if (hasContent && head.length >= keep) return;
    const text = chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    hasContent ||= nonWhitespace.test(text);
    head += text.slice(0, keep - head.length);
  };
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      decode(chunk);
      done();
    },
    final(done) {
      decode();
      done();
    },
  });
  await pipeline(createReadStream(path), sink, ...(signal ? [{ signal }] : []));
  return { sha256: hash.digest('hex'), hasContent, head };
}

/** Sorted by UTF-16 code units, independent of locale. */
const byName = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** Skill files listed and counted so far by one detection, shared by all of its skill roots. @internal */
export class SkillBudget {
  /** Skill files recorded as sources. */
  public listed = 0;
  /** Skill files found beyond {@link maxListed}, counted but not listed. */
  public omitted = 0;
}

/** Collects sources and read warnings for one detection pass. @internal */
export class Collector {
  /** Sources in discovery order. */
  public readonly sources: InstructionSource[] = [];
  /** Read problems, one message each. */
  public readonly warnings: string[] = [];
  readonly #label: string;
  readonly #signal: AbortSignal | undefined;
  /** `label` names the harness in warnings, such as `Codex`. */
  public constructor(label: string, signal: AbortSignal | undefined) {
    this.#label = label;
    this.#signal = signal;
  }

  /** Record a read problem for `path`; rethrows when the signal aborted. */
  public fail(path: string, error: unknown): void {
    this.#signal?.throwIfAborted();
    this.warnings.push(
      `Could not inspect ${this.#label} instruction file ${path}: ${(error instanceof Error
        ? error.message
        : String(error)
      ).slice(0, 300)}`,
    );
  }

  /**
   * Inspect one file, with its first `keep` characters. Returns `absent` when no file is there, and
   * `failed` after recording a read problem.
   */
  public async read(path: string, keep = 0): Promise<InspectedFile | 'absent' | 'failed'> {
    const signal = this.#signal;
    signal?.throwIfAborted();
    try {
      return (await kindOf(path)) === 'file' ? await inspect(path, signal, keep) : 'absent';
    } catch (error) {
      signal?.throwIfAborted();
      if (absent(error)) return 'absent';
      this.fail(path, error);
      return 'failed';
    }
  }

  /** Record one file if present; returns whether it counts as found (a read problem does). */
  public async add(
    scope: InstructionSource['scope'],
    kind: InstructionSource['kind'],
    path: string,
    ifBlank: 'record' | 'skip' = 'record',
  ): Promise<boolean> {
    const file = await this.read(path);
    if (file === 'absent') return false;
    if (file === 'failed') return true;
    if (!file.hasContent && ifBlank === 'skip') return false;
    this.sources.push({ scope, kind, path, sha256: file.sha256 });
    return true;
  }

  /**
   * Paths of the `.md` files anywhere below `root`, in sorted order. Links are followed, but each
   * real directory is read once. `noun` names one such file in a warning, such as `rule`.
   */
  public async markdown(root: string, noun: string): Promise<string[]> {
    const files: string[] = [];
    const visited = new Set<string>();
    // An object, so the flag read after the recursive walk is not narrowed to its initial value.
    const walk = { truncated: false };
    const visit = async (directory: string): Promise<void> => {
      this.#signal?.throwIfAborted();
      try {
        const real = await realpath(directory);
        if (visited.has(real)) return;
        if (visited.size >= maxDirectories) {
          walk.truncated = true;
          return;
        }
        visited.add(real);
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries.sort((left, right) => byName(left.name, right.name))) {
          const path = join(directory, entry.name);
          if (
            entry.isDirectory() ||
            (entry.isSymbolicLink() && (await kindOf(path)) === 'directory')
          )
            await visit(path);
          else if (entry.name.endsWith('.md')) files.push(path);
        }
      } catch (error) {
        if (!absent(error)) this.fail(directory, error);
      }
    };
    await visit(root);
    if (walk.truncated) this.#stopped(noun, root);
    return files;
  }

  #stopped(noun: string, root: string): void {
    this.warnings.push(
      `Stopped listing ${this.#label} ${noun}s under ${root} after ${String(maxDirectories)} directories; more ${noun} files may load.`,
    );
  }

  /**
   * Record the SKILL.md files under one skill root as `kind: 'skill'`: every directory from the root
   * down to {@link maxSkillDepth} levels below it, in sorted order, skipping names that start with a
   * dot. A directory holding SKILL.md is still searched, because Codex loads skills nested inside
   * another skill's directory. Files beyond the budget are counted, not listed.
   */
  public async skills(
    scope: InstructionSource['scope'],
    root: string,
    budget: SkillBudget,
  ): Promise<void> {
    const signal = this.#signal;
    // An object, so the flags read after the recursive walk are not narrowed to their initial values.
    const walk = { visited: 0, truncated: false };
    const visit = async (directory: string, depth: number): Promise<void> => {
      signal?.throwIfAborted();
      if (walk.visited >= maxDirectories) {
        walk.truncated = true;
        return;
      }
      walk.visited += 1;
      let entries: Dirent[];
      try {
        entries = (await readdir(directory, { withFileTypes: true }))
          .filter((entry) => !entry.name.startsWith('.'))
          .sort((left, right) => byName(left.name, right.name));
      } catch (error) {
        signal?.throwIfAborted();
        // A missing root, or a link that does not lead to a directory, holds no skills.
        if (!absent(error)) this.fail(directory, error);
        return;
      }
      if (entries.some((entry) => entry.name === 'SKILL.md')) {
        const file = join(directory, 'SKILL.md');
        if (budget.listed < maxListed) {
          if (await this.add(scope, 'skill', file)) budget.listed += 1;
        } else {
          try {
            if ((await kindOf(file)) === 'file') budget.omitted += 1;
          } catch (error) {
            if (!absent(error)) this.fail(file, error);
          }
        }
      }
      if (depth >= maxSkillDepth) return;
      // Symbolic links are followed, erring toward recording a skill.
      for (const entry of entries)
        if (entry.name !== 'SKILL.md' && (entry.isDirectory() || entry.isSymbolicLink()))
          await visit(join(directory, entry.name), depth + 1);
    };
    await visit(root, 0);
    if (walk.truncated) this.#stopped('skill', root);
  }
}
