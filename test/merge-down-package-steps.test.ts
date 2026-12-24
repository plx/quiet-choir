// The durable steps of the merge-down package (packages/merge-down.quiet-choir/lib, #589) run for
// real against a scratch Git repository.
import { execFileSync } from 'node:child_process';
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defineWorkflow,
  NodeProcessRunner,
  runWorkflow,
  z,
  type ProcessRunner,
  type StepContext,
  type WorkflowContext,
} from '../src/index.js';
import { github, type GithubClient } from '../src/integrations/github.js';
import { shimGit } from './git-shim.js';

// The package imports `quiet-choir`, which resolves to dist/, and npm run check typechecks and
// tests before it builds. So the import maps to src/ here, and the modules load by a computed
// specifier the root typecheck does not follow; the package's own typecheck covers them.
vi.mock('quiet-choir', () => import('../src/index.js'));
vi.mock('quiet-choir/github', () => import('../src/integrations/github.js'));
vi.mock('quiet-choir/std', () => import('../src/std/index.js'));
const lib = async <T>(name: string): Promise<T> => {
  const url = new URL(`../packages/merge-down.quiet-choir/lib/${name}.ts`, import.meta.url);
  return (await import(url.href)) as T;
};
const { runCheck } = await lib<{
  runCheck: (
    ctx: WorkflowContext,
    id: string,
    input: { workdir: string; pr: number; dir: string; label: string; command: string },
  ) => Promise<unknown>;
}>('checks');
interface PublishInput {
  workdir: string;
  pr: number;
  branch: string;
  expected: string;
  synced: string;
  sha: string;
}
const { fetchRefs, ownedAgent, publish, pushWithLease, remoteHead, sync } = await lib<{
  remoteHead: (
    ctx: WorkflowContext,
    id: string,
    input: { workdir: string; branch: string },
  ) => Promise<unknown>;
  publish: (ctx: WorkflowContext, id: string, input: PublishInput) => Promise<unknown>;
  pushWithLease: (
    context: StepContext,
    W: string,
    input: { ref: string; sha: string; lease: string },
    delaysMs?: readonly number[],
  ) => Promise<void>;
  fetchRefs: (
    context: StepContext,
    cwd: string,
    args: readonly string[],
    delaysMs?: readonly number[],
  ) => Promise<void>;
  sync: (
    ctx: WorkflowContext,
    id: string,
    input: {
      pr: number;
      repo: string;
      base: string;
      paths: { root: string; workdir: string; stateDir: string; dir: string };
      headRefName: string;
      baseRefName: string;
      parent: null;
      open: readonly [];
      retargeted: boolean;
    },
  ) => Promise<unknown>;
  ownedAgent: <T>(
    ctx: WorkflowContext,
    id: string,
    input: { workdir: string; pr: number; dir: string },
    attempt: () => Promise<T>,
  ) => Promise<{ value: T } | { refused: string }>;
}>('git');
const { wasStacked } = await lib<{
  wasStacked: (ctx: WorkflowContext, gh: GithubClient, number: number) => Promise<boolean>;
}>('prepare');
const { landMerge } = await lib<{
  landMerge: (
    gh: GithubClient,
    id: string,
    input: {
      pr: number;
      head: string;
      base: string;
      requiredChecks: readonly string[];
      method: 'squash' | 'merge' | 'rebase';
      ignoreCi: boolean;
    },
  ) => Promise<unknown>;
}>('land');
const client = (ctx: WorkflowContext): GithubClient => github(ctx, { repo: 'acme/widgets' });
/** The REST read of pull request 42 at `head`, onto the stack base `main`. */
const pullRead = (head: string, base: string, merged: boolean): string =>
  JSON.stringify({
    number: 42,
    html_url: 'https://github.com/acme/widgets/pull/42',
    node_id: 'PR_42',
    title: 'Add the widget',
    body: null,
    state: merged ? 'closed' : 'open',
    merged,
    merge_commit_sha: merged ? 'mmm' : null,
    head: { ref: 'feature', sha: head },
    base: { ref: base },
    stack: { base: { ref: 'main' } },
  });
const { localCodexReview, REVIEW_SCRIPT } = await lib<{
  REVIEW_SCRIPT: string;
  localCodexReview: (
    ctx: WorkflowContext,
    input: {
      label: string;
      paths: { root: string; workdir: string; stateDir: string; dir: string };
      base: string;
      sha: string;
      model: string;
      effort: string | null;
    },
  ) => Promise<unknown>;
}>('codex');

let real: string;
beforeEach(async () => {
  real = await realpath(await mkdtemp(join(tmpdir(), 'choir-merge-down-steps-')));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(real, { recursive: true, force: true });
});

