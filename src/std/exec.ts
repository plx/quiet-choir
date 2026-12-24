/**
 * Command, Git and publication helpers that ports re-create, each a thin, durable composition of
 * public context methods:
 *
 * - {@link json} formats data for prompts.
 * - {@link check} runs a command whose exit is data, such as a test suite, and returns a
 *   {@link CheckOutcome} with the end of its output.
 * - {@link git} returns complete Git output; {@link head}, {@link status}, {@link diff},
 *   {@link diffStat}, {@link changedFiles}, {@link commits} and {@link log} build on it for common
 *   queries.
 * - {@link assertClean} refuses a changed working tree, also in a dry run, and checks again on a
 *   resume.
 * - {@link repositoryPrefix} maps paths between the repository root and the directory a command runs
 *   in, for a run started in a subdirectory.
 * - {@link committedArtifact} publishes a file through a managed checkout, as a commit.
 *
 * Each command helper except {@link assertClean} records one `ctx.exec` step under the `id` it is
 * given, so a resume replays the saved result instead of running the command again. The Git helpers
 * take the same options as `ctx.exec` (without `onError` and `overflow`), such as `worktree`, `cwd`
 * or `live`, and never return partial output: a read past `maxOutputBytes` fails its step, and a
 * resume with a larger cap reads again.
 *
 * Every helper that takes a revision range ({@link diff}, {@link diffStat}, {@link changedFiles},
 * {@link commits} and {@link log}) follows one rule: a range that is empty, starts with `-` or
 * contains NUL throws a `TypeError` before any effect, because Git would read it as an option, so
 * text from data cannot change the command. `git branch` and `git tag` refuse names that start
 * with `-`; name any other ref that does in full, as in `refs/heads/-x`. {@link diffStat} and
 * {@link log} also pass the range after `--end-of-options`.
 *
 * ```ts
 * import * as std from 'quiet-choir/std';
 *
 * await std.exec.assertClean(ctx, 'clean');
 * const base = await std.exec.head(ctx, 'base');
 * const tests = await std.exec.check(ctx, 'tests', ['npm', 'test']);
 * if (!tests.passed) ctx.log(`Tests failed:\n${tests.output}`);
 * const touched = await std.exec.changedFiles(ctx, 'touched', `${base}..HEAD`);
 * const made = await std.exec.log(ctx, 'made', `${base}..HEAD`);
 * ```
 *
 * @module
 */
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep, win32 } from 'node:path';
import {
  z,
  type CapturedOutput,
  type Command,
  type EffectResult,
  type ErrorMode,
  type ExecOptions,
  type JsonValue,
  type Settled,
  type WorkflowContext,
  type WriteFileResult,
} from '../index.js';
import { Commit, Sha, Sha256, isRepoPath, type CheckOutcome } from './types.js';

/**
 * The revision that identifies the `write` step of {@link committedArtifact}. Its identity is this
 * constant plus the path, the content and a given baseline, never the callback text, so a later
 * release that only reformats the helper keeps completed writes replayable. Bump it only when the recorded behavior
 * changes; a bump makes completed `write` steps refuse to replay.
 */
const COMMITTED_ARTIFACT_VERSION = 'committed-artifact/1';

/**
 * The revision that identifies the step of {@link assertClean}, with the Git arguments, the
 * directory and the environment options. Bump it only when a check accepts or refuses another tree
 * than before; a bump makes passed checks refuse to replay.
 */
const ASSERT_CLEAN_VERSION = 'assert-clean/1';

/**
 * Format `value` as two-space indented JSON, the form ports embed in prompts. Prompt text is part
 * of an agent call's identity, so a stable format keeps completed calls replayable.
 *
 * @param value - Any JSON-serializable value.
 * @returns The indented JSON text.
 * @throws TypeError - `Value is not JSON-serializable` when `JSON.stringify` yields no text, as for
 * `undefined`, a function or a symbol. Values it cannot serialize (a cycle, a BigInt) throw its own error.
 */
export function json(value: unknown): string {
  // The standard signature says `string`, but it returns undefined for these values.
  const text = JSON.stringify(value, null, 2) as string | undefined;
  if (text === undefined) throw new TypeError('Value is not JSON-serializable');
  return text;
}

/**
 * Run `git` with `args` as the durable command `id` and return its complete stdout. A silently
 * truncated listing cannot prove coverage, so output past `maxOutputBytes` (default 1 MiB) stops
 * Git and fails the step with kind `output-limit` instead of returning what is left of it.
 * The step stays unfinished: resume with a larger `maxOutputBytes`, in the call or as run policy
 * for `exec` steps, to read again.
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID, scoped like any `ctx.exec` call.
 * @param args - The Git arguments, without `git`.
 * @param options - `ctx.exec` options; failures and overflow always throw, so `onError` and
 * `overflow` are not accepted and forwarded values are overridden.
 * @returns The command's stdout.
 * @throws ExecError - When the command fails, with a message that ends with what Git printed on
 * stderr, or when its output passes the cap.
 * @throws Error - For a step that a plain `ctx.exec` under the same ID completed with incomplete
 * output, as `overflow: 'fail'` says. Use a new step ID, or fork the run and invalidate the step.
 */
