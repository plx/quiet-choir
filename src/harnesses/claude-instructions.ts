import { readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { InstructionSource } from '../harness-kit.js';
import { absent, Collector, kindOf, maxListed, userHomeOf } from './instruction-files.js';

/*
 * Discovery rules measured against Claude Code 2.1.283 and 2.1.357 (2026-12-24) with the zero-cost
 * fake-API probe in test/harness-isolation-contract.mjs (the claude-inherit-* and claude-added-dir-*
 * cases). Both versions load the same files except where noted. An inherit call loads:
 *
 * - User level, from the configuration directory (CLAUDE_CONFIG_DIR, or $HOME/.claude when it is
 *   unset): CLAUDE.md and every .md file below rules/.
 * - Project level, from every directory between the filesystem root and cwd, whatever the Git root:
 *   CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md and every .md file below .claude/rules/. Nothing
 *   below cwd loads. A linked Git worktree inside its main checkout takes only CLAUDE.local.md from
 *   the directories of that checkout.
 * - A rule whose frontmatter limits it to `paths` does not load, although its imports do. The
 *   pattern `**` alone is no limit.
 * - @path imports, up to four hops from the file that starts them, resolved against the real
 *   directory of the importing file. Code spans, fenced code and HTML comments are ignored. An
 *   import below the project level loads only from inside cwd; one at the user level loads from
 *   anywhere. A linked project rule has the same limit; a linked CLAUDE.md does not.
 * - Auto-memory: projects/<project>/memory/MEMORY.md in the configuration directory, without its
 *   imports. <project> is the main checkout's path (cwd outside Git) with every character that is
 *   not a letter or digit replaced by a dash.
 * - From each --add-dir directory: .claude/skills/<name>/SKILL.md, one level deep, and every .md
 *   file below .claude/commands/.
 *
 * A restricted call loads none of these. With CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD set in
 * the child environment, both modes load CLAUDE.md, .claude/CLAUDE.md and .claude/rules/ from each
 * --add-dir directory, and inherit also loads its CLAUDE.local.md.
 *
 * Detection errs toward recording. It records these although the noted version skips them:
 *
 * - $HOME/.claude/CLAUDE.md and $HOME/.claude/rules/ with CLAUDE_CONFIG_DIR set and HOME an ancestor
 *   of cwd (2.1.283 loads them, 2.1.357 does not).
 * - An import followed by punctuation, such as `@notes.md.` (2.1.357 loads it, 2.1.283 does not).
 * - Imports in indented code, imports of file types Claude does not read as text, and skills with
 *   disable-model-invocation, on every version.
 * - Any file when cwd is below the CLI's own temporary directory, /tmp/claude-<uid>, where 2.1.357
 *   loads no CLAUDE.md, rule or import.
 *
 * Not modelled: imports from outside cwd that the user approved for the project, managed policy
 * files, the claudeMdExcludes and auto-memory settings and variables, a project path longer than 200
 * characters (Claude shortens it with a hash), and the skills and commands of the user and the
 * project. Detection is a diagnostic, never part of step identity.
 */

/** Hops from a CLAUDE.md or rule file that Claude follows @imports. */
const maxImportHops = 4;

/** Paths one detection looks up for @imports before it stops following them with a warning. */
const maxImportLookups = 1000;

/** Leading characters of one file that are parsed for frontmatter and @imports. */
const maxParsedCharacters = 256 * 1024;

/** Longest text after an @ that is tried as a path. */
const maxImportCharacters = 4096;

/** Longest project directory name that Claude uses without shortening it. */
const maxProjectName = 200;

/** The Claude configuration directory a child with this environment resolves; empty values count as unset. @internal */
export function claudeConfigDirOf(env: Readonly<Record<string, string | undefined>>): string {
  const configured = env['CLAUDE_CONFIG_DIR'];
  if (configured) return configured;
  return join(userHomeOf(env), '.claude');
}

/**
 * Whether a child with this environment loads CLAUDE.md and rule files from its --add-dir
 * directories. Claude accepts 1, true, yes and on, in any case. @internal
 */
export function loadsAddedClaudeMd(env: Readonly<Record<string, string | undefined>>): boolean {
  return /^(?:1|true|yes|on)$/iu.test(env['CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD'] ?? '');
}

/** Inputs for the Claude instruction detector. @internal */
export interface ClaudeInstructionOptions {
  /** Whether the call inherits native configuration; a restricted call reads only added directories. */
  readonly inherit: boolean;
  /** Resolved Claude configuration directory; a relative value resolves against `cwd`. */
  readonly configDir: string;
  /** Working directory of the Claude call. */
  readonly cwd: string;
  /** Home directory the child resolves; a relative value resolves against `cwd`. Defaults to `os.homedir()`. */
  readonly home?: string | undefined;
  /** The call's `addDirs`; relative values resolve against `cwd`. */
  readonly addDirs?: readonly string[] | undefined;
  /** Whether CLAUDE.md and rule files load from `addDirs`; see {@link loadsAddedClaudeMd}. */
  readonly addedClaudeMd?: boolean | undefined;
  /** Cancellation; an abort rejects instead of becoming a warning. */
  readonly signal?: AbortSignal | undefined;
}

/** Whether `path` is `directory` or below it; both must be canonical. */
function inside(directory: string, path: string): boolean {
  const from = relative(directory, path);
  return from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

/** The canonical path, or the path itself when it cannot be resolved. */
async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => path);
}