const definition = (run: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({
    name: 'merge-down-steps',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run,
  });
const setup = (resume = false) => ({
  cwd: real,
  stateDir: join(real, 'runs'),
  runId: 'test',
  input: null,
  processRunner: new NodeProcessRunner(),
  ...(resume ? { resume: true } : {}),
});

/** A repository with one commit on `branch` at `dir`; returns its HEAD. */
async function repository(dir: string, branch = 'main'): Promise<string> {
  await mkdir(dir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', branch);
  await writeFile(join(dir, 'README.md'), 'hello\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  return git('rev-parse', 'HEAD');
}

describe('runCheck', () => {
  // The local branch of PR 1, which its run checks out in the worktree.
  const own = 'merge-down/package/pr-1';

  it('logs every part of a compound command, including one with a trailing comment', async () => {
    const workdir = join(real, 'worktree');
    const dir = join(real, 'state');
    await repository(workdir, own);
    const run = await runWorkflow(
      definition((ctx) =>
        runCheck(ctx, 'check', {
          workdir,
          pr: 1,
          dir,
          label: 'check-0',
          command: 'echo first part failed; false && echo second part # trailing comment',
        }),
      ),
      setup(),
    );
    expect(run.output).toMatchObject({ passed: false, exitCode: 1, error: null });
    expect(await readFile(join(dir, 'check-0.log'), 'utf8')).toBe('first part failed\n');
    expect(await readFile(join(dir, 'check-0.excerpt.txt'), 'utf8')).toBe('first part failed\n');
  });

  it('fails a suite that leaves the worktree dirty, listing the changes before the log tail', async () => {
    const workdir = join(real, 'worktree');
    const dir = join(real, 'state');
    const head = await repository(workdir, own);
    const run = await runWorkflow(
      definition((ctx) =>
        runCheck(ctx, 'check', {
          workdir,
          pr: 1,
          dir,
          label: 'check-0',
          command: 'echo suite output; echo edited >> README.md',
        }),
      ),
      setup(),
    );
    expect(run.output).toMatchObject({
      passed: false,
      head,
      failedStep: 'dirty worktree',
      exitCode: 0,
      error: null,
    });
    expect(await readFile(join(dir, 'check-0.log'), 'utf8')).toBe('suite output\n');
    const excerpt = await readFile(join(dir, 'check-0.excerpt.txt'), 'utf8');
    expect(excerpt).toContain(' M README.md');
    expect(excerpt.indexOf(' M README.md')).toBeLessThan(excerpt.indexOf('suite output'));
  });

  it('refuses, without running the suite, a worktree another PR’s run checked out', async () => {
    const workdir = join(real, 'worktree');
    const dir = join(real, 'state');
    const head = await repository(workdir, 'merge-down/package/pr-2');
    const ran = join(real, 'ran');
    const run = await runWorkflow(
      definition((ctx) =>
        runCheck(ctx, 'check', {
          workdir,
          pr: 1,
          dir,
          label: 'check-0',
          command: `echo ran > '${ran}'`,
        }),
      ),
      setup(),
    );
    expect(run.output).toMatchObject({
      passed: false,
      head,
      failedStep: 'foreign worktree',
      error:
        'worktree belongs to another run (on merge-down/package/pr-2); re-run this PR from the start',
    });
    await expect(readFile(ran, 'utf8')).rejects.toThrow();
  });

  it('keeps its step identity, apart from the ticket package’s check (#685)', async () => {
    // Nothing can be made below /dev/null, so the step settles as a failed check at once.
    const input = { workdir: '/dev/null/worktree', dir: '/dev/null/state', label: 'check-0' };
    const run = await runWorkflow(
      definition((ctx) => runCheck(ctx, 'check', { ...input, pr: 1, command: 'npm run check' })),
      { ...setup(), cwd: '/' },
    );
    expect(run.output).toMatchObject({ passed: false, head: null, failedStep: null });
    // Another value would make a resume refuse every completed check. The version gives a new one.
    expect(run.steps['check']?.fingerprint).toBe(
      '8d88b5256ff4055d83e651a08c9874a59407b619bd5a27fd0ece330b1ac1fe04',
    );
  });
});

describe('ownedAgent', () => {
  const own = 'merge-down/package/pr-1';
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();

  /** A workflow whose agent (a step that logs each live attempt to `calls`) edits `workdir`. */
  const agentRun = (workdir: string, calls: string, crash: { agent: boolean; after: boolean }) =>
    definition(async (ctx) => {
      const owned = await ownedAgent(
        ctx,
        'fix/1/implement',
        { workdir, pr: 1, dir: join(real, 'state') },
        () =>
          ctx.step('fix/1/implement', {
            input: null,
            schema: z.string(),
            run: async () => {
              await appendFile(calls, 'run\n');
              if (crash.agent) throw new Error('interrupted during the agent');
              return 'fixed';
            },
          }),
      );
      if (crash.after) throw new Error('interrupted after the agent');
      return owned;
    });

  it('does not resume an unfinished agent in a worktree another PR’s run checked out', async () => {
    const workdir = join(real, 'worktree');
    const calls = join(real, 'calls');
    await repository(workdir, own);
    const crash = { agent: true, after: false };
    const workflow = agentRun(workdir, calls, crash);
    // The ownership check passed and the agent started, then the run was interrupted.
    await expect(runWorkflow(workflow, setup())).rejects.toThrow('interrupted during the agent');
    expect(await readFile(calls, 'utf8')).toBe('run\n');
    git(workdir, 'checkout', '-q', '-b', 'merge-down/package/pr-2');
    crash.agent = false;
    const resumed = await runWorkflow(workflow, setup(true));
    expect(resumed.output).toEqual({
      refused:
        'worktree belongs to another run (on merge-down/package/pr-2); re-run this PR from the start',
    });
    expect(await readFile(calls, 'utf8')).toBe('run\n');
  });

  it('replays a finished agent after the worktree changed hands', async () => {
    const workdir = join(real, 'worktree');
    const calls = join(real, 'calls');
    await repository(workdir, own);
    const crash = { agent: false, after: true };
    const workflow = agentRun(workdir, calls, crash);
    await expect(runWorkflow(workflow, setup())).rejects.toThrow('interrupted after the agent');
    // As the run's own cleanup leaves it after the merge.
    git(workdir, 'checkout', '-q', '--detach');
    crash.after = false;
    const resumed = await runWorkflow(workflow, setup(true));
    expect(resumed.output).toEqual({ value: 'fixed' });
    expect(await readFile(calls, 'utf8')).toBe('run\n');
  });

  it('owns a worktree whose rebase of this run’s branch stopped on a conflict', async () => {
    const workdir = join(real, 'worktree');
    await repository(workdir, own);
    git(workdir, 'branch', 'base');
    await writeFile(join(workdir, 'README.md'), 'ours\n');
    git(workdir, 'commit', '-q', '-am', 'ours');
    git(workdir, 'checkout', '-q', 'base');
    await writeFile(join(workdir, 'README.md'), 'theirs\n');
    git(workdir, 'commit', '-q', '-am', 'theirs');
    git(workdir, 'checkout', '-q', own);
    expect(() => git(workdir, 'rebase', 'base')).toThrow();
    const run = await runWorkflow(
      definition(async (ctx) => {
        const attempt = (pr: number) =>
          ownedAgent(ctx, `resolve-${String(pr)}`, { workdir, pr, dir: join(real, 'state') }, () =>
            Promise.resolve('resolved'),
          );
        return [await attempt(1), await attempt(2)];
      }),
      setup(),
    );
    expect(run.output).toEqual([
      { value: 'resolved' },
      {
        refused: `worktree belongs to another run (on ${own}); re-run this PR from the start`,
      },
    ]);
  });
});

describe('sync of a PR into the default branch', () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();

  /** Sync PR 1, whose branch `feature` is one commit behind main and has no recorded fork point. */
  async function synced(retargeted: boolean): Promise<unknown> {
    const origin = join(real, 'origin');
    const main = join(real, 'main');
    await repository(origin);
    git(origin, 'checkout', '-q', '-b', 'feature');
    await writeFile(join(origin, 'feature.txt'), 'feature\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', 'feature');
    git(origin, 'checkout', '-q', 'main');
    await writeFile(join(origin, 'later.txt'), 'later\n');
    git(origin, 'add', '.');
    git(origin, 'commit', '-q', '-m', 'later');
    git(real, 'clone', '-q', origin, main);
    git(main, 'config', 'user.name', 't');
    git(main, 'config', 'user.email', 't@example.com');
    const root = join(real, 'root');
    const stateDir = join(root, 'state');
    const run = await runWorkflow(
      definition((ctx) =>
        sync(ctx, 'sync', {
          pr: 1,
          repo: 'acme/widgets',
          base: 'main',
          paths: {
            root,
            workdir: join(root, 'worktree'),
            stateDir,
            dir: join(stateDir, 'pr-1'),
          },
          headRefName: 'feature',
          baseRefName: 'main',
          parent: null,
          open: [],
          retargeted,
        }),
      ),
      { ...setup(), cwd: main },
    );
    return run.output;
  }

  it('refuses one that was stacked before, without a recorded fork point', async () => {
    expect(await synced(true)).toMatchObject({
      status: 'blocked',
      reason: expect.stringContaining('PR was stacked on another branch') as unknown,
    });
  });

  it('rebases one that never was, from the merge base', async () => {
    expect(await synced(false)).toMatchObject({
      status: 'rebased',
      forkSource: 'merge-base',
      ownCommits: 1,
    });
  });

  // A fetch in the checkout that shares the worktree's refs, caught at the wrong moment (#750).
  const locked = {
    stderr:
      "error: cannot lock ref 'refs/remotes/origin/main': is at 1111111 but expected 2222222\n",
  };

  it('repeats a fetch that lost a race for a ref lock (#750)', async () => {
    // The first fetch creates the worktree; the third updates every ref.
    const fetches = await shimGit(real, 'fetch', { 1: locked, 3: locked });
    expect(await synced(false)).toMatchObject({ status: 'rebased', ownCommits: 1 });
    expect(await fetches()).toBe(4);
    // measured: 3.4 s alone, 3.7 s beside two other suites, on a loaded machine (1 s is the waits)
  }, 15_000);

  it('does not repeat a fetch that failed for another reason', async () => {
    const fetches = await shimGit(real, 'fetch', {
      1: { stderr: 'fatal: Could not read from remote repository.\n' },
    });
    await expect(synced(false)).rejects.toThrow('Could not read from remote repository');
    expect(await fetches()).toBe(1);
  });

  it('gives up on a ref lock that stays, with git’s own message', async () => {
    const stale = {
      stderr:
        "error: cannot lock ref 'refs/remotes/origin/main': Unable to create '/r/.git/refs/remotes/origin/main.lock': File exists.\n",
    };
    const fetches = await shimGit(real, 'fetch', { 1: stale, 2: stale, 3: stale });
    const run = runWorkflow(
      definition((ctx) =>
        ctx.step('fetch', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            await fetchRefs(context, real, ['--quiet', 'origin'], [0, 0]);
            return null;
          },
        }),
      ),
      setup(),
    );
    await expect(run).rejects.toThrow(
      /git fetch --quiet origin exited 1: .*main\.lock': File exists/u,
    );
    expect(await fetches()).toBe(3);
  });

  it.each([
    ['base_ref_changed', true],
    ['automatic_base_change_succeeded', true],
    ['base_ref_force_pushed', false],
  ])('reads a %s event of the timeline as stacked: %s', async (event, stacked) => {
    const processRunner: ProcessRunner = {
      run: (request) => {
        expect(request.command).toEqual([
          'gh',
          'api',
          '--hostname',
          'ghe.example',
          '--paginate',
          'repos/acme/widgets/issues/42/timeline?per_page=100',
        ]);
        return Promise.resolve({
          code: 0,
          signal: null,
          stdout: JSON.stringify([{ event: 'committed' }, { event, id: 1 }]),
          stderr: '',
          truncated: false,
          durationMs: 1,
        });
      },
    };
    const run = await runWorkflow(
      definition((ctx) => wasStacked(ctx, github(ctx, { repo: 'ghe.example/acme/widgets' }), 42)),
      { ...setup(), processRunner },
    );
    expect(run.output).toBe(stacked);
  });
});

