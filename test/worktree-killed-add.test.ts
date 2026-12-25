// `git worktree add` locks its registration with the reason `initializing` until the checkout is
// complete, so a kill leaves a lock that Git does not remove or replace without a second --force
// (#893). A user's lock, and the lock of a `git worktree add` that still runs, must stay.
import { fork } from 'node:child_process';
import { access, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { groupState } from '../src/processes/identity.js';
import { cleanWorktrees } from '../src/workflow/runtime/worktree-clean.js';
import { cleanupAdminWait } from '../src/workflow/runtime/worktrees.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { it, type RunScope } from './setup/state-dir.js';

// Every test drives real Git processes. measured: 0.4-2.6 s per case at a load average of 11 on 4 cores.
vi.setConfig({ testTimeout: 30_000 });

let directory: string, repo: string, stateDir: string, started: string, gate: string;
let runs: RunScope;
const real = new NodeProcessRunner();
const git = new WorktreeGit(real);
const command = (...args: string[]) => git.text(repo, args, testInvocation());

it.beforeEach(async ({ stateDir: root, runs: scope }) => {
  runs = scope;
  directory = await realpath(root);
  repo = join(directory, 'repo');
  stateDir = join(directory, 'runs');
  started = join(directory, 'started');
  gate = join(directory, 'gate');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, '.gitattributes'), 'file.txt filter=hold\n');
  await writeFile(join(repo, 'file.txt'), 'base\n');
  await command('add', '--all');
  await command('commit', '-qm', 'base');
  // Every checkout stops at file.txt until the gate exists, for ten minutes at most.
  await command(
    'config',
    'filter.hold.smudge',
    `touch '${started}'; i=0; while [ ! -e '${gate}' ] && [ $i -lt 6000 ]; do sleep 0.1; i=$((i+1)); done; cat`,
  );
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
  runId: 'killed',
  cwd: repo,
  stateDir,
  harness,
  processRunner: real,
  worktrees: { root: join(directory, 'caches'), ...worktrees },
});
const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({
    name: 'killed',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: body,
  });
const isolated = workflow(async (ctx) => {
  await ctx.claude.text('edit', { prompt: 'edit', worktree: true });
  return null;
});
const handle = workflow(async (ctx) => {
  const tree = await ctx.worktree('tree');
  return (await ctx.exec('read', ['cat', 'file.txt'], { worktree: tree })).stdout;
});

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const clean = (runId = 'killed') => cleanWorktrees({ runId, stateDir }, real);
/** The saved caches of a run. */
const caches = async (runId = 'killed') =>
  Object.values((await readRun({ runId, stateDir, cwd: repo })).worktrees?.caches ?? {});
/** The registration's own directory, which Git names after the checkout's. */
const metadata = (path: string) => join(repo, '.git', 'worktrees', basename(path));
const lockReason = async (path: string) =>
  (await readFile(join(metadata(path), 'locked'), 'utf8')).trimEnd();
/** The registered worktrees besides the repository itself. */
async function registered(): Promise<string[]> {
  const listing = await command('worktree', 'list', '--porcelain');
  return [...listing.matchAll(/^worktree (.*)$/gmu)].map(([, path = '']) => path).slice(1);
}

/** A runner that SIGKILLs the process group of its first `git worktree add` during the checkout. */
function killing(): ProcessRunner {
  let armed = true;
  return {
    run(request, invocation) {
      const adds =
        Array.isArray(request.command) &&
        request.command.includes('worktree') &&
        request.command.includes('add');
      if (!armed || !adds) return real.run(request, invocation);
      armed = false;
      return real.run(request, {
        ...invocation,
        async trackProcess(child) {
          const lease = await invocation.trackProcess(child);
          void vi
            .waitFor(() => access(started), { timeout: 20_000, interval: 20 })
            .then(() => process.kill(-child.pid, 'SIGKILL'));
          return lease;
        },
      });
    },
  };
}

/** Run `definition` until its first checkout is killed, and return the path that this left. */
async function killedCheckout(definition: ReturnType<typeof workflow>): Promise<string> {
  await expect(
    runs.run(definition, { ...options(), processRunner: killing(), input: null }),
  ).rejects.toThrow('Git worktree failed');
  await writeFile(gate, '');
  const [cache, ...more] = await caches();
  if (!cache || more.length) throw new Error('Expected one cache.');
  expect(cache.state).toBe('planned');
  expect(await lockReason(cache.path)).toBe('initializing');
  await expect(command('worktree', 'remove', '--force', cache.path)).rejects.toThrow(
    'initializing',
  );
  return cache.path;
}