export async function git(
  ctx: WorkflowContext,
  id: string,
  args: readonly [string, ...string[]],
  options?: Omit<ExecOptions, 'onError' | 'overflow'>,
): Promise<string> {
  // A caller can still widen `options` to `ExecOptions`, so force both fields at runtime.
  const forced = { ...options, onError: 'throw', overflow: 'fail' } as const;
  return (await ctx.exec(id, ['git', ...args], forced)).stdout;
}

/** The most characters of output a {@link CheckOutcome} keeps: the end of the combined streams. */
const CHECK_OUTPUT_CHARS = 4000;

/** How many `status` lines an {@link assertClean} failure message lists. */
const DIRTY_LINES_SHOWN = 10;

/** The last `max` UTF-16 code units of `text`, one fewer when the cut would split a pair. */
function tailChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const start = text.length - max;
  const code = text.charCodeAt(start);
  // A low (trailing) surrogate at the cut would leave half a pair at the start.
  return text.slice(code >= 0xdc00 && code <= 0xdfff ? start + 1 : start);
}

/** The end of a captured stream, which is all of a complete one. */
function endOf(output: CapturedOutput): string {
  return typeof output === 'string' ? output : output.tail;
}

/** Stdout then stderr, separated by a newline when stdout does not end with one. */
function joinStreams(stdout: string, stderr: string): string {
  if (stdout === '' || stderr === '') return stdout + stderr;
  return stdout.endsWith('\n') ? stdout + stderr : `${stdout}\n${stderr}`;
}

/**
 * Run `command` as the durable command `id` and return its exit as data, for commands whose
 * failure the workflow handles, such as a test suite or a build. Every exit code is a saved result,
 * so a resume returns the same outcome without running the command again.
 *
 * `passed` is whether the exit code is in `okExitCodes` (default `[0]`; `'any'` passes every exit).
 * `output` is the end of stdout followed by stderr, at most 4000 characters and never starting
 * inside a surrogate pair. The step saves the end of a stream longer than `maxOutputBytes`, not its
 * start. `truncated` reports that `output` may leave something out: a stream was longer than that,
 * or the text was cut to its end.
 *
 * A command that never exits normally is not a verdict, so it fails the run like any `ctx.exec`
 * failure and a resume runs it again: one that cannot start (a typo or a missing tool), times out
 * (`timeoutMs`, default 300000) or is ended by a signal. Fix the cause, such as installing the tool
 * or raising `timeoutMs`, and resume; `fixUntilGreen` and an `escalate` `accept` never hand such a
 * failure to an agent as code to fix.
 *
 * Pass `worktree: { base: { commit } }` to check one commit in a fresh checkout. What the command
 * writes there is thrown away.
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID, scoped like any `ctx.exec` call.
 * @param command - The argv to run, or an explicit `{ shell }` program.
 * @param options - `ctx.exec` options; `onError` and `overflow` are not accepted, and forwarded
 * values are ignored.
 * @returns Whether the command passed, its exit code, and the end of its output.
 * @throws ExecError - When the command cannot start, times out or is ended by a signal.
 */
export async function check(
  ctx: WorkflowContext,
  id: string,
  command: Command,
  options?: Omit<ExecOptions, 'onError' | 'overflow'>,
): Promise<CheckOutcome> {
  const { okExitCodes = [0], ...rest }: ExecOptions = options ?? {};
  // Every exit is data; `'any'` still rejects a signal, a timeout or a command that cannot start.
  // A caller can still widen `options` to `ExecOptions`, so force both fields at runtime.
  const forced = { okExitCodes: 'any', onError: 'throw', overflow: 'tail' } as const;
  const result = await ctx.exec(id, command, { ...rest, ...forced });
  const { code, stdout, stderr, truncated } = result;
  if (code === null) throw new Error(`Command ${id} reported no exit code.`);
  const combined = joinStreams(endOf(stdout), endOf(stderr));
  const output = tailChars(combined, CHECK_OUTPUT_CHARS);
  const passed = okExitCodes === 'any' || okExitCodes.includes(code);
  return { passed, code, output, truncated: truncated || output !== combined };
}

/**
 * The arguments for an optional revision range, refusing text Git would read as an option, so a
 * range from data cannot change the command: the one range rule of the module notes.
 */
function rangeArgs(range: string | undefined): string[] {
  if (range === undefined) return [];
  if (range === '' || range.startsWith('-') || range.includes('\0'))
    throw new TypeError(
      `Expected a Git revision or range such as main..HEAD, got ${JSON.stringify(range)}`,
    );
  return [range];
}