describe('publish', () => {
  const ref = 'refs/heads/feature';
  const git = (dir: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  // What GitHub answered in run execute-epic-ticket-576-loop-18 (#733).
  const failed =
    'remote: fatal error in commit_refs_rules\n ! [remote rejected] feature (fatal error in commit_refs_rules)\n';

  /** PR 1's worktree with one unpublished commit on top of origin's `feature`. */
  async function unpublished(): Promise<PublishInput> {
    const origin = join(real, 'origin.git');
    const workdir = join(real, 'worktree');
    const published = await repository(workdir, 'merge-down/package/pr-1');
    git(real, 'init', '-q', '--bare', origin);
    git(workdir, 'remote', 'add', 'origin', origin);
    git(workdir, 'push', '-q', 'origin', `HEAD:${ref}`);
    await writeFile(join(workdir, 'fix.txt'), 'fix\n');
    git(workdir, 'add', '.');
    git(workdir, 'commit', '-q', '-m', 'fix');
    return {
      workdir,
      pr: 1,
      branch: 'feature',
      expected: published,
      synced: published,
      sha: git(workdir, 'rev-parse', 'HEAD'),
    };
  }
  /** Where origin's `feature` is now. */
  const tip = (): string => git(join(real, 'origin.git'), 'rev-parse', ref);
  const publishing = async (input: PublishInput) => {
    const run = await runWorkflow(
      definition((ctx) => publish(ctx, 'push', input)),
      setup(),
    );
    return run.output;
  };
  /** Push without real waits, in a step of its own. */
  const pushing = (input: PublishInput) =>
    runWorkflow(
      definition((ctx) =>
        ctx.step('push', {
          input: null,
          schema: z.null(),
          run: async (context) => {
            const push = { ref, sha: input.sha, lease: input.expected };
            await pushWithLease(context, input.workdir, push, [0, 0]);
            return null;
          },
        }),
      ),
      setup(),
    );

  it('repeats a push that failed on GitHub’s side, while the remote is still at the lease (#733)', async () => {
    const pr = await unpublished();
    const pushes = await shimGit(real, 'push', { 1: { stderr: failed } });
    expect(await publishing(pr)).toEqual({
      ok: true,
      value: { head: pr.sha, previousHead: pr.expected, pushed: true },
    });
    expect(await pushes()).toBe(2);
    expect(tip()).toBe(pr.sha);
    // measured: 2.0 s alone, 4.3 s beside two other suites on a loaded machine (1 s is the wait)
  }, 15_000);

  it.each([
    ' ! [rejected] feature (stale info)',
    ' ! [remote rejected] feature (protected branch hook declined)',
  ])('does not repeat a refused push:%s', async (stderr) => {
    const pr = await unpublished();
    const pushes = await shimGit(real, 'push', { 1: { stderr } });
    expect(await publishing(pr)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining(stderr.trim()) as unknown },
    });
    expect(await pushes()).toBe(1);
    expect(tip()).toBe(pr.expected);
  });

  it('does not push over a head someone else pushed between two attempts', async () => {
    const pr = await unpublished();
    const other = git(pr.workdir, 'commit-tree', '-p', pr.expected, '-m', 'other', 'HEAD^{tree}');
    const pushes = await shimGit(real, 'push', {
      1: {
        stderr: failed,
        before: `git -C '${pr.workdir}' push -q origin ${other}:${ref}`,
      },
    });
    await expect(pushing(pr)).rejects.toThrow(
      `remote head moved to ${other} (expected ${pr.expected}); someone else pushed`,
    );
    expect(await pushes()).toBe(1);
    expect(tip()).toBe(other);
  });

  it('takes a push that landed although it reported a failure', async () => {
    const pr = await unpublished();
    const pushes = await shimGit(real, 'push', {
      1: {
        stderr: failed,
        before: `git -C '${pr.workdir}' push -q origin ${pr.sha}:${ref}`,
      },
    });
    await expect(pushing(pr)).resolves.toMatchObject({ status: 'completed' });
    expect(await pushes()).toBe(1);
  });

  it('gives up after the last attempt, with GitHub’s message', async () => {
    const pr = await unpublished();
    const failure = { stderr: failed };
    const pushes = await shimGit(real, 'push', { 1: failure, 2: failure, 3: failure });
    await expect(pushing(pr)).rejects.toThrow('fatal error in commit_refs_rules');
    expect(await pushes()).toBe(3);
    expect(tip()).toBe(pr.expected);
  });
});

