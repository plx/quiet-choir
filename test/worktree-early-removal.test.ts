// A per-call checkout is removed as soon as its attempt's outcome is saved, not when the execution
// ends, so a fan-out does not hold every checkout at once (#795).
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  runWorkflow,
  z,
  type Harness,
  type ProcessRunner,
  type WorkflowClock,
  type WorkflowContext,
  type WorktreePolicy,
} from '../src/index.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';

// Every test drives real Git processes. measured: 0.7-2.7 s per case at a load average of 30 on 4 cores.
vi.setConfig({ testTimeout: 15_000 });

let directory: string, repo: string, stateDir: string;
const real = new NodeProcessRunner();
const git = new WorktreeGit(real);
const command = (...args: string[]) => git.text(repo, args, testInvocation());

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'choir-early-removal-')));
  repo = join(directory, 'repo');
  stateDir = join(directory, 'runs');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, 'file.txt'), 'base\n');
  await command('add', '--all');
  await command('commit', '-qm', 'base');
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const reply = {
  text: 'done',
  sessionId: null,
  usage: { inputTokens: null, outputTokens: null, costUsd: null },
};
/** Writes a file in the checkout, and fails the calls whose prompt is `fail`. */
const harness: Harness = {
  async invoke(request) {
    await writeFile(join(request.cwd, 'file.txt'), request.stepId);
    if (request.options.prompt === 'fail') throw new Error('agent failed');
    return reply;
  },
};
const options = (worktrees: WorktreePolicy = {}) => ({
  runId: 'early',
  cwd: repo,
  stateDir,
  harness,
  processRunner: real,
  worktrees: { root: join(directory, 'caches'), ...worktrees },
});
const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({ name: 'early', version: '1', input: z.null(), output: z.unknown(), run: body });
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
/** The run's caches as saved: each step's latest attempt, its ledger state and its directory. */
async function caches() {
  const { worktrees } = await readRun({ stateDir, runId: 'early' });
  const found: Record<string, string> = {};
  for (const cache of Object.values(worktrees?.caches ?? {}))
    found[`${cache.stepId}#${String(cache.attempt)}`] =
      `${cache.state}, ${(await exists(cache.path)) ? 'present' : 'gone'}`;
  return found;
}
/** Record the caches from a local step, whose own start has saved the ledger. */
const look = (ctx: WorkflowContext, id: string) =>
  ctx.step(id, { input: null, schema: z.record(z.string(), z.string()), run: caches });
const removes = (request: Parameters<ProcessRunner['run']>[0]) =>
  Array.isArray(request.command) &&
  request.command.includes('worktree') &&
  request.command.includes('remove');

it.each([
  [undefined, 'removed, gone', 'ready, present'],
  ['none', 'removed, gone', 'removed, gone'],
  ['all', 'ready, present', 'ready, present'],
] as const)(
  'under keep %s, a completed checkout is %s and a failed one is %s before the next effect',
  async (keep, completed, failed) => {
    const { output } = await runWorkflow(
      workflow(async (ctx) => {
        const tree = await ctx.worktree('tree');
        await ctx.step('edit', {
          worktree: tree,
          input: null,
          schema: z.null(),
          run: () => null,
        });
        await ctx.claude.text('good', { prompt: 'edit', worktree: true });
        const settled = { prompt: 'fail', worktree: true, onError: 'return' } as const;
        await ctx.claude.text('bad', { ...settled, retry: { maxAttempts: 2, delayMs: 0 } });
        return look(ctx, 'look');
      }),
      { ...options(keep === undefined ? {} : { keep }), input: null },
    );
    expect(output).toEqual({
      // A handle's checkout serves later effects until the execution ends.
      'edit#1': 'ready, present',
      'good#1': completed,
      'bad#1': failed,
      'bad#2': failed,
    });
    const gone = keep === 'all' ? 'ready, present' : 'removed, gone';
    expect(new Set(Object.values(await caches()))).toEqual(new Set([gone]));
  },
);

it.each([
  ['removes a failed checkout before the retry delay starts', 0, false, 2],
  ['tries a failed removal again only when the execution ends', 1, true, 3],
])('%s', async (_name, failures, present, removals) => {
  const directories: string[] = [];
  let now = 0;
  const waits: [number, boolean][] = [];
  const clock: WorkflowClock = {
    now: () => now,
    async sleep(ms) {
      waits.push([ms, await exists(String(directories[0]))]);
      now += ms;
    },
  };
  let requests = 0;
  const processRunner: ProcessRunner = {
    run: (request, invocation) =>
      removes(request) && ++requests <= failures
        ? Promise.reject(new Error('device busy'))
        : real.run(request, invocation),
  };
  const { status } = await runWorkflow(
    workflow((ctx) =>
      ctx.claude.value('edit', {
        prompt: 'edit',
        worktree: true,
        retry: { maxAttempts: 2, delayMs: 3000 },
      }),
    ),
    {
      ...options({ keep: 'none' }),
      processRunner,
      clock,
      harness: {
        invoke(request) {
          if (directories.push(request.cwd) === 1) throw new Error('agent failed');
          return Promise.resolve(reply);
        },
      },
      input: null,
    },
  );
  expect(status).toBe('completed');
  expect(waits).toEqual([[3000, present]]);
  expect(requests).toBe(removals);
  expect(await caches()).toEqual({ 'edit#1': 'removed, gone', 'edit#2': 'removed, gone' });
});