/** Refuse Git output that should be a full object ID. */
function checkSha(id: string, value: string): string {
  if (!Sha.safeParse(value).success)
    throw new Error(
      `Expected a full Git object ID (${id}), got ${JSON.stringify(value.slice(0, 200))}`,
    );
  return value;
}

/**
 * The commit `HEAD` names, from `git rev-parse HEAD` as the durable command `id`. Record it before
 * work that commits, to diff or list the work's commits afterwards. A `--dry-run` rehearsal
 * synthesizes empty stdout for a command, so there it throws unless you pass `live: true`, which
 * reads the real repository, or an exec fixture answers `id`.
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID.
 * @param options - `ctx.exec` options, such as `worktree` or `cwd`; failures always throw.
 * @returns The full commit ID: 40 (SHA-1) or 64 (SHA-256) lowercase hexadecimal characters.
 * @throws Error - From {@link git}, as when the repository has no commit yet, or when the output is
 * not a full object ID.
 */
export async function head(
  ctx: WorkflowContext,
  id: string,
  options?: Omit<ExecOptions, 'onError' | 'overflow'>,
): Promise<string> {
  return checkSha(id, (await git(ctx, id, ['rev-parse', 'HEAD'], options)).trim());
}

/**
 * Where a directory lies in its repository, as {@link repositoryPrefix} returns it. Two members are
 * functions, so it is not JSON: give a step's `input` or a result only `prefix` or `root`.
 */
export interface RepositoryPrefix {
  /** The directory from the repository root, with a trailing slash (`pkg/app/`); empty at the root. */
  readonly prefix: string;
  /**
   * The repository root from the directory: `../../`, or `.` at the root. Pass it as the `cwd` of
   * another call only when the directory is the run's own: with `options.cwd` it starts from that
   * directory, but a call's `cwd` starts from `ctx.cwd`.
   */
  readonly root: string;
  /**
   * The repository-relative form of a path that is relative to the directory: under `pkg/app`,
   * `src/x.ts` is `pkg/app/src/x.ts` and `../y.ts` is `pkg/y.ts`. The root itself is `.`. Throws a
   * `TypeError` for an empty or absolute path, and for one that leaves the repository.
   */
  readonly toRoot: (path: string) => string;
  /**
   * The form relative to the directory of a repository-relative path, such as one from
   * `worktree.files` or a merge conflict, or null when the path is outside the directory. The
   * directory itself is `.`. Throws as `toRoot` does.
   */
  readonly toCwd: (path: string) => string | null;
}

/** The segments of a relative POSIX path under `from`, resolving `.` and `..` by name. */
function segments(path: string, from: readonly string[] = []): string[] {
  if (path === '' || win32.isAbsolute(path))
    throw new TypeError(
      `Expected a relative path inside the repository, got ${JSON.stringify(path)}`,
    );
  const parts = [...from];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (parts.pop() === undefined)
      throw new TypeError(`Path leaves the repository: ${JSON.stringify(path)}`);
  }
  return parts;
}

/**
 * Where the run's directory lies in its repository, from `git rev-parse --show-prefix` as the
 * durable command `id`, with functions that map paths between the two. Captured `worktree.files`,
 * merge conflicts, {@link status} and {@link changedFiles} name paths from the repository root,
 * while `ctx.cwd`, `ctx.readFile` and an agent's own `cwd` start in the directory where the run
 * started, so in a run from a subdirectory the two do not match without a mapping.
 *
 * ```ts
 * const at = await std.exec.repositoryPrefix(ctx, 'prefix');
 * // Start an isolated call at the root of its checkout, not in the run's subdirectory.
 * const edit = await team.editor.text('edit', { prompt, cwd: at.root, worktree: true });
 * const local = edit.worktree?.files.map((file) => at.toCwd(file.path)) ?? [];
 * ```
 *
 * The saved output rebuilds the same result on a resume, without Git. `options.cwd` names another
 * directory, which the result then describes instead of `ctx.cwd`. A `--dry-run` rehearsal
 * synthesizes empty stdout for a command, which reads as a run at the root: to rehearse one from a
 * subdirectory, pass `live: true`, or answer `id` with an exec fixture such as `pkg/app/` and a line
 * feed.
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID.
 * @param options - `ctx.exec` options, such as `cwd` or `worktree`; failures always throw.
 * @returns The prefix, the way back to the root, and the two mappings.
 * @throws Error - From {@link git}, as outside a repository, or when the output is not a prefix.
 */