describe('remoteHead', () => {
  it('reads the branch from origin, null when it is gone, and settles a failed read', async () => {
    const origin = join(real, 'origin');
    const clone = join(real, 'clone');
    const head = await repository(origin, 'feature');
    execFileSync('git', ['clone', '-q', origin, clone]);
    const run = await runWorkflow(
      definition(async (ctx) => {
        const read = (id: string, workdir: string, branch: string) =>
          remoteHead(ctx, id, { workdir, branch });
        return [
          await read('branch', clone, 'feature'),
          await read('gone', clone, 'other'),
          await read('no-origin', origin, 'feature'),
        ];
      }),
      setup(),
    );
    expect(run.output).toMatchObject([
      { ok: true, value: head },
      { ok: true, value: null },
      { ok: false, error: { message: expect.stringContaining('git ls-remote') as unknown } },
    ]);
  });
});

describe('landMerge on a GitHub stack (#747)', () => {
  const head = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567';
  const input = {
    pr: 42,
    head,
    base: 'main',
    requiredChecks: [] as readonly string[],
    method: 'merge' as const,
    ignoreCi: true,
  };

  /**
   * A fake `gh` for a stacked PR into `base`: the synchronous PUT answers GitHub's 403, and the
   * asynchronous request is pending until its first poll, which answers `status` (the PR is merged
   * only when that is `merged`). The first `failures` requests answer 502 instead. Every call is
   * logged to `<real>/calls`.
   */
  async function fakeStackGh(
    asyncAnswer = '{"status":"pending","details":{"uuid":"u1"}}',
    { failures = 0, base = 'main', status = 'merged' } = {},
  ): Promise<string> {
    const bin = join(real, 'bin');
    await mkdir(bin);
    const flag = join(real, 'merged');
    const calls = join(real, 'calls');
    const pull = (merged: boolean) => pullRead(head, base, merged);
    const threads = JSON.stringify([
      {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
      },
    ]);
    const polled = JSON.stringify({
      status,
      details: status === 'merged' ? { sha: 'mmm' } : { message: 'A required check is missing.' },
    });
    const refused = JSON.stringify({
      message:
        'Merging stacked PRs via this endpoint is not supported. Use the asynchronous merge endpoint instead.',
      status: '403',
    });
    await writeFile(
      join(bin, 'gh'),
      [
        '#!/bin/sh',
        `echo "$*" >> '${calls}'`,
        `case "$*" in *"-X PUT"*merge-async*)`,
        `  if [ "$(grep -c 'PUT.*merge-async' '${calls}')" -le ${String(failures)} ]; then`,
        `    echo '{"message":"Server Error","status":"502"}'; exit 1`,
        `  fi;;`,
        `esac`,
        `case "$*" in`,
        `  *"merge-async/u1"*) ${status === 'merged' ? `touch '${flag}'; ` : ''}echo '${polled}';;`,
        `  *"-X PUT"*merge-async*) echo '${asyncAnswer}';;`,
        `  *"-X PUT"*) echo '${refused}'; exit 1;;`,
        `  *reviewThreads*) echo '${threads}';;`,
        `  *code-scanning*) echo '[]';;`,
        `  *) if [ -f '${flag}' ]; then echo '${pull(true)}'; else echo '${pull(false)}'; fi;;`,
        'esac',
        '',
      ].join('\n'),
    );
    await chmod(join(bin, 'gh'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`);
    return calls;
  }

  const requests = async (calls: string): Promise<string[]> =>
    (await readFile(calls, 'utf8')).split('\n').filter((line) => line.includes('-X PUT'));

  it('throws on an HTTP error from the asynchronous request instead of settling a refusal', async () => {
    await fakeStackGh(undefined, { failures: 3 });
    await expect(
      runWorkflow(
        definition((ctx) => landMerge(client(ctx), 'land', input)),
        setup(),
      ),
    ).rejects.toThrow('did not accept the asynchronous merge');
  });

  it('retries the asynchronous request after an HTTP error', async () => {
    const calls = await fakeStackGh(undefined, { failures: 1 });
    const landed = await runWorkflow(
      definition((ctx) => landMerge(client(ctx), 'land', input)),
      setup(),
    );
    expect(landed.output).toEqual({ merged: true, mergeCommit: 'mmm' });
    expect((await requests(calls)).filter((line) => line.includes('merge-async'))).toHaveLength(2);
  });

  it('refuses a stacked PR above the lowest open one, without a merge of either kind', async () => {
    const calls = await fakeStackGh(undefined, { base: 'feature-below' });
    const landed = await runWorkflow(
      definition((ctx) => landMerge(client(ctx), 'land', input)),
      setup(),
    );
    expect(landed.output).toEqual({
      merged: false,
      reason: 'the PR no longer targets main',
    });
    expect(await requests(calls)).toEqual([]);
  });

  it.each(['failed', 'enqueued'])(
    'refuses, without a retry, when the asynchronous merge ends %s',
    async (status) => {
      const calls = await fakeStackGh(undefined, { status });
      const landed = await runWorkflow(
        definition((ctx) => landMerge(client(ctx), 'land', input)),
        setup(),
      );
      expect(landed.output).toEqual({
        merged: false,
        reason: `GitHub's asynchronous merge ended ${status}: A required check is missing.`,
      });
      expect((await requests(calls)).filter((line) => line.includes('merge-async'))).toHaveLength(
        1,
      );
    },
  );

  it('polls the pending request a 409 names', async () => {
    const calls = await fakeStackGh('{"status":"409","message":"pending","details":{"uuid":"u1"}}');
    const landed = await runWorkflow(
      definition((ctx) => landMerge(client(ctx), 'land', input)),
      setup(),
    );
    expect(landed.output).toEqual({ merged: true, mergeCommit: 'mmm' });
    expect(await readFile(calls, 'utf8')).toContain('merge-async/u1');
  });

  it('merges a stacked PR asynchronously at the gated head with the merge method', async () => {
    const calls = await fakeStackGh();
    const landed = await runWorkflow(
      definition((ctx) => landMerge(client(ctx), 'land', input)),
      setup(),
    );
    expect(landed.output).toEqual({ merged: true, mergeCommit: 'mmm' });
    const log = await readFile(calls, 'utf8');
    expect(log).toContain('merge_method=merge');
    expect(log).toContain('merge_action=direct_merge');
    expect(log).toContain(`sha=${head}`);
    expect(log).toContain('merge-async/u1');
  });
});

