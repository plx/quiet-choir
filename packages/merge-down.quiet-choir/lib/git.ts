// Git mechanics of merge-down-pr as durable local steps: the sync (worktree, fork points, rebase),
// the snapshot after conflict resolution, the fixer verification, the push with lease and the
// branch cleanup. Each is one ctx.step identified by a version constant and its input, never its
// callback text, so a reformatted helper does not strand a run, and each reads before it writes,
// because a step is at least once: a retry after a crash finds the state the last attempt left.
//
// Every command runs through the step's context.exec, so a rehearsal answers it from fixtures.
// Git commands run with the worktree as cwd rather than `git -C <path>`, which keeps their argv free
// of run-specific paths for fixture rules.
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  z,
  type ExecResult,
  type Settled,
  type StepContext,
  type WorkflowContext,
} from 'quiet-choir';
import * as std from 'quiet-choir/std';
import { Sync, type Sync as SyncResult } from '../contracts.js';
import {
  foreignWorktree,
  forkPointRef,
  localBranch,
  publishPlan,
  refLockContention,
  remoteMoved,
  stripAnsi,
  transientPush,
} from './policy.js';

/** Where a run keeps its worktree and state: `<root>/worktree` and `<root>/state/pr-N`. */
export interface Paths {
  readonly root: string;
  readonly workdir: string;
  readonly stateDir: string;
  readonly dir: string;
}

const LARGE = 64 * 1024 * 1024;

/**
 * Run a command and return its result whatever its exit code; a signal or timeout still throws. A
 * stream past its cap is an excerpt that marks its gap, which is enough for a log or a message.
 * Output that is parsed must be complete: pass `overflow: 'fail'`, and longer output throws.
 */
export async function run(
  context: StepContext,
  argv: readonly [string, ...string[]],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    readonly overflow?: 'fail';
  } = {},
): Promise<ExecResult<string>> {
  const result = await context.exec([...argv], {
    ...options,
    ...(options.env === undefined ? {} : { env: { ...options.env } }),
    okExitCodes: 'any',
  });
  if (result.code === null)
    throw new Error(`${argv.join(' ')} ended by ${result.signal ?? 'a signal'}`);
  const { stdout, stderr } = result;
  return { ...result, stdout: std.text.excerpt(stdout), stderr: std.text.excerpt(stderr) };
}

/** The error of a git command that exited nonzero, with the output's tail. */
function gitFailure(args: readonly string[], result: ExecResult<string>): Error {
  const detail = (result.stderr || result.stdout).trim().slice(-2000);
  return new Error(`git ${args.join(' ')} exited ${String(result.code)}: ${detail}`);
}

/** Run git in `cwd` and return its trimmed stdout; a nonzero exit throws with the output's tail. */
export async function git(
  context: StepContext,
  cwd: string,
  args: readonly string[],
  options: { readonly env?: Readonly<Record<string, string>>; readonly large?: boolean } = {},
): Promise<string> {
  const result = await run(context, ['git', ...args], {
    cwd,
    overflow: 'fail',
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.large ? { maxOutputBytes: LARGE } : {}),
  });
  if (result.code !== 0) throw gitFailure(args, result);
  return result.stdout.trim();
}

/** Whether git exits 0. */
async function gitOk(context: StepContext, cwd: string, args: readonly string[]): Promise<boolean> {
  return (await run(context, ['git', ...args], { cwd })).code === 0;
}

/** The waits before each repeated fetch, in milliseconds. */
const FETCH_DELAYS_MS = [500, 2_000, 5_000];

/**
 * Run `git fetch` with `args` in `cwd`. The worktree shares its refs with the checkout the run was
 * launched from, so a fetch someone runs there can hold a ref lock for a moment: a fetch that fails
 * on one is repeated after each of `delaysMs`. Any other failure, or the last attempt's, throws.
 */
export async function fetchRefs(
  context: StepContext,
  cwd: string,
  args: readonly string[],
  delaysMs: readonly number[] = FETCH_DELAYS_MS,
): Promise<void> {
  const argv = ['fetch', ...args];
  for (let attempt = 0; ; attempt++) {
    // Git translates its messages, and the retry reads them.
    const result = await run(context, ['git', ...argv], { cwd, env: { LC_ALL: 'C' } });
    if (result.code === 0) return;
    const wait = delaysMs[attempt];
    if (wait === undefined || !refLockContention(result.stderr)) throw gitFailure(argv, result);
    await delay(wait, undefined, { signal: context.signal });
  }
}