/** What Git leaves when it is killed at another moment, made from what a kill in the checkout left. */
const moments: readonly { at: string; rewind: (path: string) => Promise<void> }[] = [
  { at: 'during the checkout', rewind: () => Promise.resolve() },
  {
    at: 'before a cleanup that was stopped after it deleted the directory',
    rewind: (path) => rm(path, { recursive: true }),
  },
  { at: 'before it wrote commondir', rewind: rewindToHead },
  {
    at: 'while it wrote the .git file',
    async rewind(path) {
      await rewindToHead(path);
      await rm(join(metadata(path), 'HEAD'));
      await writeFile(join(path, '.git'), '');
    },
  },
  {
    at: 'before it wrote the .git file',
    async rewind(path) {
      await rewindToHead(path);
      await rm(join(metadata(path), 'HEAD'));
      await rm(join(path, '.git'));
    },
  },
  {
    at: 'before it wrote gitdir',
    async rewind(path) {
      await rewindToHead(path);
      await rm(join(metadata(path), 'HEAD'));
      await rm(join(metadata(path), 'gitdir'));
      await rm(join(path, '.git'));
      expect(await registered()).toEqual([]);
    },
  },
  // On a cancellation or at its time limit, Git deletes the registration before the files, in
  // directory order, and is killed one second later.
  { at: 'while it removed its unfinished checkout', rewind: loseBoth },
  { at: 'before it removed the .git file', rewind: loseMetadata },
];
async function loseMetadata(path: string): Promise<void> {
  await rm(metadata(path), { recursive: true });
  expect(await readdir(path)).toContain('.git');
}
async function loseBoth(path: string): Promise<void> {
  await loseMetadata(path);
  await rm(join(path, '.git'));
  expect(await readdir(path)).not.toEqual([]);
}
async function rewindToHead(path: string): Promise<void> {
  for (const name of await readdir(path))
    if (name !== '.git') await rm(join(path, name), { recursive: true });
  for (const name of await readdir(metadata(path)))
    if (!['HEAD', 'gitdir', 'locked'].includes(name))
      await rm(join(metadata(path), name), { recursive: true });
  await writeFile(join(metadata(path), 'HEAD'), `${'0'.repeat(40)}\n`);
}

/** A kill while Git writes commondir, which makes every Git worktree command fail. */
async function emptyCommondir(path: string): Promise<void> {
  await rewindToHead(path);
  await writeFile(join(metadata(path), 'commondir'), '');
  await expect(registered()).rejects.toThrow('commondir');
}

it.for([...moments, { at: 'while it wrote commondir', rewind: emptyCommondir }])(
  'cleans a checkout whose git worktree add was killed $at',
  async ({ rewind }) => {
    const path = await killedCheckout(isolated);
    await rewind(path);
    expect(await clean()).toMatchObject({ directories: [path], warnings: [] });
    expect(await exists(path)).toBe(false);
    expect(await registered()).toEqual([]);
  },
);

it.for(moments)('creates a handle again after its add was killed $at', async ({ rewind }) => {
  const path = await killedCheckout(handle);
  await rewind(path);
  const { output, worktreeWarnings } = await runs.run(handle, {
    ...options({ keep: 'all' }),
    resume: true,
  });
  expect(output).toBe('base\n');
  expect(worktreeWarnings).toBeUndefined();
  expect(await registered()).toEqual([path]);
  expect(await command('worktree', 'list', '--porcelain')).not.toContain('locked');
});

it('creates a handle again after the empty commondir of its killed add was repaired', async () => {
  const path = await killedCheckout(handle);
  await emptyCommondir(path);
  const { output, worktreeWarnings } = await runs.run(handle, { ...options(), resume: true });
  expect(output).toBe('base\n');
  expect(worktreeWarnings).toEqual([expect.stringContaining('Repaired interrupted')]);
  expect(await registered()).toEqual([]);
});

it('repairs an empty commondir before it removes the other checkouts of the run', async () => {
  let tail = true;
  const definition = workflow(async (ctx) => {
    await ctx.claude.text('first', { prompt: 'edit', worktree: true });
    if (tail) throw new Error('tail');
    await ctx.claude.text('second', { prompt: 'edit', worktree: true });
    return null;
  });
  const settings = options({ keep: 'all' });
  await writeFile(gate, '');
  await expect(runs.run(definition, { ...settings, input: null })).rejects.toThrow('tail');
  await rm(gate);
  await rm(started);
  tail = false;
  await expect(
    runs.run(definition, { ...settings, processRunner: killing(), resume: true }),
  ).rejects.toThrow('Git worktree failed');
  // The ledger orders caches by digest, so either can come first.
  const saved = await caches();
  expect(saved.map(({ stepId, state }) => [stepId, state]).sort()).toEqual([
    ['first', 'ready'],
    ['second', 'planned'],
  ]);
  const killed = saved.find(({ stepId }) => stepId === 'second')?.path ?? '';
  await emptyCommondir(killed);
  expect(await clean()).toMatchObject({ directories: saved.map(({ path }) => path), warnings: [] });
  expect(await registered()).toEqual([]);
  expect((await readRun({ runId: 'killed', stateDir, cwd: repo })).worktreeWarnings).toEqual([
    `Repaired interrupted Git worktree registration: ${killed}`,
  ]);
});