export async function repositoryPrefix(
  ctx: WorkflowContext,
  id: string,
  options?: Omit<ExecOptions, 'onError'>,
): Promise<RepositoryPrefix> {
  const output = await git(ctx, id, ['rev-parse', '--show-prefix'], options);
  // Only the line feed that ends the output goes: a directory name may contain any other character.
  const prefix = output.endsWith('\n') ? output.slice(0, -1) : output;
  const base = prefix === '' ? [] : segments(prefix);
  if (prefix !== base.map((part) => `${part}/`).join(''))
    throw new Error(`Expected a Git prefix (${id}), got ${JSON.stringify(prefix.slice(0, 200))}`);
  return {
    prefix,
    root: '../'.repeat(base.length) || '.',
    toRoot: (path) => segments(path, base).join('/') || '.',
    toCwd(path) {
      const parts = segments(path);
      if (base.some((part, index) => part !== parts[index])) return null;
      return parts.slice(base.length).join('/') || '.';
    },
  };
}

/** The Git arguments that list a working tree's changes, with every untracked file or with none. */
function statusArgs(untracked: 'all' | 'no'): readonly [string, ...string[]] {
  return ['--no-optional-locks', 'status', '--porcelain=v1', `--untracked-files=${untracked}`];
}

/**
 * The working tree's status lines, from `git --no-optional-locks status --porcelain=v1
 * --untracked-files=all` as the durable command `id`: one `XY path` line per changed or untracked
 * file (`XY orig -> path` for a staged rename), with paths relative to the repository root and
 * every untracked file listed individually. Ignored files are not listed. A path with spaces,
 * quotes, control or (under the default `core.quotePath`) non-ASCII characters is shown as Git
 * quotes it, in double quotes with C-style escapes; use {@link changedFiles} for exact paths. It
 * takes no optional locks, so it does not contend with Git commands running beside it.
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID.
 * @param options - `ctx.exec` options, such as `worktree` or `cwd`; failures always throw.
 * @returns The status lines in Git's order, without line terminators; empty when the tree is clean.
 * @throws Error - From {@link git}.
 */
export async function status(
  ctx: WorkflowContext,
  id: string,
  options?: Omit<ExecOptions, 'onError' | 'overflow'>,
): Promise<string[]> {
  const output = await git(ctx, id, statusArgs('all'), options);
  return output.split('\n').filter((line) => line !== '');
}

/**
 * Git arguments that turn rename detection off, also in submodules, which `--no-renames` would not.
 * It reads file contents, and in a partial clone Git would fetch them, even in a dry run. Whether a
 * tree is clean does not depend on it, so {@link assertClean} keeps this out of its step's input.
 */
const NO_RENAMES: readonly string[] = ['-c', 'status.renames=false'];

/** Options of {@link assertClean}: `ctx.exec` options, and what counts as a change. */
export interface AssertCleanOptions extends Omit<
  ExecOptions,
  'onError' | 'overflow' | 'okExitCodes'
> {
  /**
   * Accept untracked files; false by default. A `ctx.merge` into the checkout accepts them too, so
   * true checks early what such a merge will require.
   */
  readonly allowUntracked?: boolean | undefined;
  /**
   * Read the real working tree also under a `--dry-run` rehearsal, as every live command does. True
   * by default, except with a `worktree`, where it is refused. False lets a rehearsal pass in a
   * changed checkout: the command then gets empty output, or the answer of an exec fixture.
   */
  readonly live?: boolean;
}

/**
 * Require a clean working tree: no staged, unstaged or untracked change, as {@link status} lists
 * them, but with a rename as a deletion and an addition. Unlike the other helpers it is one local
 * step, `id`, that fails when the tree is not clean, so nothing is saved and a resume checks again:
 * clean the tree and resume the same run. A check that passed is saved, and replays as passed after
 * later steps change the tree.
 *
 * Use it before the first agent call of a workflow that merges into the checkout at its end, with
 * `allowUntracked: true` for the rule of `ctx.merge`.
 *
 * ```ts
 * await std.exec.assertClean(ctx, 'clean', { allowUntracked: true });
 * ```
 *
 * The step's identity is a versioned constant with the Git arguments, `cwd` and the environment
 * options (`env`, `inheritEnv`, `passEnv` and `scrubEnv`, each only when set), not the callback
 * text. The command takes no optional locks and does not detect renames, which in a partial clone
 * would fetch file contents. So a `--dry-run` rehearsal runs it for real and stops where the real
 * run would. Pass `live: false`, or stub the step with `--stub-steps`, to rehearse from a changed
 * checkout.
 *
 * @param ctx - The workflow context.
 * @param id - The step ID.
 * @param options - `allowUntracked`, `live`, and `ctx.exec` options, such as `worktree` or `cwd`;
 * failures always throw.
 * @returns Nothing, when the tree is clean.
 * @throws Error - `Expected a clean working tree (<id>): ...`, listing the first changed paths.
 * @throws ExecError - When Git fails or its output passes `maxOutputBytes`.
 */