const remoteBranchExists = (context: StepContext, W: string, branch: string): Promise<boolean> =>
  gitOk(context, W, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);

/** The worktree's `git symbolic-ref HEAD`, or null on a detached HEAD. */
export async function checkedOut(context: StepContext, W: string): Promise<string | null> {
  const ref = await run(context, ['git', 'symbolic-ref', '--quiet', 'HEAD'], { cwd: W });
  return ref.code === 0 ? ref.stdout.trim() : null;
}

/** Whether a rebase is still in progress in the worktree. */
export async function rebaseInProgress(context: StepContext, W: string): Promise<boolean> {
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const path = await git(context, W, ['rev-parse', '--path-format=absolute', '--git-path', name]);
    if (existsSync(path)) return true;
  }
  return false;
}

/** Create the persistent worktree at the default branch unless it exists. */
async function ensureWorktree(context: StepContext, paths: Paths, base: string): Promise<boolean> {
  if (existsSync(join(paths.workdir, '.git'))) return false;
  await mkdir(paths.root, { recursive: true });
  await fetchRefs(context, context.cwd, ['--quiet', 'origin', base]);
  await git(context, context.cwd, ['worktree', 'add', '--detach', paths.workdir, `origin/${base}`]);
  return true;
}

/** An open pull request as fork-point recording reads it. */
export interface OpenBranch {
  readonly number: number;
  readonly baseRefName: string;
  readonly headRefName: string;
}

/**
 * Record each stacked PR's fork point (its parent's head as the child saw it) the first time any
 * run sees it, and never overwrite it. The refs live in the shared repository, so the native
 * script and this package honor each other's records.
 */
async function recordForkPoints(
  context: StepContext,
  W: string,
  base: string,
  open: readonly OpenBranch[],
): Promise<number[]> {
  const recorded: number[] = [];
  for (const q of open) {
    if (q.baseRefName === base) continue;
    const ref = forkPointRef(q.number);
    if (await gitOk(context, W, ['rev-parse', '--verify', '--quiet', ref])) continue;
    if (!(await remoteBranchExists(context, W, q.baseRefName))) continue;
    if (!(await remoteBranchExists(context, W, q.headRefName))) continue;
    const parent = `origin/${q.baseRefName}`;
    // Only trust an intact stack: the parent's current head must be inside the child.
    if (
      !(await gitOk(context, W, ['merge-base', '--is-ancestor', parent, `origin/${q.headRefName}`]))
    )
      continue;
    await git(context, W, ['update-ref', ref, await git(context, W, ['rev-parse', parent])]);
    recorded.push(q.number);
  }
  return recorded;
}

/** What a snapshot of the rebased branch reports. */
export const Snapshot = z.object({
  head: z.string(),
  ownCommits: z.int(),
  stat: z.string(),
});
export type Snapshot = z.output<typeof Snapshot>;

/** Write own.diff, own.stat and commits.txt for HEAD against the default branch. */
async function snapshotFiles(context: StepContext, paths: Paths, base: string): Promise<Snapshot> {
  const W = paths.workdir;
  if (await rebaseInProgress(context, W))
    throw new Error('a rebase is still in progress in the worktree');
  await mkdir(paths.dir, { recursive: true });
  const target = `origin/${base}`;
  const head = await git(context, W, ['rev-parse', 'HEAD']);
  await git(context, W, ['diff', `--output=${join(paths.dir, 'own.diff')}`, `${target}...HEAD`]);
  const stat = await git(context, W, ['diff', '--stat=120', `${target}...HEAD`], { large: true });
  await writeFile(join(paths.dir, 'own.stat'), `${stat}\n`);
  const commits = await git(context, W, ['log', '--reverse', '--format=%h %s', `${target}..HEAD`], {
    large: true,
  });
  await writeFile(join(paths.dir, 'commits.txt'), `${commits}\n`);
  return {
    head,
    ownCommits: commits ? commits.split('\n').length : 0,
    stat: stat.split('\n').at(-1)?.trim() ?? '',
  };
}

