// A dry run gives `ctx.worktree` a placeholder handle whose tree never changes, so a workflow that
// shares a checkout can be rehearsed, and still writes nothing to the repository (#681).
import assert from 'node:assert/strict';
import { access, appendFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import {
  ConfigurationError,
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  z,
  type Harness,
  type ProcessRunner,
  type RunOptions,
  type WorkflowContext,
  type WorktreeChange,
  type WorktreeHandle,
  type WorktreePolicy,
} from '../src/index.js';
import { inspectRun, runFailureKind } from '../src/workflow/loader/inspection.js';
import { rehearsalState } from '../src/workflow/loader/rehearsal.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { it, type RunScope } from './setup/state-dir.js';

// Every test drives real Git processes. measured: 0.3-2.7 s per case at a load average of 10 on 4 cores.
vi.setConfig({ testTimeout: 15_000 });

type WorktreeEvent = Parameters<NonNullable<NonNullable<RunOptions['rehearsal']>['onWorktree']>>[0];

let directory: string, repo: string, root: string, base: string;
const real = new NodeProcessRunner();
const git = new WorktreeGit(real);
const command = (...args: string[]) => git.text(repo, args, testInvocation());
const commit = async (message: string) => {
  await command('add', '--all');
  await command('commit', '-qm', message);
  return command('rev-parse', 'HEAD');
};
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

it.beforeEach(async ({ cwd }) => {
  directory = cwd;
  repo = join(directory, 'repo');
  root = join(directory, 'caches');
  await mkdir(join(repo, 'pkg'), { recursive: true });
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, 'file.txt'), 'base\n');
  await writeFile(join(repo, 'pkg', 'lib.txt'), 'lib\n');
  base = await commit('base');
});
const copies: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of copies.splice(0)) await dispose();
});

const reply = {
  text: 'done',
  sessionId: null,
  usage: { inputTokens: null, outputTokens: null, costUsd: null },
};
/** Everything a rehearsal must leave alone: refs, objects, registered worktrees and caches. */
const repository = async () => ({
  refs: await command('for-each-ref'),
  objects: await command('count-objects', '-v'),
  worktrees: await command('worktree', 'list', '--porcelain'),
  caches: (await exists(root)) ? (await readdir(root, { recursive: true })).sort() : null,
});
const options = (worktrees: WorktreePolicy = {}) => ({
  runId: 'handle',
  cwd: repo,
  stateDir: join(directory, 'state'),
  processRunner: real,
  worktrees: { root, ...worktrees },
});
/** Dry-run options that stub `stubs`, and record Git commands, working directories and events. */
function rehearse(...stubs: string[]) {
  const gitCommands: string[] = [];
  const cwds: Record<string, string> = {};
  const events: WorktreeEvent[] = [];
  const harness: Harness = {
    kind: 'dry-run',
    invoke(request) {
      cwds[request.stepId] = request.cwd;
      return Promise.resolve(reply);
    },
  };
  return {
    gitCommands,
    cwds,
    events,
    options: {
      ...options(),
      harness,
      allowHarnessChange: true,
      processRunner: {
        run(request, invocation) {
          const argv = Array.isArray(request.command) ? (request.command as string[]) : [];
          gitCommands.push(String(argv[argv.indexOf('-C') + 2]));
          return real.run(request, invocation);
        },
      } satisfies ProcessRunner,
      // The CLI's dry run synthesizes commands here; none of them starts.
      execRunner: {
        run(request, invocation) {
          cwds[invocation.stepId] = request.cwd;
          return Promise.resolve({
            code: 0,
            signal: null,
            stdout: '',
            stderr: '',
            truncated: false,
            durationMs: 0,
          });
        },
      } satisfies ProcessRunner,
      rehearsal: {
        onWorktree: (event: WorktreeEvent) => events.push(event),
        localStep: (id: string) => (stubs.includes(id) ? { output: null } : undefined),
      },
    } satisfies Partial<RunOptions>,
  };
}
const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({ name: 'handle', version: '1', input: z.null(), output: z.unknown(), run: body });
/** Run `body` for real until it throws `stop`, then copy the run as a dry-run resume does. */
async function interrupted(
  runs: RunScope,
  definition: ReturnType<typeof workflow>,
  settings: Partial<RunOptions>,
): Promise<string> {
  await expect(runs.run(definition, { ...options(), ...settings, input: null })).rejects.toThrow(
    'stop',
  );
  const copy = await rehearsalState('handle', join(directory, 'state'), true);
  copies.push(copy.dispose);
  return copy.stateDir;
}

