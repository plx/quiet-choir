// `git worktree remove` deletes the checkout's files in directory order, so a stop can leave a
// directory without its `.git` file, which Git then refuses to remove or to use (#889).
import { access, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import {
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  z,
  type Harness,
  type ProcessRunner,
  type WorkflowContext,
  type WorktreePolicy,
} from '../src/index.js';
import { cleanWorktrees } from '../src/workflow/runtime/worktree-clean.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { it, type RunScope } from './setup/state-dir.js';

// Every test drives real Git processes. measured: 0.4-1.3 s per case at a load average of 15 on 4 cores.
vi.setConfig({ testTimeout: 15_000 });

let directory: string, repo: string, stateDir: string, other: string, run: RunScope['run'];
const real = new NodeProcessRunner();
const git = new WorktreeGit(real);
const command = (...args: string[]) => git.text(repo, args, testInvocation());

it.beforeEach(async ({ stateDir: root, runs }) => {
  run = runs.run;
  directory = await realpath(root);
  repo = join(directory, 'repo');
  stateDir = join(directory, 'runs');
  other = join(directory, 'other');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, 'file.txt'), 'base\n');
  await command('add', '--all');
  await command('commit', '-qm', 'base');
  // The user's own worktree, on a volume that is not there now: a global prune would forget it.
  await command('worktree', 'add', '-q', '--detach', other);
  await rm(other, { recursive: true });
});

const harness: Harness = {
  async invoke(request) {
    await writeFile(join(request.cwd, 'file.txt'), request.stepId);
    return {
      text: 'done',
      sessionId: null,
      usage: { inputTokens: null, outputTokens: null, costUsd: null },
    };
  },
};
const options = (worktrees: WorktreePolicy = {}) => ({
  runId: 'interrupted',
  cwd: repo,
  stateDir,
  harness,
  processRunner: real,
  worktrees: { root: join(directory, 'caches'), ...worktrees },
});
const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({
    name: 'interrupted',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: body,
  });
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
/** What a removal that was stopped after it deleted the `.git` file leaves of a checkout. */
async function stopHalfway(path: string): Promise<void> {
  await mkdir(join(path, 'node_modules', 'left'), { recursive: true });
  await rm(join(path, '.git'));
}
/** The run's only cache, as saved. */
async function cache() {
  const { worktrees } = await readRun(options());
  const [saved, ...more] = Object.values(worktrees?.caches ?? {});
  if (!saved || more.length) throw new Error('Expected one cache.');
  return saved;
}
/** The registered worktrees besides the repository and the user's own one, which must stay. */
async function registered(): Promise<string[]> {
  const listing = await command('worktree', 'list', '--porcelain');
  const paths = [...listing.matchAll(/^worktree (.*)$/gmu)].map(([, path = '']) => path);
  expect(paths).toEqual(expect.arrayContaining([repo, other]));
  return paths.filter((path) => path !== repo && path !== other);
}

/** One isolated call whose checkout is kept, and then a failure. */
async function keptCheckout(): Promise<string> {
  const failing = workflow(async (ctx) => {
    await ctx.claude.text('edit', { prompt: 'edit', worktree: true });
    throw new Error('tail');
  });
  await expect(run(failing, { ...options({ keep: 'all' }), input: null })).rejects.toThrow('tail');
  const { path } = await cache();
  expect(await registered()).toEqual([path]);
  return path;
}

it('removes the rest of a half-removed checkout when the next execution ends', async () => {
  const path = await keptCheckout();
  await stopHalfway(path);
  await expect(command('worktree', 'remove', '--force', path)).rejects.toThrow('does not exist');
  const fixed = workflow(async (ctx) => {
    await ctx.claude.text('edit', { prompt: 'edit', worktree: true });
    return null;
  });
  const { worktreeWarnings } = await run(fixed, {
    ...options(),
    acceptCodeChange: true,
    resume: true,
  });
  expect(worktreeWarnings).toBeUndefined();
  expect(await exists(path)).toBe(false);
  expect(await cache()).toMatchObject({ state: 'removed' });
  expect(await registered()).toEqual([]);
});

it('removes the rest of a half-removed checkout with workflow clean', async () => {
  const path = await keptCheckout();
  await stopHalfway(path);
  expect(await cleanWorktrees({ runId: 'interrupted', stateDir }, real)).toMatchObject({
    directories: [path],
    warnings: [],
  });
  expect(await exists(path)).toBe(false);
  expect(await registered()).toEqual([]);
});

it('finishes a removal that Git did not finish within its time limit', async () => {
  let removals = 0;
  const processRunner: ProcessRunner = {
    run(request, invocation) {
      if (!Array.isArray(request.command) || !request.command.includes('remove') || ++removals > 1)
        return real.run(request, invocation);
      // A slow Git that has deleted one file when it is stopped.
      const slow = "require('fs').rmSync('file.txt');setTimeout(() => {}, 60_000)";
      return real.run(
        {
          ...request,
          command: [process.execPath, '-e', slow],
          cwd: String(request.command.at(-1)),
          timeoutMs: 500,
        },
        invocation,
      );
    },
  };
  const { worktreeWarnings } = await run(
    workflow((ctx) => ctx.claude.value('edit', { prompt: 'edit', worktree: true })),
    { ...options(), processRunner, input: null },
  );
  expect(removals).toBe(2);
  expect(worktreeWarnings).toBeUndefined();
  const { path, state } = await cache();
  expect(state).toBe('removed');
  expect(await exists(path)).toBe(false);
  expect(await registered()).toEqual([]);
});

/** A run that failed after the first effect on a handle, and what the next execution does with it. */
async function keptHandle() {
  let tail = true;
  const definition = workflow(async (ctx) => {
    const tree = await ctx.worktree('tree');
    await ctx.claude.text('first', { prompt: 'edit', worktree: tree });
    if (tail) throw new Error('tail');
    return (await ctx.exec('read', ['cat', 'file.txt'], { worktree: tree })).stdout;
  });
  const kept = options({ keep: 'all' });
  await expect(run(definition, { ...kept, input: null })).rejects.toThrow('tail');
  tail = false;
  const { path } = await cache();
  return { path, resume: () => run(definition, { ...kept, resume: true }) };
}

it('creates the half-removed checkout of a handle again for its next effect', async () => {
  const { path, resume } = await keptHandle();
  await stopHalfway(path);
  expect((await resume()).output).toBe('first');
  expect(await exists(join(path, 'node_modules'))).toBe(false);
  expect(await registered()).toEqual([path]);
});

it('keeps the half-removed checkout of a handle while the user has it locked', async () => {
  const { path, resume } = await keptHandle();
  await command('worktree', 'lock', '--reason', 'mine', path);
  await stopHalfway(path);
  await expect(resume()).rejects.toThrow('is locked');
  expect(await exists(join(path, 'file.txt'))).toBe(true);
  expect(await registered()).toEqual([path]);
  await command('worktree', 'unlock', path);
  expect((await resume()).output).toBe('first');
});

it('leaves a half-removed checkout that the user locked', async () => {
  const path = await keptCheckout();
  await command('worktree', 'lock', '--reason', 'mine', path);
  await stopHalfway(path);
  expect(await cleanWorktrees({ runId: 'interrupted', stateDir }, real)).toMatchObject({
    directories: [],
    warnings: [expect.stringContaining('locked')],
  });
  expect(await exists(join(path, 'file.txt'))).toBe(true);
  expect(await registered()).toEqual([path]);
});