export async function assertClean(
  ctx: WorkflowContext,
  id: string,
  options: AssertCleanOptions = {},
): Promise<void> {
  const { allowUntracked = false, worktree, retry, meta, ...command } = options;
  const { live = worktree === undefined } = command;
  const args = statusArgs(allowUntracked ? 'no' : 'all');
  await ctx.step(id, {
    input: { args, cwd: command.cwd ?? null, ...environmentIdentity(command) },
    schema: z.null(),
    version: ASSERT_CLEAN_VERSION,
    identity: 'version',
    ...(worktree === undefined ? {} : { worktree }),
    ...(retry === undefined ? {} : { retry }),
    ...(meta === undefined ? {} : { meta }),
    async run({ exec }) {
      // A caller can still widen `options` to `ExecOptions`. A failed or cut read must not pass.
      const forced = { okExitCodes: [0], onError: 'throw', overflow: 'fail' } as const;
      const labels = meta === undefined ? {} : { meta };
      const { stdout } = await exec(['git', ...NO_RENAMES, ...args], {
        ...command,
        live,
        ...labels,
        ...forced,
      });
      const lines = stdout.split('\n').filter((line) => line !== '');
      if (lines.length > 0) throw new Error(dirtyTree(id, lines, allowUntracked));
      return null;
    },
  });
}

/**
 * The environment options of a command that runs inside a step, for the step's input. They can name
 * another repository, as `GIT_DIR` does. As in the identity of a `ctx.exec` command, an option that
 * changes nothing is left out, and names are sorted without duplicates.
 */
function environmentIdentity(command: ExecOptions): Readonly<Record<string, JsonValue>> {
  const { env = {}, inheritEnv = true, passEnv = [], scrubEnv = false } = command;
  const names = (list: readonly string[]): string[] => [...new Set(list)].sort();
  return {
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(inheritEnv ? {} : { inheritEnv }),
    ...(passEnv.length === 0 ? {} : { passEnv: names(passEnv) }),
    ...(scrubEnv === false ? {} : { scrubEnv: scrubEnv === true ? [] : names(scrubEnv) }),
  };
}

/** What {@link assertClean} says about the `git status` lines of a tree that is not clean. */
function dirtyTree(id: string, lines: readonly string[], allowUntracked: boolean): string {
  const shown = lines.slice(0, DIRTY_LINES_SHOWN).map((line) => line.trim());
  const more = lines.length - shown.length;
  const kind = `changed${allowUntracked ? '' : ' or untracked'} ${lines.length === 1 ? 'path' : 'paths'}`;
  return `Expected a clean working tree (${id}): ${String(lines.length)} ${kind}: ${shown.join('; ')}${more > 0 ? `; and ${String(more)} more` : ''}. Commit or discard ${lines.length === 1 ? 'it' : 'them'}, then resume the run.`;
}

/**
 * A textual diff, from `git diff --no-color --no-ext-diff --no-relative [range] --` as the durable
 * command `id`, with paths relative to the repository root. Without `range` it is the unstaged
 * changes (the working tree against the index); pass `HEAD` for every uncommitted change to
 * tracked files, or a range such as `main...HEAD` for committed work. Untracked files are never
 * included. Output past `maxOutputBytes` (default 1 MiB) fails the step rather than returning a
 * partial diff.
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID.
 * @param range - A revision or range; it must not be empty, start with `-` or contain NUL (the
 * module's range rule).
 * @param options - `ctx.exec` options, such as `worktree`, `cwd` or `maxOutputBytes`; failures
 * always throw.
 * @returns The diff text; empty when nothing differs.
 * @throws TypeError - Before any effect, when `range` is empty, starts with `-` or contains NUL.
 * @throws Error - From {@link git}.
 */
export async function diff(
  ctx: WorkflowContext,
  id: string,
  range?: string,
  options?: Omit<ExecOptions, 'onError' | 'overflow'>,
): Promise<string> {
  return git(
    ctx,
    id,
    ['diff', '--no-color', '--no-ext-diff', '--no-relative', ...rangeArgs(range), '--'],
    options,
  );
}

/**
 * The `git diff --stat` arguments of {@link diffStat}: names up to 10000 columns wide, so no path
 * is abbreviated whatever `COLUMNS` or `diff.statNameWidth` says, and a graph of at most 40 columns.
 */
const STAT_ARGS: readonly string[] = ['--stat=10000,10000', '--stat-graph-width=40'];