it('rehearses every effect on a handle and its merge, and writes nothing', async ({ runs }) => {
  const before = await repository();
  const dry = rehearse('inspect');
  const { output } = await runs.run(
    workflow(async (ctx) => {
      const tree = await ctx.worktree('tree', { base: 'main' });
      const { worktree } = await ctx.codex.text('edit', { prompt: 'edit', worktree: tree });
      await ctx.exec('test', ['npm', 'test'], { worktree: tree, cwd: 'pkg' });
      await ctx.step('inspect', {
        worktree: tree,
        input: null,
        schema: z.null(),
        run: () => {
          throw new Error('the callback ran');
        },
      });
      const merged = await ctx.merge('integrate', [tree], { target: { branch: 'ticket' } });
      // The published branch exists for the rest of the rehearsal, as after the real merge.
      const next = await ctx.worktree('next', { base: 'ticket' });
      return { tree, worktree, merged, next: next.base };
    }),
    { ...dry.options, input: null },
  );
  const { tree } = output as unknown as { tree: WorktreeHandle };
  expect(output).toEqual({
    tree: { id: expect.any(String) as unknown, path: expect.any(String) as unknown, base },
    worktree: { base, commit: null, ref: null, files: [] },
    merged: { base, commit: base, merged: [], conflicts: [] },
    next: base,
  });
  expect(tree.path.startsWith(join(root, 'handle-dry-run'))).toBe(true);
  expect(dry.cwds).toEqual({ edit: tree.path, test: join(tree.path, 'pkg') });
  expect(dry.events.map((event) => [event.kind, event.stepId, event.baseSource])).toEqual([
    ['isolation', 'tree', 'resolved'],
    ['isolation', 'edit', 'resolved'],
    ['isolation', 'test', 'resolved'],
    ['isolation', 'inspect', 'resolved'],
    ['merge', 'integrate', 'resolved'],
    ['isolation', 'next', 'resolved'],
  ]);
  // The ledger's reads and a branch target's checks, all read-only.
  expect([...new Set(dry.gitCommands)].sort()).toEqual([
    '--version',
    'check-ref-format',
    'config',
    'ls-files',
    'rev-parse',
    'status',
    'symbolic-ref',
    'worktree',
  ]);
  expect(await repository()).toEqual(before);
  expect(before.caches).toBeNull();
});

it('leaves the recorded snapshot of a replayed handle, as effects that change nothing do', async ({
  runs,
}) => {
  let stop = true;
  const definition = workflow(async (ctx) => {
    const tree = await ctx.worktree('tree');
    const edit = await ctx.codex.text('edit', { prompt: 'edit', worktree: tree });
    if (stop) throw new Error('stop');
    const review = await ctx.codex.text('review', { prompt: 'review', worktree: tree });
    await ctx.exec('test', ['true'], { worktree: tree });
    const { merged } = await ctx.merge('integrate', [tree]);
    return { edit: edit.worktree, review: review.worktree, merged };
  });
  const harness: Harness = {
    async invoke(request) {
      if (request.stepId === 'edit') await appendFile(join(request.cwd, 'file.txt'), 'edited\n');
      return reply;
    },
  };
  const stateDir = await interrupted(runs, definition, { harness });
  stop = false;
  const before = await repository();
  const dry = rehearse();
  const rehearsed = await runs.run(definition, { ...dry.options, stateDir, resume: true });
  const { edit, review, merged } = rehearsed.output as unknown as Record<string, WorktreeChange>;
  assert(edit?.commit);
  expect(edit.files).toEqual([{ path: 'file.txt', status: 'modified' }]);
  expect(review).toEqual(edit);
  expect(merged).toEqual([edit.commit]);
  expect(dry.events.map((event) => [event.stepId, event.baseSource])).toEqual([
    ['review', 'recorded'],
    ['test', 'recorded'],
    ['integrate', 'resolved'],
  ]);
  expect(await repository()).toEqual(before);
  // The real resume gives the same receipts, and merges the same snapshot.
  const resumed = await runs.run(definition, { ...options(), harness, resume: true });
  expect(resumed.output).toEqual(rehearsed.output);
});

it('keeps the base that an interrupted ctx.worktree recorded', async ({ runs }) => {
  const definition = workflow(async (ctx) => (await ctx.worktree('tree')).base);
  const stateDir = await interrupted(runs, definition, {
    worktrees: {
      root,
      setup: () => {
        throw new Error('stop');
      },
    },
  });
  await writeFile(join(repo, 'file.txt'), 'moved\n');
  await commit('moved');
  const dry = rehearse();
  const { output } = await runs.run(definition, { ...dry.options, stateDir, resume: true });
  expect(output).toBe(base);
  expect(dry.events).toEqual([expect.objectContaining({ base, baseSource: 'recorded' })]);
});