describe('landMerge', () => {
  const head = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567';
  const input = {
    pr: 42,
    head,
    base: 'main',
    requiredChecks: [] as readonly string[],
    method: 'squash' as const,
    ignoreCi: false,
  };

  /** A fake `gh` that answers the landing reads and counts merge PUTs in `<real>/puts`. */
  async function fakeGh(rollup: {
    oid: string;
    checks: readonly string[];
    failed?: readonly string[];
    runs?: readonly unknown[];
  }): Promise<string> {
    const bin = join(real, 'bin');
    await mkdir(bin);
    const pull = (merged: boolean) => pullRead(head, 'main', merged);
    const run = (name: string, conclusion = 'SUCCESS') => ({
      __typename: 'CheckRun',
      name,
      status: 'COMPLETED',
      conclusion,
      detailsUrl: null,
      checkSuite: null,
    });
    const rollupBody = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            number: 42,
            state: 'OPEN',
            headRefOid: head,
            commits: {
              nodes: [
                {
                  commit: {
                    oid: rollup.oid,
                    statusCheckRollup: {
                      state: 'SUCCESS',
                      contexts: {
                        pageInfo: { hasNextPage: false },
                        nodes: [
                          ...rollup.checks.map((name) => run(name)),
                          ...(rollup.failed ?? []).map((name) => run(name, 'FAILURE')),
                          ...(rollup.runs ?? []),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    });
    const threads = JSON.stringify([
      {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        },
      },
    ]);
    const puts = join(real, 'puts');
    await writeFile(
      join(bin, 'gh'),
      [
        '#!/bin/sh',
        `case "$*" in`,
        `  *"-X PUT"*) echo put >> '${puts}'; echo "$*" >> '${puts}.args'; echo '{"merged":true,"sha":"mmm"}';;`,
        `  *"commits(last: 1)"*) echo '${rollupBody}';;`,
        `  *reviewThreads*) echo '${threads}';;`,
        `  *code-scanning*) echo '[]';;`,
        `  *) if [ -f '${puts}' ]; then echo '${pull(true)}'; else echo '${pull(false)}'; fi;;`,
        'esac',
        '',
      ].join('\n'),
    );
    await chmod(join(bin, 'gh'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`);
    return puts;
  }
  const land = async (requiredChecks: readonly string[]) =>
    (
      await runWorkflow(
        definition((ctx) => landMerge(client(ctx), 'land', { ...input, requiredChecks })),
        setup(),
      )
    ).output;
  const puts = async (file: string): Promise<string> => readFile(file, 'utf8').catch(() => '');

  it('merges when the gated head’s rollup carries every required check', async () => {
    const file = await fakeGh({ oid: head, checks: ['Quality', 'test (22)'] });
    expect(await land(['test (22)'])).toMatchObject({ merged: true, mergeCommit: 'mmm' });
    expect(await puts(file)).toBe('put\n');
  });

  it('squash-merges by default and merges with the requested method (#737)', async () => {
    const file = await fakeGh({ oid: head, checks: [] });
    expect(await land([])).toMatchObject({ merged: true });
    expect(await puts(`${file}.args`)).toContain('merge_method=squash');
    await rm(file);
    await rm(`${file}.args`);
    const merged = await runWorkflow(
      definition((ctx) => landMerge(client(ctx), 'land-merge', { ...input, method: 'merge' })),
      { ...setup(), runId: 'test-merge' },
    );
    expect(merged.output).toMatchObject({ merged: true, mergeCommit: 'mmm' });
    expect(await puts(`${file}.args`)).toContain('merge_method=merge');
  });

  it('refuses red CI at landing unless CI is ignored (#738)', async () => {
    const file = await fakeGh({ oid: head, checks: [], failed: ['macos'] });
    expect(await land([])).toEqual({ merged: false, reason: 'failed checks: macos' });
    expect(await puts(file)).toBe('');
    const ignored = await runWorkflow(
      definition((ctx) => landMerge(client(ctx), 'land-ignore', { ...input, ignoreCi: true })),
      { ...setup(), runId: 'test-ignore' },
    );
    expect(ignored.output).toMatchObject({ merged: true, mergeCommit: 'mmm' });
    expect(await puts(file)).toBe('put\n');
  });

  it('merges past a cancelled duplicate run and a failed attempt (#665)', async () => {
    const ran = (conclusion: string, second: number) => ({
      __typename: 'CheckRun',
      name: 'test (26)',
      status: 'COMPLETED',
      conclusion,
      startedAt: `2026-10-20T10:00:0${String(second)}Z`,
      detailsUrl: null,
      checkSuite: {
        workflowRun: { databaseId: second, event: 'pull_request', workflow: { name: 'CI' } },
      },
    });
    const file = await fakeGh({
      oid: head,
      checks: [],
      runs: [ran('CANCELLED', 1), ran('FAILURE', 2), ran('SUCCESS', 3)],
    });
    expect(await land(['test (26)'])).toMatchObject({ merged: true, mergeCommit: 'mmm' });
    expect(await puts(file)).toBe('put\n');
  });

  it('refuses a required check that is absent at landing, without merging', async () => {
    const file = await fakeGh({ oid: head, checks: ['Quality'] });
    expect(await land(['test (22)', 'Quality'])).toEqual({
      merged: false,
      reason: 'required checks missing: test (22)',
    });
    expect(await puts(file)).toBe('');
  });

  it('refuses required checks when the rollup lists none', async () => {
    const file = await fakeGh({ oid: head, checks: [] });
    expect(await land(['test (22)'])).toMatchObject({
      merged: false,
      reason: 'required checks missing: test (22)',
    });
    expect(await puts(file)).toBe('');
  });

  it('refuses a PR whose head moved, naming the new head', async () => {
    const file = await fakeGh({ oid: head, checks: [] });
    const gated = '9f8e7d6c5b4a39281706f5e4d3c2b1a099887766';
    const moved = await runWorkflow(
      definition((ctx) => landMerge(client(ctx), 'land', { ...input, head: gated })),
      setup(),
    );
    expect(moved.output).toEqual({ merged: false, reason: `head moved to ${head}` });
    expect(await puts(file)).toBe('');
  });

  it('refuses a CI rollup that belongs to another commit, without merging', async () => {
    const other = '9f8e7d6c5b4a39281706f5e4d3c2b1a099887766';
    const file = await fakeGh({ oid: other, checks: ['Quality'] });
    expect(await land([])).toEqual({
      merged: false,
      reason: `the checks are those of ${other}, not ${head}`,
    });
    expect(await puts(file)).toBe('');
  });
});

describe('localCodexReview', () => {
  it('resets the review worktree to the pinned head before codex runs', async () => {
    const workdir = join(real, 'worktree');
    const dir = join(real, 'state', 'pr-1');
    await mkdir(dir, { recursive: true });
    const sha = await repository(workdir);
    // Dirties each new worktree, as the leftovers of an unfinished attempt would.
    const hook = join(workdir, '.git', 'hooks', 'post-checkout');
    const hooked = join(real, 'hooked');
    await writeFile(
      hook,
      `#!/bin/sh\necho stale >> README.md\necho junk > junk.txt\necho ran >> '${hooked}'\n`,
    );
    await chmod(hook, 0o755);
    const bin = join(real, 'bin');
    const seen = join(real, 'seen');
    await mkdir(bin);
    await writeFile(
      join(bin, 'codex'),
      `#!/bin/sh\ngit status --porcelain > '${seen}'\necho 'No issues found.'\n`,
    );
    await chmod(join(bin, 'codex'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`);
    const run = await runWorkflow(
      definition((ctx) =>
        localCodexReview(ctx, {
          label: 'r0',
          paths: { root: real, workdir, stateDir: join(real, 'state'), dir },
          base: 'main',
          sha,
          model: 'gpt-test',
          effort: null,
        }),
      ),
      setup(),
    );
    expect(run.output).toMatchObject({ sha, findings: 0, error: null });
    expect(await readFile(hooked, 'utf8')).toBe('ran\n');
    expect(await readFile(seen, 'utf8')).toBe('');
  });

  const reviewWith = async (script: string) => {
    const workdir = join(real, 'worktree');
    const dir = join(real, 'state', 'pr-1');
    await mkdir(dir, { recursive: true });
    const sha = await repository(workdir);
    const bin = join(real, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'codex'), `#!/bin/sh\n${script}\n`);
    await chmod(join(bin, 'codex'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`);
    const run = await runWorkflow(
      definition((ctx) =>
        localCodexReview(ctx, {
          label: 'r0',
          paths: { root: real, workdir, stateDir: join(real, 'state'), dir },
          base: 'main',
          sha,
          model: 'gpt-test',
          effort: null,
        }),
      ),
      setup(),
    );
    return { run, file: join(dir, `codex-review-${sha.slice(0, 12)}.md`) };
  };

  it("keeps the worktree preparation's output out of the review text", async () => {
    const { run, file } = await reviewWith("echo '- [P2] Something to fix'");
    expect(run.output).toMatchObject({ findings: 1, error: null });
    expect(await readFile(file, 'utf8')).toBe('- [P2] Something to fix\n');
  });

  it.each([
    [
      'is longer than the capture',
      "echo '- [P1] first'; head -c 9000000 /dev/zero | tr '\\0' '.'; echo; echo '- [P2] last'",
      { findings: 2, priorities: { P0: 0, P1: 1, P2: 1, P3: 0 }, error: null },
      /^- \[P1\] first\n\.+\n\[… \d+ bytes omitted …\]\n\.+\n- \[P2\] last\n$/u,
    ],
    [
      'lost its end, because another process kept its output open',
      `echo '- [P1] first'; exec '${process.execPath}' -e 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: ["ignore", 1, "ignore"] }).unref()'`,
      { findings: 1, priorities: { P0: 0, P1: 1, P2: 0, P3: 0 }, error: null },
      /^- \[P1\] first\n$/u,
    ],
  ])(
    'keeps the findings of a review that %s, so that they still gate (#764)',
    async (_name, script, output, text) => {
      const { run, file } = await reviewWith(script);
      expect(run.output).toMatchObject(output);
      expect(run.output).toMatchObject({ file });
      expect(await readFile(file, 'utf8')).toMatch(text);
    },
  );

  it('reports an error for a review whose stdout is empty', async () => {
    const { run } = await reviewWith('exit 0');
    expect(run.output).toMatchObject({ findings: 0, error: 'codex review printed no review' });
  });

  it('silences the git preparation in the exec argv', () => {
    expect(REVIEW_SCRIPT).toMatch(/git reset -q --hard "\$MERGE_DOWN_REVIEW_SHA" >&2 &&/);
    expect(REVIEW_SCRIPT).toMatch(/git clean -q -fd -e node_modules >&2 &&/);
  });

  it('resumes a finished review after teardown under a symlinked root', async () => {
    // The root is reached through a symlink, so the review worktree's path is not canonical.
    const root = join(real, 'link');
    await mkdir(join(real, 'target'));
    await symlink(join(real, 'target'), root);
    const workdir = join(root, 'worktree');
    const dir = join(root, 'state', 'pr-1');
    await mkdir(dir, { recursive: true });
    const sha = await repository(workdir);
    const bin = join(real, 'bin');
    const calls = join(real, 'codex-calls');
    await mkdir(bin);
    await writeFile(
      join(bin, 'codex'),
      `#!/bin/sh\necho run >> '${calls}'\necho 'No issues found.'\n`,
    );
    await chmod(join(bin, 'codex'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env['PATH'] ?? ''}`);

    let crash = true;
    const workflow = definition(async (ctx) => {
      const review = await localCodexReview(ctx, {
        label: 'r0',
        paths: { root, workdir, stateDir: join(root, 'state'), dir },
        base: 'main',
        sha,
        model: 'gpt-test',
        effort: null,
      });
      if (crash) throw new Error('crashed after the review');
      return review;
    });
    await expect(runWorkflow(workflow, setup())).rejects.toThrow('crashed after the review');
    crash = false;
    const resumed = await runWorkflow(workflow, setup(true));
    expect(resumed.status).toBe('completed');
    expect(resumed.output).toMatchObject({ sha, deps: 'none', findings: 0, error: null });
    expect(await readFile(calls, 'utf8')).toBe('run\n');
  });
});

describe('the ci: ignore gate reviewer (#738)', () => {
  it('is clean at once and reads nothing of its own, so no analysis check is awaited', async () => {
    const { CI_IGNORED_REVIEWER } = await lib<{
      CI_IGNORED_REVIEWER: {
        name: string;
        reads: readonly string[];
        observe: (activity: unknown, context: unknown) => { status: string };
      };
    }>('prepare');
    expect(CI_IGNORED_REVIEWER.reads).toEqual([]);
    expect(CI_IGNORED_REVIEWER.observe({}, {})).toEqual({ status: 'clean' });
    expect(CI_IGNORED_REVIEWER.name).not.toBe('codeql');
  });
});