/**
 * A summary of a diff, one line per changed file with its count of changed lines and a graph of
 * them, then a total line, from `git -c core.quotePath=false diff --stat=10000,10000
 * --stat-graph-width=40 --no-color --no-ext-diff --no-relative --end-of-options [range] --` as the
 * durable command `id`. It covers what {@link diff} covers: without `range` the unstaged changes,
 * with `HEAD` every uncommitted change to tracked files, or a range such as `main...HEAD`;
 * untracked files are never included. Paths are relative to the repository root and never
 * abbreviated; Git still quotes a path with a control character, a double quote or a backslash.
 * Use it to show the shape of a change in a prompt or a report when the whole diff is too long.
 *
 * ```text
 *  src/parser.ts       | 12 +++++++++---
 *  test/parser.test.ts | 30 ++++++++++++++++++++++++++++++
 *  2 files changed, 39 insertions(+), 3 deletions(-)
 * ```
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID.
 * @param range - A revision or range; it must not be empty, start with `-` or contain NUL (the
 * module's range rule).
 * @param options - `ctx.exec` options, such as `worktree` or `cwd`; failures always throw.
 * @returns The summary as Git prints it, each line starting with a space and ending with a line
 * feed; empty when nothing differs.
 * @throws TypeError - Before any effect, when `range` is empty, starts with `-` or contains NUL.
 * @throws Error - From {@link git}.
 */
export async function diffStat(
  ctx: WorkflowContext,
  id: string,
  range?: string,
  options?: Omit<ExecOptions, 'onError' | 'overflow'>,
): Promise<string> {
  const args = ['diff', ...STAT_ARGS, '--no-color', '--no-ext-diff', '--no-relative'];
  return git(
    ctx,
    id,
    ['-c', 'core.quotePath=false', ...args, '--end-of-options', ...rangeArgs(range), '--'],
    options,
  );
}

/**
 * The paths a diff touches, from `git diff --name-only -z --no-renames --no-relative [range] --` as
 * the durable command `id`: relative to the repository root and exactly as stored, never quoted.
 * Rename detection is off, so a renamed file lists both its old and new path. As for {@link diff},
 * without `range` it covers the unstaged changes, and untracked files are never included.
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID.
 * @param range - A revision or range; it must not be empty, start with `-` or contain NUL (the
 * module's range rule).
 * @param options - `ctx.exec` options, such as `worktree` or `cwd`; failures always throw.
 * @returns The changed paths in Git's order; empty when nothing changed.
 * @throws TypeError - Before any effect, when `range` is empty, starts with `-` or contains NUL.
 * @throws Error - From {@link git}.
 */
export async function changedFiles(
  ctx: WorkflowContext,
  id: string,
  range?: string,
  options?: Omit<ExecOptions, 'onError' | 'overflow'>,
): Promise<string[]> {
  const output = await git(
    ctx,
    id,
    ['diff', '--name-only', '-z', '--no-renames', '--no-relative', ...rangeArgs(range), '--'],
    options,
  );
  return output.split('\0').filter((path) => path !== '');
}

/**
 * The commits in `range`, oldest first, from `git rev-list --reverse <range> --` as the durable
 * command `id`; for example `${base}..HEAD` lists the commits made since `base`.
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID.
 * @param range - A revision range such as `main..HEAD`; it must not be empty, start with `-` or
 * contain NUL (the module's range rule).
 * @param options - `ctx.exec` options, such as `worktree` or `cwd`; failures always throw.
 * @returns Full commit IDs, oldest first; empty when the range has no commits.
 * @throws TypeError - Before any effect, when `range` is empty, starts with `-` or contains NUL.
 * @throws Error - From {@link git}, or when a line is not a full object ID.
 */
export async function commits(
  ctx: WorkflowContext,
  id: string,
  range: string,
  options?: Omit<ExecOptions, 'onError' | 'overflow'>,
): Promise<string[]> {
  const output = await git(ctx, id, ['rev-list', '--reverse', ...rangeArgs(range), '--'], options);
  return output
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => checkSha(id, line));
}

/**
 * The `git log` format of {@link log}: the fields of a {@link Commit} in order, each followed by
 * NUL (the last by the `-z` record terminator). Git writes no NUL inside these fields.
 */
const LOG_FORMAT = '--format=%H%x00%h%x00%an%x00%aI%x00%s';

/** How many fields {@link LOG_FORMAT} writes per commit. */
const LOG_FIELDS = 5;

/**
 * The commits in `range` with their metadata, oldest first (the order of {@link commits}), from one
 * `git -c core.abbrev=auto log -z --reverse --no-color --no-show-signature --encoding=UTF-8
 * --format=%H%x00%h%x00%an%x00%aI%x00%s --end-of-options <range> --` as the durable command `id`.
 * Each entry is a `std.types.Commit`: the full commit ID and its abbreviation at Git's default
 * length (at least 7 characters, whatever `core.abbrev` the repository sets), the author name as
 * recorded (no mailmap), the author date in strict ISO 8601 and the subject line. The fields are
 * NUL-separated, so any name or subject parses exactly; signatures are never shown and messages
 * are re-encoded to UTF-8. For example, `${base}..HEAD` lists the commits made since `base`.
 *
 * @param ctx - The workflow context.
 * @param id - The command's step ID.
 * @param range - A revision range such as `main..HEAD`; it must not be empty, start with `-` or
 * contain NUL (the module's range rule).
 * @param options - `ctx.exec` options, such as `worktree` or `cwd`; failures always throw.
 * @returns The commits, oldest first; empty when the range has no commits.
 * @throws TypeError - Before any effect, when `range` is empty, starts with `-` or contains NUL.
 * @throws Error - From {@link git}, when a commit ID is not a full object ID, or when the output
 * is not the expected NUL-separated records (`Unexpected git log output (<id>)`).
 */