/** The input of {@link sync}: everything it needs from the GitHub reads, as plain data. */
export interface SyncInput {
  readonly pr: number;
  readonly repo: string;
  readonly base: string;
  readonly paths: Paths;
  readonly headRefName: string;
  readonly baseRefName: string;
  /** The parent pull request (the one whose head is this PR's base), or null without one. */
  readonly parent: { readonly number: number | null; readonly state: string | null } | null;
  readonly open: readonly OpenBranch[];
  /** Whether the PR targets the default branch now but was retargeted from another one before. */
  readonly retargeted: boolean;
}

/**
 * Check out the PR in the dedicated worktree and rebase its own commits onto the default branch.
 * It first resets anything a crashed attempt left (an unfinished rebase or merge, a dirty tree),
 * records fork points of stacked PRs without overwriting any, and refuses a PR whose parent is
 * still open or that was stacked with no trustworthy fork point. The result's status is
 * `up-to-date`, `rebased`, `conflict` (the rebase stopped; it is still in progress), `error` or
 * `blocked`, with the native script's fields.
 */
export function sync(ctx: WorkflowContext, id: string, input: SyncInput): Promise<SyncResult> {
  return ctx.step(id, {
    identity: 'version',
    version: 'merge-down.sync/2',
    input: { ...input, paths: { ...input.paths }, open: input.open.map((o) => ({ ...o })) },
    schema: Sync,
    async run(context) {
      const { paths, base } = input;
      const W = paths.workdir;
      const created = await ensureWorktree(context, paths, base);
      await mkdir(paths.dir, { recursive: true });
      await fetchRefs(context, W, ['--quiet', '--prune', 'origin']);
      await run(context, ['git', 'rebase', '--abort'], { cwd: W });
      await run(context, ['git', 'merge', '--abort'], { cwd: W });
      await git(context, W, ['reset', '--quiet', '--hard']);
      await git(context, W, ['clean', '--quiet', '-fd']);
      const forkPointsRecorded = await recordForkPoints(context, W, base, input.open);
      const branch = localBranch(input.pr);
      const empty: SyncResult = {
        status: 'blocked',
        reason: null,
        worktreeCreated: created,
        localBranch: branch,
        headRef: input.headRefName,
        origHead: null,
        target: null,
        forkPoint: null,
        forkSource: null,
        conflictedFiles: [],
        forkPointsRecorded,
        upstreamDelta: null,
        originalCommits: null,
        newHead: null,
        ownCommits: null,
        stat: null,
        log: null,
      };
      if (input.baseRefName !== base && input.parent?.state !== 'MERGED') {
        const who =
          input.parent?.number == null
            ? 'has no PR'
            : `#${String(input.parent.number)} is ${String(input.parent.state)}`;
        return {
          ...empty,
          reason: `base branch ${input.baseRefName} is not ${base} and ${who}; land the parent first`,
        };
      }
      await git(context, W, ['checkout', '--quiet', '-B', branch, `origin/${input.headRefName}`]);
      const origHead = await git(context, W, ['rev-parse', 'HEAD']);
      const target = `origin/${base}`;
      const result: SyncResult = {
        ...empty,
        status: 'up-to-date',
        origHead,
        target: await git(context, W, ['rev-parse', target]),
      };
      if (!(await gitOk(context, W, ['merge-base', '--is-ancestor', target, 'HEAD']))) {
        const ref = forkPointRef(input.pr);
        const recorded = (await gitOk(context, W, ['rev-parse', '--verify', '--quiet', ref]))
          ? await git(context, W, ['rev-parse', ref])
          : null;
        let forkPoint: string;
        let forkSource: 'recorded' | 'base-branch' | 'merge-base';
        if (
          recorded &&
          (await gitOk(context, W, ['merge-base', '--is-ancestor', recorded, 'HEAD']))
        ) {
          [forkPoint, forkSource] = [recorded, 'recorded'];
        } else if (
          input.baseRefName !== base &&
          (await remoteBranchExists(context, W, input.baseRefName))
        ) {
          forkPoint = await git(context, W, ['merge-base', 'HEAD', `origin/${input.baseRefName}`]);
          forkSource = 'base-branch';
        } else {
          // A stacked PR whose parent branch is gone has no trustworthy fork point: the merge-base
          // with the default branch predates the parent's commits, so the rebase would replay them.
          if (input.baseRefName !== base || input.retargeted) {
            return {
              ...result,
              status: 'blocked',
              reason: `PR was stacked on another branch, and no fork point was recorded before that branch was rewritten or deleted. Record ${ref} (the parent's head as this PR saw it) and re-run, or rebase it by hand.`,
            };
          }
          forkPoint = await git(context, W, ['merge-base', 'HEAD', target]);
          forkSource = 'merge-base';
        }
        // What changed underneath this PR since it was written: the input to a semantic rebase.
        const patch = join(paths.dir, 'upstream-delta.patch');
        await git(context, W, ['diff', `--output=${patch}`, forkPoint, target]);
        const deltaStat = await git(context, W, ['diff', '--stat=120', forkPoint, target], {
          large: true,
        });
        await writeFile(join(paths.dir, 'upstream-delta.stat'), `${deltaStat}\n`);
        const originalCommits = Number(
          await git(context, W, ['rev-list', '--count', `${forkPoint}..HEAD`]),
        );
        Object.assign(result, {
          forkPoint,
          forkSource,
          upstreamDelta: deltaStat.split('\n').at(-1)?.trim() ?? '',
          originalCommits,
        });
        const rebase = await run(context, ['git', 'rebase', '--onto', target, forkPoint], {
          cwd: W,
          env: { GIT_EDITOR: 'true' },
          maxOutputBytes: LARGE,
        });
        const log = join(paths.dir, 'rebase.log');
        await writeFile(log, stripAnsi(rebase.stdout + rebase.stderr));
        if (rebase.code === 0) result.status = 'rebased';
        else {
          const conflicted = await git(context, W, ['diff', '--name-only', '--diff-filter=U']);
          Object.assign(result, {
            conflictedFiles: conflicted.split('\n').filter(Boolean),
            status: (await rebaseInProgress(context, W)) ? 'conflict' : 'error',
            log,
          });
        }
      }
      if (result.status === 'rebased' || result.status === 'up-to-date') {
        const snap = await snapshotFiles(context, paths, base);
        Object.assign(result, { newHead: snap.head, ownCommits: snap.ownCommits, stat: snap.stat });
      }
      return result;
    },
  });
}

