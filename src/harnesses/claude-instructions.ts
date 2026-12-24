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
 * - AGENTS.md and .claude/AGENTS.md from the same directories, but only when none of them has a
 *   CLAUDE.md, .claude/CLAUDE.md or CLAUDE.local.md that loads and holds text besides frontmatter and
 *   HTML comments. One such file at any level stops them all. The user's CLAUDE.md, also as
 *   $HOME/.claude/CLAUDE.md above cwd, rules and --add-dir directories do not count, and no AGENTS.md
 *   loads from an --add-dir directory. This is the default of a setting, `instructionFiles` of the
 *   built-in plugin agents-md ("Project instructions" in /config).
 * - A rule whose frontmatter limits it to `paths` does not load, although its imports do. The
 *   pattern `**` alone is no limit.
 * - @path imports, up to four hops from the file that starts them, resolved against the real
 *   directory of the importing file. An import below the project level loads only from inside cwd;
 *   one at the user level loads from anywhere. A linked project rule has the same limit; a linked
 *   CLAUDE.md does not.
 * - Auto-memory: projects/<project>/memory/MEMORY.md in the configuration directory, without its
 *   imports. <project> is the main checkout's path (cwd outside Git) with every character that is
 *   not a letter or digit replaced by a dash.
 * - Skills (skills/<name>/SKILL.md, one level deep), commands (every .md file below commands/) and
 *   agent definitions (every .md file below agents/) from the configuration directory, from .claude
 *   in each --add-dir directory, and from .claude in every directory from the Git root (outside Git,
 *   the filesystem root) down to cwd, but not from the home directory or above it. When the root of
 *   a linked worktree has no .claude/skills, .claude/commands or .claude/agents, Claude reads that
 *   directory of the main checkout instead.
 *
 * A restricted call loads none of these. With CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD set in
 * the child environment, both modes load CLAUDE.md, .claude/CLAUDE.md and .claude/rules/ from each
 * --add-dir directory, and inherit also loads its CLAUDE.local.md.
 *
 * Detection errs toward recording. It records these although the noted version skips them:
 *
 * - $HOME/.claude/CLAUDE.md, AGENTS.md and rules/ with CLAUDE_CONFIG_DIR set and HOME an ancestor of
 *   cwd. 2.1.283 loads that CLAUDE.md, which then stops every AGENTS.md; 2.1.357 loads none of them.
 * - AGENTS.md files beside a CLAUDE.md whose only text is a comment that Claude keeps, such as one
 *   indented like code or one that never ends, and beside one that a rule or the user's CLAUDE.md
 *   imports, because a file is read once, for the first use.
 * - An import followed by punctuation, such as `@notes.md.` (2.1.357 loads it, 2.1.283 does not).
 * - Imports in code, HTML blocks and frontmatter, and other text after an @ that names a file. Claude
 *   parses the file as Markdown first; a partial copy of that parser would miss imports that load.
 * - Rules whose `paths` value is not clearly a list of patterns.
 * - Imports of file types Claude does not read as text, files over 4 MiB, and skills with
 *   disable-model-invocation.
 * - Files that a setting stops: those that claudeMdExcludes excludes; every AGENTS.md when
 *   instructionFiles is `claude-md` or `managed-only`, or when enabledPlugins turns agents-md off;
 *   and with `managed-only` also every CLAUDE.md and rule.
 * - Skills, commands and agent definitions that the call cannot use. Claude lists skills and commands
 *   only to a call with the Skill tool, and agent definitions only to one with the Task tool, but a
 *   prompt of `/name` and the `agent` option load one without the tool. Of two with the same name,
 *   Claude lists one.
 * - Any file when cwd is below the CLI's own temporary directory, /tmp/claude-<uid>, where 2.1.357
 *   loads no CLAUDE.md, rule or import.
 *
 * Not modelled, so these can load without a record:
 *
 * - What only a settings file turns on for an inherit call, because detection reads no settings: the
 *   output style that `outputStyle` selects, the CLAUDE.md and rule files of --add-dir directories
 *   when its `env` block sets CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD, and AGENTS.md files beside
 *   a CLAUDE.md with text when instructionFiles is `claude-md-and-agents-md`. The last setting counts
 *   in the user's settings and in the call's `settings` option, not in the project's.
 * - AGENTS.md files when Claude skips every CLAUDE.md that would stop them: one over 4 MiB, or one that
 *   the claudeMdExcludes setting excludes.
 * - Imports from outside cwd that the user approved for the project, and managed policy files.
 * - Auto-memory that a setting or variable moves, or whose project path is longer than 200
 *   characters (Claude shortens it with a hash).
 * - What enabled plugins add.
 * - A rule whose frontmatter is invalid YAML in a way that `limitedToPaths` does not notice.
 *
 * Detection is a diagnostic, never part of step identity.
 */

