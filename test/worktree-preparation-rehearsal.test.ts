// A dry run prepares no checkout. It says what the real run would do in a new one, and fails where
// the real run would: when waft has files to copy and is not on PATH (#773).
import { existsSync } from 'node:fs';
import { mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import {
  defineWorkflow,
  NodeProcessRunner,
  z,
  type Harness,
  type RunOptions,
  type WorkflowContext,
} from '../src/index.js';
import { rehearsalState } from '../src/workflow/loader/rehearsal.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { installFakeWaft, pathWithoutWaft } from './setup/fake-waft.js';
import { it, type RunScope } from './setup/state-dir.js';

// Every test drives real Git processes. measured: 0.3-0.9 s per case at a load average of 12 on 4 cores.
vi.setConfig({ testTimeout: 15_000 });

type WorktreeEvent = Parameters<NonNullable<NonNullable<RunOptions['rehearsal']>['onWorktree']>>[0];

let directory: string, repo: string, runs: RunScope;
const git = new WorktreeGit(new NodeProcessRunner());
const command = (...args: string[]) => git.text(repo, args, testInvocation());

it.beforeEach(async ({ stateDir, runs: scope }) => {
  runs = scope;
  directory = await realpath(stateDir);
  repo = join(directory, 'repo');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, '.gitignore'), '.env\n');
  await writeFile(join(repo, '.worktreeinclude'), '.env\n');
  await command('add', '--all');
  await command('commit', '-qm', 'base');
  await writeFile(join(repo, '.env'), 'TOKEN=1\n');
  vi.stubEnv('PATH', await installFakeWaft(join(directory, 'bin')));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const hooks = () => ({ 'worktree.created': `touch '${join(directory, 'ran')}'` });
const definition = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({
    name: 'dry',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) => body(ctx),
  });
function dry(options: Partial<RunOptions> = {}) {
  const events: WorktreeEvent[] = [];
  const harness: Harness = {
    kind: 'dry-run',
    invoke: () =>
      Promise.resolve({
        text: 'done',
        sessionId: null,
        usage: { inputTokens: null, outputTokens: null, costUsd: null },
      }),
  };
  return {
    prepared: () =>
      events.map((event) => [
        event.stepId,
        event.kind === 'isolation' ? event.preparation : event.kind,
      ]),
    run: (body: (ctx: WorkflowContext) => Promise<unknown>) =>
      runs.run(definition(body), {
        runId: 'dry',
        cwd: repo,
        stateDir: join(directory, 'dry'),
        processRunner: new NodeProcessRunner(),
        worktrees: { root: join(directory, 'caches') },
        hooks: hooks(),
        harness,
        allowHarnessChange: true,
        rehearsal: { onWorktree: (event) => events.push(event) },
        input: null,
        ...options,
      }),
  };
}
const nothingRan = () => {
  expect(existsSync(join(directory, 'ran'))).toBe(false);
  expect(existsSync(join(directory, 'bin', 'waft.log'))).toBe(false);
  expect(existsSync(join(directory, 'caches'))).toBe(false);
};
const call = (ctx: WorkflowContext) => ctx.claude.text('edit', { prompt: 'x', worktree: true });

it('says what the real run would do first in each new checkout, and does none of it', async () => {
  const rehearsal = dry();
  await rehearsal.run(async (ctx) => {
    await call(ctx);
    const tree = await ctx.worktree('tree');
    await ctx.claude.text('second', { prompt: 'x', worktree: tree });
    return null;
  });
  const preparation = { files: 'waft', hook: hooks()['worktree.created'] };
  expect(rehearsal.prepared()).toEqual([
    ['edit', preparation],
    ['tree', preparation],
    ['second', undefined],
  ]);
  nothingRan();
});