/**
 * Snapshot the branch after a conflict resolution: refuse while a rebase is in progress, then
 * write the diff files and report the head and how many of the PR's commits survived.
 */
export function snapshot(
  ctx: WorkflowContext,
  id: string,
  input: { readonly paths: Paths; readonly base: string },
): Promise<Settled<Snapshot>> {
  return ctx.step(id, {
    identity: 'version',
    version: 'merge-down.snapshot/1',
    input: { paths: { ...input.paths }, base: input.base },
    schema: Snapshot,
    onError: 'return',
    run: (context) => snapshotFiles(context, input.paths, input.base),
  });
}

/** What {@link verifyFixes} reports. */
export const Verified = z.object({ head: z.string(), missingCommits: z.array(z.string()) });
export type Verified = z.output<typeof Verified>;

/** Check a fixer's report mechanically: every commit it names exists and is in HEAD. */
export function verifyFixes(
  ctx: WorkflowContext,
  id: string,
  input: { readonly workdir: string; readonly commits: readonly string[] },
): Promise<Settled<Verified>> {
  return ctx.step(id, {
    identity: 'version',
    version: 'merge-down.verify-fixes/1',
    input: { workdir: input.workdir, commits: [...input.commits] },
    schema: Verified,
    onError: 'return',
    async run(context) {
      const W = input.workdir;
      const head = await git(context, W, ['rev-parse', 'HEAD']);
      const missingCommits: string[] = [];
      for (const commit of input.commits) {
        const known =
          /^[0-9a-f]{4,40}$/i.test(commit) &&
          (await gitOk(context, W, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`])) &&
          (await gitOk(context, W, ['merge-base', '--is-ancestor', commit, head]));
        if (!known) missingCommits.push(commit);
      }
      return { head, missingCommits };
    },
  });
}

/**
 * The branch the worktree works on: HEAD's branch, or while a rebase is in progress (which detaches
 * HEAD) the branch it rebases; null on a detached HEAD outside a rebase.
 */
export async function workingBranch(context: StepContext, W: string): Promise<string | null> {
  const ref = await checkedOut(context, W);
  if (ref !== null) return ref;
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const args = ['rev-parse', '--path-format=absolute', '--git-path', `${name}/head-name`];
    const path = await git(context, W, args);
    if (existsSync(path)) return (await readFile(path, 'utf8')).trim();
  }
  return null;
}

/** How an owner probe ends: always thrown, so the probe never completes and is never replayed. */
class OwnerProbe extends Error {
  constructor(readonly refused: string | null) {
    super(
      refused ??
        "the worktree is this run's (an owner probe never completes, so each resume checks again)",
    );
    this.name = 'OwnerProbe';
  }
}

/** The owner probe of {@link ownedAgent}: the refusal, or null when the agent may run. */
async function probeOwner(
  ctx: WorkflowContext,
  id: string,
  input: { readonly workdir: string; readonly pr: number; readonly marker: string },
): Promise<string | null> {
  try {
    await ctx.step(id, {
      identity: 'version',
      version: 'merge-down.owner/2',
      input: { workdir: input.workdir, pr: input.pr, marker: input.marker },
      schema: z.null(),
      async run(context) {
        if (existsSync(input.marker)) throw new OwnerProbe(null);
        const branch = await workingBranch(context, input.workdir);
        throw new OwnerProbe(foreignWorktree(branch, input.pr));
      },
    });
  } catch (error) {
    let cause: unknown = error;
    while (cause instanceof Error && !(cause instanceof OwnerProbe)) cause = cause.cause;
    if (cause instanceof OwnerProbe) return cause.refused;
    throw error;
  }
  throw new Error(`${id} completed; an owner probe always throws`);
}

/**
 * Run `attempt`, an agent call that edits the worktree, only while the worktree is this run's:
 * another PR's run on the same root checks out its own branch, and a resumed run must not let an
 * agent work there. A completed check would replay on resume while the agent call it guarded, still
 * unfinished, runs again; so the check is a probe step that always throws, which the runtime never
 * checkpoints as completed, and every execution of the body that reaches `attempt` reads the
 * branch again. Once `attempt` has returned, a marker under `dir` (keyed by run and `id`, the
 * agent's step ID) tells later probes to pass without reading the branch, because the agent's
 * outcome then replays and touches nothing: a run resumed after its own cleanup detached the
 * worktree still replays its finished fix rounds. Returns the agent's result, or the refusal
 * without calling it.
 */
export async function ownedAgent<T>(
  ctx: WorkflowContext,
  id: string,
  input: { readonly workdir: string; readonly pr: number; readonly dir: string },
  attempt: () => Promise<T>,
): Promise<{ readonly value: T } | { readonly refused: string }> {
  const marker = join(input.dir, 'agents', ctx.runId, `${id}.ran`);
  const refused = await probeOwner(ctx, `${id}-owner`, { ...input, marker });
  if (refused !== null) return { refused };
  const value = await attempt();
  await ctx.step(`${id}-ran`, {
    identity: 'version',
    version: 'merge-down.agent-ran/1',
    input: { marker },
    schema: z.null(),
    async run() {
      await mkdir(dirname(marker), { recursive: true });
      await writeFile(marker, '');
      return null;
    },
  });
  return { value };
}

/** The waits before each repeated push, in milliseconds. */
const PUSH_DELAYS_MS = [1_000, 10_000, 30_000];

/**
 * Push `sha` to `ref` on origin with a lease on `lease`, the head read there just before ('' for no
 * branch). When GitHub or the connection fails, the remote head is read again after each of
 * `delaysMs`: at `sha` the push has landed after all, at `lease` the same push is repeated, and
 * anywhere else someone else pushed, which throws. A refused push (a stale lease, a rule of the
 * repository) throws at once, and so does the last failed attempt.
 */
export async function pushWithLease(
  context: StepContext,
  W: string,
  input: { readonly ref: string; readonly sha: string; readonly lease: string },
  delaysMs: readonly number[] = PUSH_DELAYS_MS,
): Promise<void> {
  const { ref, sha, lease } = input;
  const args = ['push', '--quiet', `--force-with-lease=${ref}:${lease}`, 'origin', `${sha}:${ref}`];
  // Git translates its messages, and the retry reads them.
  const push = () => run(context, ['git', ...args], { cwd: W, env: { LC_ALL: 'C' } });
  let result = await push();
  for (const wait of delaysMs) {
    if (result.code === 0 || !transientPush(result.stderr)) break;
    await delay(wait, undefined, { signal: context.signal });
    const listed = await run(context, ['git', 'ls-remote', 'origin', ref], { cwd: W });
    // While the remote head cannot be read, nothing is pushed over it.
    if (listed.code !== 0) continue;
    const remote = listed.stdout.trim().split(/\s+/)[0] ?? '';
    if (remote === sha) return;
    if (remote !== lease) throw new Error(remoteMoved(remote, lease));
    result = await push();
  }
  if (result.code !== 0) throw gitFailure(args, result);
}

/** What {@link publish} reports. */
export const Published = z.object({
  head: z.string(),
  previousHead: z.string().nullable(),
  pushed: z.boolean(),
});
export type Published = z.output<typeof Published>;

/**
 * Push `sha`, the head that passed the local checks, to the PR branch with a lease on the head this
 * run last saw. It refuses when the worktree is no longer on this run's branch, when `sha` does not
 * descend from `synced` (the head this run synced and reviewed), or when the worktree's HEAD has
 * moved off `sha`: one root serves one run at a time, and a run resumed after another PR's run
 * took the worktree over must not push what it finds there. It reads the remote head first and
 * accepts either the expected head or `sha`, so a retry after a crash that already pushed finds
 * the remote at `sha` and skips the push instead of failing its lease. Any other remote head means
 * someone else pushed, and the step fails. {@link pushWithLease} repeats a push
 * that failed on GitHub's side.
 */
export function publish(
  ctx: WorkflowContext,
  id: string,
  input: {
    readonly workdir: string;
    readonly pr: number;
    readonly branch: string;
    readonly expected: string;
    readonly synced: string;
    readonly sha: string;
  },
): Promise<Settled<Published>> {
  return ctx.step(id, {
    identity: 'version',
    version: 'merge-down.publish/3',
    input: { ...input },
    schema: Published,
    onError: 'return',
    async run(context) {
      const W = input.workdir;
      const { sha, expected, synced, pr } = input;
      const ref = `refs/heads/${input.branch}`;
      const owned = await checkedOut(context, W);
      const descends =
        synced === sha || (await gitOk(context, W, ['merge-base', '--is-ancestor', synced, sha]));
      const head = await git(context, W, ['rev-parse', 'HEAD']);
      const listed = await git(context, W, ['ls-remote', 'origin', ref]);
      const remote = listed.split(/\s+/)[0] ?? '';
      const plan = publishPlan({ sha, head, remote, expected, pr, ref: owned, synced, descends });
      if ('refused' in plan) throw new Error(plan.refused);
      if (plan.action === 'skip') {
        // Pushed already, by this step before a crash or because nothing changed.
        return { head: sha, previousHead: expected === sha ? null : expected, pushed: false };
      }
      await pushWithLease(context, W, { ref, sha, lease: remote });
      return { head: sha, previousHead: remote, pushed: true };
    },
  });
}

/** The head of `branch` on origin as Git serves it, not as GitHub reports it; null for no branch. */
export function remoteHead(
  ctx: WorkflowContext,
  id: string,
  input: { readonly workdir: string; readonly branch: string },
): Promise<Settled<string | null>> {
  return ctx.step(id, {
    identity: 'version',
    version: 'merge-down.remote-head/1',
    input: { ...input },
    schema: z.string().nullable(),
    onError: 'return',
    async run(context) {
      const ref = `refs/heads/${input.branch}`;
      const listed = await git(context, input.workdir, ['ls-remote', 'origin', ref]);
      return listed === '' ? null : (listed.split(/\s+/)[0] ?? null);
    },
  });
}

/** After the merge: detach the worktree and delete the local branch, ignoring what is gone. */
export function cleanupBranch(
  ctx: WorkflowContext,
  id: string,
  input: { readonly workdir: string; readonly branch: string },
): Promise<null> {
  return ctx.step(id, {
    identity: 'version',
    version: 'merge-down.cleanup/1',
    input: { ...input },
    schema: z.null(),
    async run(context) {
      if (!existsSync(join(input.workdir, '.git'))) return null;
      await run(context, ['git', 'checkout', '--quiet', '--detach'], { cwd: input.workdir });
      await run(context, ['git', 'branch', '--quiet', '-D', input.branch], { cwd: input.workdir });
      return null;
    },
  });
}