/** Whether a rule's frontmatter limits it to some paths; such a rule does not load on its own. */
function limitedToPaths(text: string): boolean {
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text)?.[1];
  const lines = (frontmatter ?? '').split(/\r?\n/u);
  const start = lines.findIndex((line) => line.startsWith('paths:'));
  if (start < 0) return false;
  const next = lines.findIndex((line, index) => index > start && /^[^\s-]/u.test(line));
  const value = lines
    .slice(start, next < 0 ? undefined : next)
    .join('\n')
    .slice('paths:'.length);
  return value.split(/[\s,[\]"']+/u).some((entry) => !['', '-', '**', 'null', '~'].includes(entry));
}

/** The paths of the @imports in a Markdown text, outside code and comments, as written. */
function importPaths(text: string): string[] {
  const prose: string[] = [];
  let fence: string | undefined;
  for (const line of text.replace(/<!--[\s\S]*?(?:-->|$)/gu, '').split('\n')) {
    const marker = /^[\s>]*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence !== undefined) {
      if (marker?.startsWith(fence)) fence = undefined;
    } else if (marker !== undefined) fence = marker;
    else prose.push(line.replace(/`+[^`]*`+/gu, ' '));
  }
  return [...prose.join('\n').matchAll(/(?:^|[\s*_])@((?:[^\s\\]|\\ )+)/gu)]
    .map((match) => match[1] ?? '')
    .filter((path) => path.length <= maxImportCharacters)
    .map((path) => {
      // A fragment names a section of the file, and emphasis marks belong to the text around it.
      const [file = ''] = path.replaceAll('\\ ', ' ').split('#');
      return file.replace(/[*_]+$/u, '');
    });
}

/** How one file is read beyond recording it. */
interface FileOptions {
  readonly scope: InstructionSource['scope'];
  readonly kind: InstructionSource['kind'];
  /** Noun for a file that counts against the listing cap; the CLAUDE.md files themselves do not. */
  readonly counted?: 'rule' | 'skill' | 'command' | 'imported';
  /** Follow @imports; inside the working directory only, unless `anywhere`. */
  readonly imports?: 'cwd' | 'anywhere';
}

/** One detection pass: it records each real file once and counts what it does not list. */
class ClaudeScan {
  public readonly found: Collector;
  readonly #cwd: string;
  readonly #home: string;
  readonly #seen = new Set<string>();
  readonly #counts = new Map<string, number>();
  #lookups = 0;

  /** `cwd` must be canonical: links and imports are compared with it. */
  public constructor(cwd: string, home: string, signal: AbortSignal | undefined) {
    this.found = new Collector('Claude', signal);
    this.#cwd = cwd;
    this.#home = home;
  }

  /** Record one file and follow its imports; returns whether a file is there. */
  async #file(path: string, options: FileOptions, hop = 0): Promise<boolean> {
    let real: string;
    try {
      if ((await kindOf(path)) !== 'file') return false;
      real = await realpath(path);
    } catch (error) {
      // Text after an @ can be anything, such as a name that is too long to be a file.
      if (!absent(error) && options.counted !== 'imported') this.found.fail(path, error);
      return false;
    }
    if (this.#seen.has(real)) return true;
    const { scope, kind, counted, imports } = options;
    const linked = real !== path;
    if (
      imports === 'cwd' &&
      !inside(this.#cwd, real) &&
      (counted === 'imported' || (counted === 'rule' && linked))
    )
      return true;
    this.#seen.add(real);
    const count = counted === undefined ? 0 : (this.#counts.get(counted) ?? 0);
    if (counted !== undefined && count >= maxListed) {
      this.#counts.set(counted, count + 1);
      return true;
    }
    const file = await this.found.read(path, imports === undefined ? 0 : maxParsedCharacters);
    if (typeof file === 'string') return true;
    if (counted !== 'rule' || !limitedToPaths(file.head)) {
      this.found.sources.push({ scope, kind, path, sha256: file.sha256 });
      if (counted !== undefined) this.#counts.set(counted, count + 1);
    }
    if (imports !== undefined && hop < maxImportHops)
      for (const target of importPaths(file.head))
        await this.#import(target, dirname(real), options, hop + 1);
    return true;
  }

  async #import(target: string, from: string, options: FileOptions, hop: number): Promise<void> {
    // The path as written, then without the punctuation that ends a sentence.
    for (const path of new Set([target, target.replace(/[.,:;!?]+$/u, '')])) {
      if (path === '' || path.includes('\0')) continue;
      this.#lookups += 1;
      if (this.#lookups > maxImportLookups) return;
      const resolved = path.startsWith('~/')
        ? join(this.#home, path.slice(2))
        : resolve(from, path);
      if (await this.#file(resolved, { ...options, kind: 'claude-md', counted: 'imported' }, hop))
        return;
    }
  }

  /** The .md files anywhere below `root`, as rules. */
  public async rules(
    scope: InstructionSource['scope'],
    root: string,
    imports: 'cwd' | 'anywhere',
  ): Promise<void> {
    for (const path of await this.found.markdown(root, 'rule'))
      await this.#file(path, { scope, kind: 'rule', counted: 'rule', imports });
  }

  /** One CLAUDE.md file and its imports. */
  public async claudeMd(
    scope: InstructionSource['scope'],
    path: string,
    imports: 'cwd' | 'anywhere',
  ): Promise<void> {
    await this.#file(path, { scope, kind: 'claude-md', imports });
  }

  /** The instruction files Claude reads from one canonical directory of the project level. */
  public async directory(
    scope: InstructionSource['scope'],
    directory: string,
    files: { readonly shared: boolean; readonly local: boolean },
  ): Promise<void> {
    if (files.shared) {
      await this.claudeMd(scope, join(directory, 'CLAUDE.md'), 'cwd');
      await this.claudeMd(scope, join(directory, '.claude', 'CLAUDE.md'), 'cwd');
      await this.rules(scope, join(directory, '.claude', 'rules'), 'cwd');
    }
    if (files.local) await this.claudeMd(scope, join(directory, 'CLAUDE.local.md'), 'cwd');
  }

  /** The auto-memory index of the project that holds `root`. */
  public async memory(configDir: string, root: string): Promise<void> {
    const project = root.replace(/[^A-Za-z0-9]/gu, (character) => '-'.repeat(character.length));
    if (project.length > maxProjectName) return;
    await this.#file(join(configDir, 'projects', project, 'memory', 'MEMORY.md'), {
      scope: 'user',
      kind: 'memory',
    });
  }

  /** The skills and commands of one added directory. */
  public async skillsAndCommands(directory: string): Promise<void> {
    const skills = join(directory, '.claude', 'skills');
    let names: string[] = [];
    try {
      names = (await readdir(skills)).sort();
    } catch (error) {
      if (!absent(error)) this.found.fail(skills, error);
    }
    for (const name of names)
      await this.#file(join(skills, name, 'SKILL.md'), {
        scope: 'project',
        kind: 'skill',
        counted: 'skill',
      });
    for (const path of await this.found.markdown(join(directory, '.claude', 'commands'), 'command'))
      await this.#file(path, { scope: 'project', kind: 'command', counted: 'command' });
  }

  /**
   * The Git checkout that holds `cwd`: its root, and the main checkout's root, which differs for a
   * linked worktree. Outside Git both are `cwd`.
   */
  public async checkout(): Promise<{ readonly root: string; readonly main: string }> {
    const text = async (path: string): Promise<string> => {
      const file = await this.found.read(path, 4096);
      return typeof file === 'string' ? '' : file.head.trim();
    };
    for (let root = this.#cwd; ; root = dirname(root)) {
      const entry = join(root, '.git');
      let kind: Awaited<ReturnType<typeof kindOf>> = 'other';
      try {
        kind = await kindOf(entry);
      } catch (error) {
        this.found.fail(entry, error);
      }
      if (kind === 'file') {
        // A linked worktree's Git directory names the common one; a submodule's does not.
        const directory = /^gitdir:[ \t]*([^\r\n]+)/u.exec(await text(entry))?.[1];
        const git = directory === undefined ? undefined : resolve(root, directory);
        const common = git === undefined ? '' : await text(join(git, 'commondir'));
        if (git === undefined || common === '') return { root, main: root };
        const shared = await canonical(resolve(git, common));
        return { root, main: basename(shared) === '.git' ? dirname(shared) : shared };
      }
      if (kind !== 'absent') return { root, main: root };
      if (dirname(root) === root) return { root: this.#cwd, main: this.#cwd };
    }
  }

  /** Warn about everything that was counted or skipped rather than listed. */
  public finish(): void {
    for (const [noun, count] of this.#counts)
      if (count > maxListed)
        this.found.warnings.push(
          `Claude may load ${String(count - maxListed)} more ${noun} file${count - maxListed === 1 ? '' : 's'} for ${this.#cwd} than the ${String(maxListed)} recorded.`,
        );
    if (this.#lookups > maxImportLookups)
      this.found.warnings.push(
        `Stopped following Claude @imports for ${this.#cwd} after ${String(maxImportLookups)} paths; more imported files may load.`,
      );
  }
}

/**
 * Detect the instruction files a Claude call loads on its own, as paths and digests, never
 * contents. Read problems become warnings; only an abort rejects. @internal
 */
export async function detectClaudeInstructionSources(options: ClaudeInstructionOptions): Promise<{
  readonly sources: readonly InstructionSource[];
  readonly warnings: readonly string[];
}> {
  const given = resolve(options.cwd);
  const cwd = await canonical(given);
  const home = resolve(given, options.home ?? homedir());
  const scan = new ClaudeScan(cwd, home, options.signal);
  const addDirs = await Promise.all(
    (options.addDirs ?? []).map((directory) => canonical(resolve(given, directory))),
  );
  if (options.inherit) {
    const configDir = resolve(given, options.configDir);
    await scan.claudeMd('user', join(configDir, 'CLAUDE.md'), 'anywhere');
    await scan.rules('user', join(configDir, 'rules'), 'anywhere');
    const { root, main } = await scan.checkout();
    const userHome = await canonical(home);
    const directories = [cwd];
    for (let next = cwd; dirname(next) !== next; next = dirname(next))
      directories.unshift(dirname(next));
    for (const directory of directories)
      await scan.directory(directory === userHome ? 'user' : 'project', directory, {
        shared: root === main || !inside(main, directory) || inside(root, directory),
        local: true,
      });
    await scan.memory(configDir, main);
    for (const directory of addDirs) await scan.skillsAndCommands(directory);
  }
  if (options.addedClaudeMd)
    for (const directory of addDirs)
      await scan.directory('project', directory, { shared: true, local: options.inherit });
  scan.finish();
  return { sources: scan.found.sources, warnings: scan.found.warnings };
}