it('does not repair an empty commondir whose registration names another checkout', async () => {
  const path = await killedCheckout(isolated);
  await emptyCommondir(path);
  await writeFile(join(metadata(path), 'gitdir'), `${join(directory, 'other', '.git')}\n`);
  expect(await clean()).toMatchObject({
    directories: [],
    warnings: [expect.stringContaining('commondir')],
  });
  expect(await readFile(join(metadata(path), 'commondir'), 'utf8')).toBe('');
  expect(await exists(join(path, '.git'))).toBe(true);
});

it('creates a handle again after a clean of the checkout that Git was removing', async () => {
  const path = await killedCheckout(handle);
  await loseMetadata(path);
  expect(await clean()).toMatchObject({ directories: [path], warnings: [] });
  expect(await exists(path)).toBe(false);
  expect((await runs.run(handle, { ...options(), resume: true })).output).toBe('base\n');
});

it.for<{ what: string; relink: (path: string) => Promise<void> }>([
  {
    what: 'whose registration names another checkout',
    relink: (path) =>
      writeFile(join(metadata(path), 'gitdir'), `${join(directory, 'other', '.git')}\n`),
  },
  {
    what: 'linked to a missing registration of another repository',
    async relink(path) {
      await rm(metadata(path), { recursive: true });
      await writeFile(
        join(path, '.git'),
        `gitdir: ${join(directory, 'other', '.git', 'worktrees', basename(path))}\n`,
      );
    },
  },
  {
    what: 'with a .git file that is no link',
    async relink(path) {
      await rm(metadata(path), { recursive: true });
      await writeFile(join(path, '.git'), 'junk\n');
    },
  },
])('keeps an unregistered killed checkout $what', async ({ relink }) => {
  const path = await killedCheckout(isolated);
  await relink(path);
  const files = await readdir(path);
  expect(await clean()).toMatchObject({
    directories: [],
    warnings: [expect.stringContaining('Unregistered directory exists')],
  });
  expect(await readdir(path)).toEqual(files);
});

it('keeps a complete checkout that lost its registration and its .git file', async () => {
  await writeFile(gate, '');
  await runs.run(isolated, { ...options({ keep: 'all' }), input: null });
  const [cache] = await caches();
  const path = cache?.path ?? '';
  await rm(metadata(path), { recursive: true });
  await rm(join(path, '.git'));
  expect(await clean()).toMatchObject({
    directories: [],
    warnings: [expect.stringContaining('Unregistered directory exists')],
  });
  expect(await readFile(join(path, 'file.txt'), 'utf8')).toBe('edit');
});

it.for([
  { what: 'checkout', rewind: () => Promise.resolve() },
  { what: 'checkout without its registration', rewind: loseMetadata },
])('removes a killed $what when the resumed run completes', async ({ rewind }) => {
  const path = await killedCheckout(isolated);
  await rewind(path);
  const { worktreeWarnings } = await runs.run(isolated, { ...options(), resume: true });
  expect(worktreeWarnings).toBeUndefined();
  const saved = await caches();
  expect(saved.map(({ state }) => state)).toEqual(['removed', 'removed']);
  expect(saved.find(({ attempt }) => attempt === 1)?.path).toBe(path);
  expect(await exists(path)).toBe(false);
  expect(await registered()).toEqual([]);
});

it('cleans a handle whose checkout was killed when a later execution created it again', async () => {
  let tail = true;
  const definition = workflow(async (ctx) => {
    const tree = await ctx.worktree('tree');
    if (tail) throw new Error('tail');
    await ctx.exec('read', ['cat', 'file.txt'], { worktree: tree });
    return null;
  });
  await writeFile(gate, '');
  await expect(runs.run(definition, { ...options(), input: null })).rejects.toThrow('tail');
  expect(await caches()).toMatchObject([{ state: 'removed' }]);
  await rm(gate);
  await rm(started);
  tail = false;
  await expect(
    runs.run(definition, { ...options(), processRunner: killing(), resume: true }),
  ).rejects.toThrow('Git worktree failed');
  const [cache] = await caches();
  expect(cache).toMatchObject({ state: 'planned' });
  expect(await registered()).toEqual([cache?.path]);
  expect(await clean()).toMatchObject({ directories: [cache?.path], warnings: [] });
  expect(await registered()).toEqual([]);
});