export async function log(
  ctx: WorkflowContext,
  id: string,
  range: string,
  options?: Omit<ExecOptions, 'onError' | 'overflow'>,
): Promise<Commit[]> {
  const args = ['-z', '--reverse', '--no-color', '--no-show-signature', '--encoding=UTF-8'];
  // `core.abbrev` may be 4 to 6, shorter than a Commit's shortSha allows; `auto` is Git's default.
  const output = await git(
    ctx,
    id,
    [
      '-c',
      'core.abbrev=auto',
      'log',
      ...args,
      LOG_FORMAT,
      '--end-of-options',
      ...rangeArgs(range),
      '--',
    ],
    options,
  );
  const fields = output.split('\0');
  // Every record ends with NUL, so complete output splits into whole records and one empty tail.
  if (fields.pop() !== '' || fields.length % LOG_FIELDS !== 0)
    throw new Error(`Unexpected git log output (${id}): ${JSON.stringify(output.slice(0, 200))}`);
  const list: Commit[] = [];
  for (let start = 0; start < fields.length; start += LOG_FIELDS) {
    const [sha = '', shortSha, author, date, subject] = fields.slice(start, start + LOG_FIELDS);
    const parsed = Commit.safeParse({ sha: checkSha(id, sha), shortSha, author, date, subject });
    if (!parsed.success || !sha.startsWith(parsed.data.shortSha))
      throw new Error(
        `Unexpected git log output (${id}): ${JSON.stringify(fields.slice(start, start + LOG_FIELDS))}`,
      );
    list.push(parsed.data);
  }
  return list;
}

/**
 * The repository-relative path rule of {@link isRepoPath}: not absolute on POSIX or Windows, no
 * drive-letter prefix (`C:/x`, `C:x`), no backslash or NUL, and no `.`, `..`, empty or `.git`
 * segment.
 */
function checkPath(path: string): void {
  if (!isRepoPath(path))
    throw new Error('Use a repository-relative path without dot segments or .git');
}