it.for(['a fresh checkout', 'a replayed handle'] as const)(
  'refuses a command in %s when no execRunner answers it, instead of starting it',
  async (where, { runs }) => {
    let stop = true;
    const definition = workflow(async (ctx) => {
      const tree = await ctx.worktree('tree');
      if (stop) throw new Error('stop');
      return ctx.exec(
        'test',
        { shell: 'echo dirty >> file.txt' },
        { worktree: where === 'a replayed handle' ? tree : true, onError: 'return' },
      );
    });
    const stateDir = await interrupted(runs, definition, {});
    stop = false;
    const run = vi.fn<ProcessRunner['run']>((request, invocation) => real.run(request, invocation));
    const failure: unknown = await runs
      .run(definition, {
        ...options(),
        stateDir,
        resume: true,
        processRunner: { run },
        harness: { kind: 'dry-run', invoke: () => Promise.resolve(reply) },
        allowHarnessChange: true,
        rehearsal: {},
      })
      .catch((error: unknown) => error);
    expect((failure as Error).message).toContain('Pass a RunOptions.execRunner');
    expect((failure as Error).cause).toBeInstanceOf(ConfigurationError);
    const shells = run.mock.calls.filter(([{ command: argv }]) => 'shell' in argv);
    expect(run).toHaveBeenCalled();
    expect(shells).toEqual([]);
  },
);

it('knows its placeholder handle again when an embedder resumes the rehearsal', async ({
  runs,
}) => {
  let stop = true;
  const definition = workflow(async (ctx) => {
    const tree = await ctx.worktree('tree');
    if (stop) throw new Error('stop');
    await ctx.exec('test', ['true'], { worktree: tree });
    return (await ctx.merge('integrate', [tree])).commit;
  });
  await expect(runs.run(definition, { ...rehearse().options, input: null })).rejects.toThrow(
    'stop',
  );
  stop = false;
  const { output } = await runs.run(definition, { ...rehearse().options, resume: true });
  expect(output).toBe(base);
});

it('stands in forty zeros for the base outside a Git working tree', async ({ runs }) => {
  const plain = join(directory, 'plain');
  await mkdir(plain);
  const dry = rehearse();
  const { output } = await runs.run(
    workflow(async (ctx) => {
      const tree = await ctx.worktree('tree');
      await ctx.exec('test', ['true'], { worktree: tree });
      return (await ctx.merge('integrate', [tree])).commit;
    }),
    { ...dry.options, cwd: plain, input: null },
  );
  expect(output).toBe('0'.repeat(40));
  expect(dry.events.map(({ baseSource }) => baseSource)).toEqual(Array(3).fill('placeholder'));
});

const foreign = 'Worktree handle does not belong to this run; create it with ctx.worktree.';
it.for<
  [
    name: string,
    message: string,
    body: (ctx: WorkflowContext, handle: WorktreeHandle) => Promise<unknown>,
    worktrees?: WorktreePolicy,
  ]
>([
  [
    'an unresolvable base',
    'Worktree isolation cannot resolve base missing to a commit.',
    (ctx) => ctx.worktree('effect', { base: 'missing' }),
  ],
  [
    'ctx.worktree with a cache root inside the checkout',
    'worktrees.root must be outside the source checkout.',
    (ctx) => ctx.worktree('effect'),
    { root: 'caches' },
  ],
  [
    'an agent call on a foreign handle',
    foreign,
    (ctx, handle) => ctx.codex.text('effect', { prompt: 'edit', worktree: handle }),
  ],
  [
    'a command on a foreign handle',
    foreign,
    (ctx, handle) => ctx.exec('effect', ['true'], { worktree: handle }),
  ],
  [
    'a stubbed step on a foreign handle',
    foreign,
    (ctx, handle) =>
      ctx.step('effect', { input: null, schema: z.null(), worktree: handle, run: () => null }),
  ],
  ['a merge of a foreign handle', foreign, (ctx, handle) => ctx.merge('effect', [handle])],
])('fails %s with the error of the real run', async ([, message, body, worktrees], { runs }) => {
  const handle = { id: 'foreign', path: join(root, 'foreign'), base };
  const dry = rehearse('effect');
  const invoke = vi.fn(() => Promise.resolve(reply));
  const policy = options(worktrees);
  const dryRun = { ...dry.options, ...policy, processRunner: dry.options.processRunner };
  for (const settings of [policy, { ...dryRun, stateDir: join(directory, 'dry') }]) {
    const failure: unknown = await runs
      .run(
        workflow((ctx) => body(ctx, handle)),
        { harness: { invoke }, ...settings, input: null },
      )
      .catch((error: unknown) => error);
    expect((failure as Error).message).toContain(message);
    expect((failure as Error).cause).toBeInstanceOf(ConfigurationError);
    const { summary } = await inspectRun(settings);
    expect(runFailureKind(summary)).toEqual({ errorKind: 'configuration', retryable: false });
    const { rootCause } = await readRun(settings);
    expect(rootCause).toMatchObject({ stepId: 'effect', errorKind: 'configuration' });
  }
  expect(invoke).not.toHaveBeenCalled();
  expect(dry.cwds).toEqual({});
});