/** Hops from a CLAUDE.md or rule file that Claude follows @imports. */
const maxImportHops = 4;

/** Paths one detection looks up for @imports before it stops following them with a warning. */
const maxImportLookups = 1000;

/** Leading characters of one file that are parsed for @imports. Claude skips a file over 4 MiB. */
const maxParsedCharacters = 4 * 1024 * 1024;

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

/**
 * The frontmatter that starts a file, also after a byte order mark. It ends at the first `---`, even
 * inside a line.
 */
const frontmatterText = /^\ufeff?---[ \t]*\r?\n([\s\S]*?)---/u;

/** Whether a CLAUDE.md file holds text for Claude: more than frontmatter and HTML comments. */
function hasText(text: string): boolean {
  return /\S/u.test(text.replace(frontmatterText, '').replace(/<!--[\s\S]*?(?:-->|$)/gu, ''));
}

/**
 * Whether a rule's frontmatter clearly limits it to some paths; such a rule does not load on its own.
 * This reads only the YAML that such a list needs. Anything else counts as no limit, so that the rule
 * is recorded.
 */
function limitedToPaths(text: string): boolean {
  const frontmatter = frontmatterText.exec(text)?.[1] ?? '';
  const lines = frontmatter.split(/\r?\n/u).map((line) => line.replace(/(?:^|\s)#[^\n]*/u, ''));
  // Such a list item needs quotes to be a string: `- **/*.ts` makes the whole block invalid.
  if (lines.some((line) => /^\s*-\s+[*&!|>{[@`%]/u.test(line))) return false;
  const start = lines.findLastIndex((line) => /^paths:(?:\s|$)/u.test(line));
  if (start < 0) return false;
  const next = lines.findIndex((line, index) => index > start && /^[^\s-]/u.test(line));
  const value = lines
    .slice(start, next < 0 ? undefined : next)
    .join('\n')
    .slice('paths:'.length);
  // An object, an anchor, a tag or a block of text rather than a string or a list.
  if (/^\s*[{&!|>]/u.test(value)) return false;
  const entries = value.split(/[\s,[\]{}"']+/u);
  // `**` and `/**` are no limit, and neither is a value that is not a string.
  const unlimited = /^(?:(?:\*\*)?(?:\/\*\*)?|~|null|true|false|[-+.\d]+)$/iu;
  return (
    !entries.some((entry) => entry.endsWith(':')) && entries.some((entry) => !unlimited.test(entry))
  );
}

/**
 * An @ that can start an import, with the text after it. Claude finds imports after whitespace and at
 * the start of a Markdown token, so anything but a letter or a digit may come before the @.
 */
const importText = /(?<![\p{L}\p{N}])@(?=((?:[^\s\\]|\\ ){1,4096}))/gu;

/**
 * The paths that the text after an @ can mean, longest first. Claude ends an import where a Markdown
 * token ends, at a # or before closing punctuation, so every punctuation mark may end it.
 */
function* importPaths(text: string): Generator<string> {
  const marks = [...text.matchAll(/[^\p{L}\p{N}\s/-]/gu)].map((match) => match.index);
  for (const end of [text.length, ...marks.reverse()])
    if (end > 0) yield text.slice(0, end).replaceAll('\\ ', ' ');
}

/** How one file is read beyond recording it. */
interface FileOptions {
  readonly scope: InstructionSource['scope'];
  readonly kind: InstructionSource['kind'];
  /** Noun for a file that counts against the listing cap; the CLAUDE.md files themselves do not. */
  readonly counted?: 'rule' | 'skill' | 'command' | 'agent definition' | 'imported';
  /** Follow @imports; inside the working directory only, unless `anywhere`. */
  readonly imports?: 'cwd' | 'anywhere';
  /** Text in this file keeps every AGENTS.md from loading. */
  readonly stopsAgents?: boolean;
}

/** One detection pass: it records each real file once and counts what it does not list. */
class ClaudeScan {
  public readonly found: Collector;
  /** Whether a file with {@link FileOptions.stopsAgents} held text. */
  public agentsStopped = false;
  readonly #cwd: string;
  readonly #home: string;
  readonly #seen = new Set<string>();
  /** Files found per scope and noun, listed or not. */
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
    const sort = counted === undefined ? undefined : `${scope} ${counted}`;
    const count = sort === undefined ? 0 : (this.#counts.get(sort) ?? 0);
    if (sort !== undefined && count >= maxListed) {
      this.#counts.set(sort, count + 1);
      return true;
    }
    const file = await this.found.read(path, imports === undefined ? 0 : maxParsedCharacters);
    if (typeof file === 'string') return true;
    if (counted !== 'rule' || !limitedToPaths(file.head)) {
      this.found.sources.push({ scope, kind, path, sha256: file.sha256 });
      if (sort !== undefined) this.#counts.set(sort, count + 1);
    }
    if (options.stopsAgents && hasText(file.head)) this.agentsStopped = true;
    if (imports !== undefined && hop < maxImportHops)
      for (const [, target = ''] of file.head.matchAll(importText))
        if (!(await this.#import(target, dirname(real), options, hop + 1))) break;
    return true;
  }

  /** Follow one @import; returns whether the lookup limit still allows another. */
  async #import(target: string, from: string, options: FileOptions, hop: number): Promise<boolean> {
    const imported = {
      ...options,
      kind: 'claude-md',
      counted: 'imported',
      stopsAgents: false,
    } as const;
    for (const path of importPaths(target)) {
      this.#lookups += 1;
      if (this.#lookups > maxImportLookups) return false;
      const resolved = path.startsWith('~/')
        ? join(this.#home, path.slice(2))
        : resolve(from, path);
      if (await this.#file(resolved, imported, hop)) break;
    }
    return true;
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

  /** The user's CLAUDE.md and its imports. */
  public async userClaudeMd(path: string): Promise<void> {
    await this.#file(path, { scope: 'user', kind: 'claude-md', imports: 'anywhere' });
  }

  /** The CLAUDE.md and rule files Claude reads from one canonical directory of the project level. */
  public async directory(
    scope: InstructionSource['scope'],
    directory: string,
    files: { readonly shared: boolean; readonly local: boolean },
  ): Promise<void> {
    const options = { scope, kind: 'claude-md', imports: 'cwd', stopsAgents: true } as const;
    if (files.shared) {
      await this.#file(join(directory, 'CLAUDE.md'), options);
      // In the home directory, this one is the user's file.
      const stopsAgents = scope === 'project';
      await this.#file(join(directory, '.claude', 'CLAUDE.md'), { ...options, stopsAgents });
      await this.rules(scope, join(directory, '.claude', 'rules'), 'cwd');
    }
    if (files.local) await this.#file(join(directory, 'CLAUDE.local.md'), options);
  }

  /** The AGENTS.md files of one canonical directory of the project level, and their imports. */
  public async agentsMd(scope: InstructionSource['scope'], directory: string): Promise<void> {
    for (const path of [join(directory, 'AGENTS.md'), join(directory, '.claude', 'AGENTS.md')])
      await this.#file(path, { scope, kind: 'agents', imports: 'cwd' });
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

  /**
   * The skills, commands and agent definitions of one configuration directory: the user's, or a
   * `.claude` directory. Each of the three that is missing there comes from `fallback`, if given.
   */
  public async extensions(
    scope: InstructionSource['scope'],
    directory: string,
    fallback?: string,
  ): Promise<void> {
    const root = async (name: string): Promise<string> => {
      const path = join(directory, name);
      try {
        if (fallback !== undefined && (await kindOf(path)) === 'absent')
          return join(fallback, name);
      } catch {
        // Listing the directory below reports the problem.
      }
      return path;
    };
    const skills = await root('skills');
    let names: string[] = [];
    try {
      names = (await readdir(skills)).sort();
    } catch (error) {
      if (!absent(error)) this.found.fail(skills, error);
    }
    for (const name of names)
      await this.#file(join(skills, name, 'SKILL.md'), { scope, kind: 'skill', counted: 'skill' });
    for (const path of await this.found.markdown(await root('commands'), 'command'))
      await this.#file(path, { scope, kind: 'command', counted: 'command' });
    for (const path of await this.found.markdown(await root('agents'), 'agent definition'))
      await this.#file(path, { scope, kind: 'agent-definition', counted: 'agent definition' });
  }

  /**
   * The Git checkout that holds `cwd`: its root, and the main checkout's root, which differs for a
   * linked worktree. Outside Git both are `cwd`, and `git` is false.
   */
  public async checkout(): Promise<{
    readonly root: string;
    readonly main: string;
    readonly git: boolean;
  }> {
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
        if (git === undefined || common === '') return { root, main: root, git: true };
        const shared = await canonical(resolve(git, common));
        return { root, main: basename(shared) === '.git' ? dirname(shared) : shared, git: true };
      }
      if (kind !== 'absent') return { root, main: root, git: true };
      if (dirname(root) === root) return { root: this.#cwd, main: this.#cwd, git: false };
    }
  }

  /** Warn about everything that was counted or skipped rather than listed. */
  public finish(): void {
    for (const [sort, count] of this.#counts) {
      if (count <= maxListed) continue;
      // The user's files are the same for every cwd. Without the cwd, a run keeps one such warning.
      const where = sort.startsWith('project ') ? ` for ${this.#cwd}` : '';
      this.found.warnings.push(
        `Claude may load ${String(count - maxListed)} more ${sort} file${count - maxListed === 1 ? '' : 's'}${where} than the ${String(maxListed)} recorded.`,
      );
    }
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
    await scan.userClaudeMd(join(configDir, 'CLAUDE.md'));
    await scan.rules('user', join(configDir, 'rules'), 'anywhere');
    await scan.extensions('user', configDir);
    const { root, main, git } = await scan.checkout();
    const userHome = await canonical(home);
    const directories = [cwd];
    for (let next = cwd; dirname(next) !== next; next = dirname(next))
      directories.unshift(dirname(next));
    const scopeOf = (directory: string) => (directory === userHome ? 'user' : 'project');
    const shared = (directory: string): boolean =>
      root === main || !inside(main, directory) || inside(root, directory);
    for (const directory of directories)
      await scan.directory(scopeOf(directory), directory, {
        shared: shared(directory),
        local: true,
      });
    if (!scan.agentsStopped)
      for (const directory of directories.filter(shared))
        await scan.agentsMd(scopeOf(directory), directory);
    await scan.memory(configDir, main);
    const levels: string[] = [];
    for (let next = cwd; next !== userHome; next = dirname(next)) {
      levels.unshift(next);
      if (next === (git ? root : dirname(next))) break;
    }
    for (const directory of levels)
      await scan.extensions(
        'project',
        join(directory, '.claude'),
        directory === root && root !== main ? join(main, '.claude') : undefined,
      );
    for (const directory of addDirs) await scan.extensions('project', join(directory, '.claude'));
  }
  if (options.addedClaudeMd)
    for (const directory of addDirs)
      await scan.directory('project', directory, { shared: true, local: options.inherit });
  scan.finish();
  return { sources: scan.found.sources, warnings: scan.found.warnings };
}