/** Whether `error` is a file system error with `code`, such as `ENOENT`. */
function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** The SHA-256 of `bytes`, as receipts carry it. */
function sha256(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The absolute path of the artifact in the checkout `cwd`, with its missing parent directories
 * created one level at a time. Refuses a parent that resolves outside the checkout.
 */
async function artifactTarget(cwd: string, path: string): Promise<string> {
  const root = await realpath(cwd);
  let parent = root;
  for (const part of path.split('/').slice(0, -1)) {
    parent = resolve(parent, part);
    try {
      await mkdir(parent);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
    const actual = relative(root, await realpath(parent));
    const escaped = actual === '..' || actual.startsWith('..' + sep);
    if (escaped || isAbsolute(actual)) throw new Error('Artifact parent escapes checkout');
  }
  return resolve(root, path);
}

/** The bytes of the committed file at `target`, or null when there is none. */
async function readArtifact(target: string, path: string): Promise<Buffer | null> {
  try {
    // Writing through a symbolic link could leave the checkout, so only a file itself is replaced.
    if (!(await lstat(target)).isFile()) throw new Error(`Artifact ${path} is not a regular file`);
    return await readFile(target);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

/** Options of {@link committedArtifact}; `ifMatch` and `onError` read as for `ctx.writeFile`. */
export interface CommittedArtifactOptions {
  /**
   * Null, the default, only creates the file. A SHA-256 replaces the committed version with that
   * hash, such as the `sha256` of an earlier receipt.
   */
  readonly ifMatch?: string | null | undefined;
  /**
   * Throw failures by default, or save the final failure of the write or the merge and return it as
   * `Settled`. A resume then returns the same failure, also when its cause is gone.
   */
  readonly onError?: ErrorMode | undefined;
}

/**
 * Publish a file through a managed checkout and return the outcome, failures included, as saved
 * data; see the throwing overload for the steps.
 *
 * @param ctx - The workflow context.
 * @param path - The repository-relative target path.
 * @param content - The UTF-8 file content.
 * @param options - `onError: 'return'`, and the `ifMatch` baseline.
 * @returns The receipt, or the saved failure of the write or the merge. A checkout that cannot be
 * created still throws.
 * @throws Error - Before any effect, for an invalid `path` or `ifMatch`.
 */
export function committedArtifact(
  ctx: WorkflowContext,
  path: string,
  content: string,
  options: CommittedArtifactOptions & { readonly onError: 'return' },
): Promise<Settled<WriteFileResult>>;
/**
 * Publish a file through a managed checkout, so later writers see a committed artifact rather than
 * an untracked one. It creates the worktree `document`, writes `content` to `path` in one local
 * step `write` on that worktree, then merges it into the workflow checkout as `publish`
 * (`target: 'checkout'`, `onConflict: 'fail'`). The step creates missing parent directories one
 * level at a time and refuses a parent that resolves outside the checkout (through a symbolic link,
 * for example).
 *
 * Without `ifMatch` the file must be new: an existing one is refused, also when it already holds
 * `content`. With `ifMatch: <sha256>` the step reads the committed file and replaces it only when it
 * has that hash. As with `ctx.writeFile`, a file that already holds `content` succeeds whatever
 * `ifMatch` says, and the receipt names the hash that was found. A missing file, another hash and a
 * symbolic link are refused before the merge, so the workflow checkout is unchanged.
 *
 * The step's identity is a versioned constant with the path, the content and a given SHA-256, not
 * the callback text. The IDs are fixed, so a second call in the same scope collides: wrap each call
 * in `ctx.scope` or call it on `ctx.within(prefix)`.
 *
 * @typeParam TMode - The error mode; `'throw'` when `onError` is omitted.
 * @param ctx - The workflow context.
 * @param path - The repository-relative target path.
 * @param content - The UTF-8 file content.
 * @param options - The `ifMatch` baseline and the error mode.
 * @returns A receipt: the absolute target under `ctx.cwd`, the content's SHA-256 and byte length,
 * and in `previousSha256` the hash of the committed file found, or null when it was created.
 * @throws TypeError - Before any effect, when `ifMatch` is neither null nor a SHA-256.
 * @throws Error - Before any effect, when `path` is absolute or starts with a drive letter, or has a
 * `.`, `..`, empty or `.git` segment, a backslash or a NUL; from the step, when a parent escapes the
 * checkout, the file exists without `ifMatch`, or it is not the version `ifMatch` names; and from
 * the merge, when it conflicts, or when the workflow checkout has uncommitted changes to tracked
 * files or an untracked file at `path`.
 */
export function committedArtifact<TMode extends ErrorMode = 'throw'>(
  ctx: WorkflowContext,
  path: string,
  content: string,
  options?: CommittedArtifactOptions & { readonly onError?: TMode | undefined },
): Promise<EffectResult<WriteFileResult, TMode>>;
export async function committedArtifact(
  ctx: WorkflowContext,
  path: string,
  content: string,
  options: CommittedArtifactOptions = {},
): Promise<WriteFileResult | Settled<WriteFileResult>> {
  checkPath(path);
  const { ifMatch = null, onError = 'throw' } = options;
  if (ifMatch !== null && !Sha256.safeParse(ifMatch).success)
    throw new TypeError(
      `ifMatch must be null or a SHA-256 of 64 lowercase hexadecimal characters; got ${JSON.stringify(ifMatch)}.`,
    );
  const tree = await ctx.worktree('document');
  const schema: z.ZodType<string | null> = ifMatch === null ? z.null() : Sha256;
  const written = await ctx.step('write', {
    // Without a baseline the input is what it was before `ifMatch` existed, so old writes replay.
    input: { out: path, content, ...(ifMatch === null ? {} : { ifMatch }) },
    worktree: tree,
    version: COMMITTED_ARTIFACT_VERSION,
    identity: 'version',
    schema,
    onError,
    async run({ cwd }) {
      const target = await artifactTarget(cwd, path);
      if (ifMatch === null) {
        try {
          await writeFile(target, content, { flag: 'wx' });
        } catch (cause) {
          if (!hasCode(cause, 'EEXIST')) throw cause;
          throw new Error(`Artifact ${path} already exists at HEAD; pass ifMatch to replace it`, {
            cause,
          });
        }
        return null;
      }
      const found = await readArtifact(target, path);
      if (found === null)
        throw new Error(`Artifact ${path} is missing, not the expected sha256 ${ifMatch}`);
      const previous = sha256(found);
      if (previous !== ifMatch && previous !== sha256(content))
        throw new Error(`Artifact ${path} has sha256 ${previous}, not the expected ${ifMatch}`);
      await writeFile(target, content);
      return previous;
    },
  });
  // Only `onError: 'return'` gives an object; otherwise a failure has thrown.
  const settled = typeof written === 'object' && written !== null;
  if (settled && !written.ok) return written;
  const merged = await ctx.merge('publish', [tree], {
    target: 'checkout',
    onConflict: 'fail',
    onError,
  });
  if ('ok' in merged && !merged.ok) return merged;
  const receipt: WriteFileResult = {
    path: resolve(ctx.cwd, path),
    sha256: sha256(content),
    bytes: Buffer.byteLength(content),
    previousSha256: settled ? written.value : written,
  };
  return onError === 'return' ? { ok: true, value: receipt } : receipt;
}