it.for(['mine', 'initializing the disk', ''])(
  'completes a killed checkout that the user locked with reason %j, and keeps it',
  async (reason) => {
    const path = await killedCheckout(handle);
    await command('worktree', 'unlock', path);
    await command('worktree', 'lock', ...(reason ? ['--reason', reason] : []), path);
    // Git was killed while it wrote the index, so its own lock is there too. That one is deleted.
    expect(await runs.run(handle, { ...options(), resume: true })).toMatchObject({
      status: 'completed',
    });
    expect(await clean()).toMatchObject({
      directories: [],
      warnings: [expect.stringContaining('cannot remove a locked working tree')],
    });
    expect(await exists(join(path, 'file.txt'))).toBe(true);
    expect(await lockReason(path)).toBe(reason);
    expect(await registered()).toEqual([path]);
  },
);

it('keeps a complete checkout that the user locked with the reason Git uses', async () => {
  await writeFile(gate, '');
  await runs.run(isolated, { ...options({ keep: 'all' }), input: null });
  const [cache] = await caches();
  const path = cache?.path ?? '';
  await command('worktree', 'lock', '--reason', 'initializing', path);
  expect(await clean()).toMatchObject({
    directories: [],
    warnings: [expect.stringContaining('cannot remove a locked working tree')],
  });
  expect(await exists(join(path, 'file.txt'))).toBe(true);
});

/**
 * Leave this suite's run with a killed checkout, and start the `live` run in a process of its own,
 * whose `git worktree add` then runs until the gate opens.
 */
async function killedAndLive() {
  const killed = await killedCheckout(isolated);
  await rm(gate);
  await rm(started);
  const owner = runs.child(
    fork(
      fileURLToPath(new URL('./worktree-killed-add-child.mjs', import.meta.url)),
      [stateDir, repo, join(directory, 'caches')],
      {
        execArgv: ['--import', 'tsx'],
        stdio: 'ignore',
        signal: runs.signal,
        killSignal: 'SIGKILL',
      },
    ),
  );
  const exited = new Promise((resolve) => owner.once('exit', resolve));
  const processes = join(stateDir, 'live', 'lock', 'processes');
  const add = await vi.waitFor(
    async () => {
      await access(started);
      const [file = 'none'] = await readdir(processes);
      return z
        .object({ pid: z.number(), pgid: z.number() })
        .parse(JSON.parse(await readFile(join(processes, file), 'utf8')));
    },
    { timeout: 20_000, interval: 50 },
  );
  const [cache] = await caches('live');
  if (!cache) throw new Error('Expected the cache of the live run.');
  const { path } = cache;
  const files = async () => [await readdir(path), await readdir(metadata(path))];
  const before = await files();
  return {
    killed,
    owner,
    exited,
    add,
    path,
    /** Check that Git still runs and that nothing touched what it has written so far. */
    async untouched() {
      expect(groupState(add)).toBe('alive');
      expect(await lockReason(path)).toBe('initializing');
      expect(await files()).toEqual(before);
    },
  };
}

it('waits for the live git worktree add of another run', async () => {
  const live = await killedAndLive();
  const wait = cleanupAdminWait.ms;
  cleanupAdminWait.ms = 300;
  try {
    expect(await clean()).toMatchObject({
      directories: [],
      warnings: [expect.stringContaining('Timed out waiting for the worktree administration')],
    });
  } finally {
    cleanupAdminWait.ms = wait;
  }
  await live.untouched();
  await writeFile(gate, '');
  expect(await clean()).toMatchObject({ directories: [live.killed], warnings: [] });
  expect(await live.exited).toBe(0);
  expect((await readRun({ runId: 'live', stateDir, cwd: repo })).output).toBe('base\n');
  expect(await registered()).toEqual([live.path]);
});

it('leaves the live git worktree add of another run whose owner was killed', async () => {
  const live = await killedAndLive();
  try {
    live.owner.kill('SIGKILL');
    await live.exited;
    // The dead owner's administration lock is free, and the registration looks like a killed one.
    expect(await clean()).toMatchObject({ directories: [live.killed], warnings: [] });
    await live.untouched();
    // Not even its own run removes it while Git runs.
    await expect(clean('live')).rejects.toMatchObject({ code: 'run.orphans' });
    await live.untouched();
  } finally {
    process.kill(-live.add.pgid, 'SIGKILL');
  }
  await vi.waitFor(() => {
    expect(groupState(live.add)).toBe('dead');
  });
  expect(await clean('live')).toMatchObject({ directories: [live.path], warnings: [] });
  expect(await registered()).toEqual([]);
});
