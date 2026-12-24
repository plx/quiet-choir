// The local check suite as one durable step. A workflow step has no shell time limit, so the
// native check-start/check-wait slices and the fixer-runs-the-suite protocol are gone: the step
// installs dependencies when package.json or the lockfile changed, runs the suite with its output
// in a log file, and returns a small verdict pinned to the head it ran at.
import { availableParallelism, loadavg } from 'node:os';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Settled, StepContext, WorkflowContext } from 'quiet-choir';
import { Check, type Check as CheckResult } from '../contracts.js';
import { checkedOut, git, run } from './git.js';
import { dirtyTreeLog, failedStep, foreignWorktree, stripAnsi, tail } from './policy.js';

const STAMP = '.merge-down-lock-hash';
const MINUTE = 60_000;
const INSTALL_LIMIT = 20 * MINUTE;
const SUITE_LIMIT = 45 * MINUTE;

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The dependency key of `dir`: the blob hashes of package.json and package-lock.json, one per line,
 * so a manifest edit without a lockfile update invalidates installed dependencies too. Null when
 * either file is missing.
 */
async function dependencyKey(context: StepContext, dir: string): Promise<string | null> {
  const hashed = await run(context, ['git', 'hash-object', 'package.json', 'package-lock.json'], {
    cwd: dir,
  });
  if (hashed.code !== 0) return null;
  return hashed.stdout.trim().split(/\s+/).join('\n');
}

/**
 * Install the worktree's dependencies with `npm ci` unless node_modules was installed from the same
 * package.json and lockfile (a stamp holds their {@link dependencyKey}). Returns whether it
 * installed, or the failed install's output; null hash means there is no lockfile.
 */
export async function provisionDependencies(
  context: StepContext,
  workdir: string,
): Promise<{ hash: string | null; installed: boolean; failure: string | null }> {
  const hash = await dependencyKey(context, workdir);
  if (hash === null) return { hash: null, installed: false, failure: null };
  const stamp = join(workdir, 'node_modules', STAMP);
  if ((await readText(stamp))?.trim() === hash) return { hash, installed: false, failure: null };
  const installed = await run(context, ['npm', 'ci', '--no-audit', '--no-fund'], {
    cwd: workdir,
    timeoutMs: INSTALL_LIMIT,
  });
  if (installed.code !== 0)
    return { hash, installed: false, failure: stripAnsi(installed.stdout + installed.stderr) };
  await mkdir(join(workdir, 'node_modules'), { recursive: true });
  await writeFile(stamp, hash);
  return { hash, installed: true, failure: null };
}

/** Where and what {@link checkSuite} runs. A package adds whose worktree it is, such as a PR. */
export interface SuiteInput {
  readonly workdir: string;
  readonly dir: string;
  readonly label: string;
  readonly command: string;
}

/** A package's own part of {@link checkSuite}. */
export interface SuiteOwner {
  /** The step's version; each package has its own. */
  readonly version: string;
  /** Why the worktree is not the run's own, from the ref it has checked out (null when detached). */
  readonly foreign: (ref: string | null) => string | null;
}

/** The failed step of a check that refused a worktree of another run. */
export const FOREIGN_WORKTREE = 'foreign worktree';

/**
 * Run the check suite (`command`, default `npm run check`) at the worktree's HEAD, with its output
 * in `<dir>/<label>.log` and the last 40 lines in `<label>.excerpt.txt` when it fails. A worktree
 * that `foreign` refuses belongs to another run, and fails as `foreign worktree` with the refusal in
 * `error`, running nothing. The suite certifies a clean HEAD only: a worktree with uncommitted or
 * untracked changes fails as `dirty worktree` without running it (the log and excerpt list the
 * changes), a HEAD that moved while the suite ran fails as `HEAD moved`, and a worktree the install
 * or the suite left dirty fails as `dirty worktree` too (the excerpt lists the changes, then the
 * suite's last 40 lines). Under load (1-minute load above the core count) Vitest is capped at 4
 * workers. A step failure, such as a command that cannot start, settles as a failed check with its
 * message in `error`. All of `input`, with what the package added to it, is the step's input. The
 * execute-epic-ticket package runs its checks with it too.
 */