it('fails like the real run when waft is missing, unless nothing is to be copied', async () => {
  vi.stubEnv('PATH', pathWithoutWaft());
  await expect(dry().run(call)).rejects.toThrow('which is not on PATH');
  nothingRan();
  const off = dry({ runId: 'off', hooks: {}, worktrees: { files: 'off' } });
  await off.run(call);
  expect(off.prepared()).toEqual([['edit', { files: null, hook: null }]]);
  // A dry run that stands for a run with a fixture harness copies nothing by itself.
  const fixture = dry({ runId: 'fixture', configuration: { fixture: true } });
  await fixture.run(call);
  expect(fixture.prepared()).toEqual([
    ['edit', { files: null, hook: hooks()['worktree.created'] }],
  ]);
});

it('gives the real warning when the main worktree has nothing to copy', async () => {
  const linked = join(directory, 'linked');
  await command('worktree', 'add', '-q', linked);
  await rm(join(repo, '.worktreeinclude'));
  const { warnings } = await dry({ cwd: linked }).run(call);
  expect(warnings).toEqual([expect.stringContaining(`${repo} has no such file`)]);
});

it('plans the preparation again for a checkout where it did not finish, on a dry-run resume', async () => {
  const real = {
    runId: 'dry',
    cwd: repo,
    stateDir: join(directory, 'real'),
    processRunner: new NodeProcessRunner(),
    worktrees: { root: join(directory, 'caches'), keep: 'all' as const },
  };
  let fail = false;
  const body = async (ctx: WorkflowContext) => {
    const tree = await ctx.worktree('tree');
    // Without a harness this call fails after the checkout was prepared.
    await ctx.claude.text('late', { prompt: 'x', worktree: tree });
    return null;
  };
  const run = (resume: boolean) =>
    runs.run(definition(body), {
      ...real,
      ...(resume ? { resume } : {}),
      worktrees: {
        ...real.worktrees,
        setup: () => {
          if (fail) throw new Error('setup failed');
        },
      },
      hooks: { 'worktree.created': 'exit 0' },
      harness: { kind: 'test', invoke: () => Promise.reject(new Error('stopped')) },
      input: null,
    });
  const planned = async () => {
    const copy = await rehearsalState('dry', join(directory, 'real'), true);
    try {
      const rehearsal = dry({ stateDir: copy.stateDir, resume: true });
      await rehearsal.run(body);
      return rehearsal.prepared();
    } finally {
      await copy.dispose();
    }
  };
  await expect(run(false)).rejects.toThrow('stopped');
  expect(await planned()).toEqual([['late', undefined]]);
  // The checkout is gone, so the next effect prepares a new one, and only the last part fails.
  await rm(join(directory, 'caches'), { recursive: true });
  fail = true;
  await expect(run(true)).rejects.toThrow('setup failed');
  expect(await planned()).toEqual([['late', { files: 'waft', hook: hooks()['worktree.created'] }]]);
});

it('plans the preparation again for a handle whose checkout is gone, on a dry-run resume', async () => {
  let fail = true;
  const body = async (ctx: WorkflowContext) => {
    const tree = await ctx.worktree('tree');
    await ctx.step('gate', {
      input: null,
      schema: z.null(),
      run: () => {
        if (fail) throw new Error('gate');
        return null;
      },
    });
    await ctx.claude.text('late', { prompt: 'x', worktree: tree });
    return null;
  };
  const real = {
    runId: 'dry',
    cwd: repo,
    stateDir: join(directory, 'real'),
    processRunner: new NodeProcessRunner(),
    worktrees: { root: join(directory, 'caches') },
  };
  await expect(runs.run(definition(body), { ...real, input: null })).rejects.toThrow('gate');
  expect(await readdir(join(directory, 'bin'))).toContain('waft.log');
  await rm(join(directory, 'bin', 'waft.log'));
  await rm(join(directory, 'caches'), { recursive: true });
  fail = false;
  const copy = await rehearsalState('dry', join(directory, 'real'), true);
  try {
    const rehearsal = dry({ stateDir: copy.stateDir, resume: true });
    await rehearsal.run(body);
    expect(rehearsal.prepared()).toEqual([
      ['late', { files: 'waft', hook: hooks()['worktree.created'] }],
    ]);
    nothingRan();
  } finally {
    await copy.dispose();
  }
});