it('keeps the snapshot of a removed checkout for a merge, and shows the directory as removed', async () => {
  await expect(
    runWorkflow(
      workflow(async (ctx) => {
        const edit = await ctx.claude.text('good', { prompt: 'edit', worktree: true });
        assert(edit.worktree);
        const { commit } = await ctx.merge('merge', [edit.worktree]);
        expect(await command('show', `${commit}:file.txt`)).toBe('good');
        await ctx.claude.text('bad', { prompt: 'fail', worktree: true });
      }),
      { ...options(), input: null },
    ),
  ).rejects.toThrow('agent failed');
  const { summary } = await inspectRun(options());
  const state = (id: string) => summary.steps.find((step) => step.id === id)?.worktree;
  expect(state('good')).toMatchObject({ directoryState: 'removed' });
  expect(state('bad')).toMatchObject({ directoryState: 'present' });
});

it('warns when a removal fails, retries it at the end, and replays without Git', async () => {
  let failures = 1;
  const processRunner: ProcessRunner = {
    run: (request, invocation) =>
      removes(request) && failures-- > 0
        ? Promise.reject(new Error('device busy'))
        : real.run(request, invocation),
  };
  let tail = true;
  const seen: Record<string, string>[] = [];
  const definition = workflow(async (ctx) => {
    await ctx.claude.text('good', { prompt: 'edit', worktree: true });
    seen.push(await look(ctx, 'look'));
    if (tail) throw new Error('tail');
    return null;
  });
  await expect(
    runWorkflow(definition, { ...options(), processRunner, input: null }),
  ).rejects.toThrow('tail');
  expect(seen).toEqual([{ 'good#1': 'ready, present' }]);
  const saved = await readRun({ stateDir, runId: 'early' });
  expect(saved.steps['good']).toMatchObject({ status: 'completed', attempts: 1 });
  expect(saved.worktreeWarnings).toEqual([
    expect.stringMatching(/^Could not remove worktree cache .*: device busy$/u),
  ]);
  expect(await caches()).toEqual({ 'good#1': 'removed, gone' });
  tail = false;
  const run = vi.fn<ProcessRunner['run']>(() => {
    throw new Error('replay must not run Git');
  });
  const resumed = await runWorkflow(definition, {
    ...options(),
    processRunner: { run },
    resume: true,
  });
  expect(resumed.status).toBe('completed');
  expect(run).not.toHaveBeenCalled();
});

it('marks a checkout removed when the run stopped before it could save that', async () => {
  const copy = join(directory, 'stopped');
  const definition = (stop: boolean) =>
    workflow(async (ctx) => {
      await ctx.claude.text('good', { prompt: 'edit', worktree: true });
      if (stop) {
        // The body runs before any other save: what a crash here would leave on disk.
        await mkdir(join(copy, 'early'), { recursive: true });
        for (const file of await readdir(join(stateDir, 'early')))
          if (file.startsWith('run.') || file.startsWith('journal.'))
            await copyFile(join(stateDir, 'early', file), join(copy, 'early', file));
      }
      return null;
    });
  await runWorkflow(definition(true), { ...options(), input: null });
  stateDir = copy;
  expect(await caches()).toEqual({ 'good#1': 'ready, gone' });
  const resumed = await runWorkflow(definition(false), {
    ...options(),
    acceptCodeChange: true,
    resume: true,
  });
  expect(resumed.worktreeWarnings).toBeUndefined();
  expect(await caches()).toEqual({ 'good#1': 'removed, gone' });
});

it('removes the checkouts of concurrent calls without keeping one', async () => {
  const items = ['a', 'b', 'c', 'd'];
  const { output, worktreeWarnings } = await runWorkflow(
    workflow(async (ctx) => {
      await ctx.map('items', items, { concurrency: 4 }, () =>
        ctx.claude.value('edit', { prompt: 'edit', worktree: true }),
      );
      return look(ctx, 'look');
    }),
    { ...options(), input: null },
  );
  expect(Object.values(output as Record<string, string>)).toEqual(items.map(() => 'removed, gone'));
  expect(worktreeWarnings).toBeUndefined();
});

it('holds no agent slot while it removes a checkout', async () => {
  let started = (): void => undefined;
  const second = new Promise<void>((resolve) => {
    started = resolve;
  });
  // The first call's removal waits for the second call, which needs the only admission.
  let first = true;
  const processRunner: ProcessRunner = {
    async run(request, invocation) {
      if (removes(request) && first) {
        first = false;
        await second;
      }
      return real.run(request, invocation);
    },
  };
  const calls: string[] = [];
  const { status } = await runWorkflow(
    workflow((ctx) =>
      ctx.map('items', ['a', 'b'], { concurrency: 2 }, () =>
        ctx.claude.value('edit', { prompt: 'edit', worktree: true }),
      ),
    ),
    {
      ...options(),
      processRunner,
      agentLimit: 1,
      maxRunAgentAttempts: 5,
      harness: {
        invoke(request) {
          if (calls.push(request.stepId) === 2) started();
          return Promise.resolve(reply);
        },
      },
      input: null,
    },
  );
  expect(status).toBe('completed');
  expect(calls).toHaveLength(2);
});