export async function checkSuite(
  ctx: WorkflowContext,
  id: string,
  input: SuiteInput,
  owner: SuiteOwner,
): Promise<CheckResult> {
  const settled: Settled<CheckResult> = await ctx.step(id, {
    identity: 'version',
    version: owner.version,
    input: { ...input },
    schema: Check,
    onError: 'return',
    // The install, the suite and the Git commands around them. With a limit, `workflow tick` lets the
    // step finish after its deadline.
    timeoutMs: INSTALL_LIMIT + SUITE_LIMIT + 5 * MINUTE,
    async run(context) {
      const W = input.workdir;
      const log = join(input.dir, `${input.label}.log`);
      const excerptFile = join(input.dir, `${input.label}.excerpt.txt`);
      await mkdir(input.dir, { recursive: true });
      const started = performance.now();
      const seconds = (): number => Math.round((performance.now() - started) / 1000);
      const head = await git(context, W, ['rev-parse', 'HEAD']);
      const foreign = owner.foreign(await checkedOut(context, W));
      if (foreign !== null)
        return {
          passed: false,
          head,
          failedStep: FOREIGN_WORKTREE,
          exitCode: null,
          seconds: seconds(),
          installedDependencies: false,
          maxWorkers: null,
          log: null,
          excerptFile: null,
          error: foreign,
        };
      // Untrimmed: a porcelain line starts with its status columns, which can be a space.
      const porcelain = ['git', 'status', '--porcelain', '--untracked-files=normal'] as const;
      const dirtyListing = async (): Promise<string | null> => {
        const status = await run(context, porcelain, { cwd: W });
        if (status.code !== 0)
          throw new Error(`git status failed: ${tail(status.stderr || status.stdout, 20)}`);
        return dirtyTreeLog(head, status.stdout);
      };
      // The suite's own log, when it ran, stays the log; the excerpt leads with the listing.
      const dirtyVerdict = async (
        listing: string,
        installed: boolean,
        suite: { text: string; exitCode: number | null; maxWorkers: string | null } | null,
      ): Promise<CheckResult> => {
        if (suite === null) await writeFile(log, listing);
        await writeFile(
          excerptFile,
          suite === null ? listing : `${listing}${tail(suite.text, 40)}\n`,
        );
        return {
          passed: false,
          head,
          failedStep: 'dirty worktree',
          exitCode: suite?.exitCode ?? null,
          seconds: seconds(),
          installedDependencies: installed,
          maxWorkers: suite?.maxWorkers ?? null,
          log,
          excerptFile,
          error: null,
        };
      };
      const before = await dirtyListing();
      if (before !== null) return dirtyVerdict(before, false, null);
      const deps = await provisionDependencies(context, W);
      if (deps.failure !== null) {
        await writeFile(log, deps.failure);
        await writeFile(excerptFile, `${tail(deps.failure, 30)}\n`);
        return {
          passed: false,
          head,
          failedStep: 'npm ci',
          exitCode: null,
          seconds: seconds(),
          installedDependencies: false,
          maxWorkers: null,
          log,
          excerptFile,
          error: null,
        };
      }
      // Provisioning can rewrite tracked files (a lockfile an install touches).
      const provisioned = await dirtyListing();
      if (provisioned !== null) return dirtyVerdict(provisioned, deps.installed, null);
      const busy = loadavg()[0] ?? 0;
      const maxWorkers = busy > availableParallelism() ? '4' : null;
      // Grouped so every part of a compound command logs; the newline ends a trailing comment.
      const suite = await run(
        context,
        ['bash', '-c', `{ ${input.command}\n} > "$1" 2>&1`, 'check-suite', log],
        {
          cwd: W,
          env: {
            NO_COLOR: '1',
            FORCE_COLOR: '0',
            ...(maxWorkers === null ? {} : { VITEST_MAX_WORKERS: maxWorkers }),
          },
          timeoutMs: SUITE_LIMIT,
        },
      );
      const text = stripAnsi((await readText(log)) ?? '');
      // A suite that commits or checks out leaves a result that certifies neither head.
      const after = await git(context, W, ['rev-parse', 'HEAD']);
      const moved = after !== head;
      // A suite that edits a tracked file or leaves one behind certified a tree HEAD does not hold.
      const left = moved ? null : await dirtyListing();
      if (left !== null)
        return dirtyVerdict(left, deps.installed, { text, exitCode: suite.code, maxWorkers });
      const passed = suite.code === 0 && !moved;
      if (moved)
        await writeFile(
          excerptFile,
          `HEAD moved from ${head} to ${after} while the suite ran.\n${tail(text, 40)}\n`,
        );
      else if (!passed) await writeFile(excerptFile, `${tail(text, 40)}\n`);
      return {
        passed,
        head,
        failedStep: passed ? null : moved ? 'HEAD moved' : failedStep(text),
        exitCode: suite.code,
        seconds: seconds(),
        installedDependencies: deps.installed,
        maxWorkers,
        log,
        excerptFile: passed ? null : excerptFile,
        error: null,
      };
    },
  });
  if (settled.ok) return settled.value;
  return {
    passed: false,
    head: null,
    failedStep: null,
    exitCode: null,
    seconds: 0,
    installedDependencies: false,
    maxWorkers: null,
    log: null,
    excerptFile: null,
    error: settled.error.message,
  };
}

/** {@link checkSuite} in a PR's worktree, which must be on the local branch of `pr`. */
export function runCheck(
  ctx: WorkflowContext,
  id: string,
  input: SuiteInput & { readonly pr: number },
): Promise<CheckResult> {
  return checkSuite(ctx, id, input, {
    version: 'merge-down.check/4',
    foreign: (ref) => foreignWorktree(ref, input.pr),
  });
}
