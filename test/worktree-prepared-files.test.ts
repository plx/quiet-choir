// What `worktrees.setup` puts in a checkout stays out of the captured snapshot, also when an agent
// commits it, forces it in or changes the ignore rules (#913, #924). So does a file that matches
// `worktrees.captureExclude` (#925).
import {
  access,
  appendFile,
  mkdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, vi } from 'vitest';
import {
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  z,
  type Harness,
  type WorkflowContext,
  type WorktreePolicy,
} from '../src/index.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { it, type RunScope } from './setup/state-dir.js';

// Every test drives real Git processes. measured: 0.4-1.5 s per case at a load average of 14 on 4 cores.
vi.setConfig({ testTimeout: 20_000 });

let directory: string, repo: string, base: string, runs: RunScope;
const git = new WorktreeGit(new NodeProcessRunner());
const command = (...args: string[]) => git.text(repo, args, testInvocation());
const files = async (commit: string) =>
  (await command('ls-tree', '-r', '-z', '--name-only', commit)).split('\0').filter(Boolean);
const committed = ['.gitignore', 'a.txt', 'dist/kept.js'];
const secret = 'SECRET=1\n';

it.beforeEach(async ({ stateDir, runs: scope }) => {
  runs = scope;
  directory = await realpath(stateDir);
  repo = join(directory, 'repo');
  await mkdir(join(repo, 'dist'), { recursive: true });
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, '.gitignore'), '*.env\ndist/\nnode_modules/\n');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  await writeFile(join(repo, 'dist', 'kept.js'), 'kept\n');
  await command('add', '--force', '--all');
  await command('commit', '-qm', 'base');
  base = await command('rev-parse', 'HEAD');
});

/** What the agent does in a step's checkout. */
type Work = (cwd: string) => Promise<unknown>;

/** A run whose agent does `work[stepId]`. */
function start(
  body: (ctx: WorkflowContext) => Promise<unknown>,
  work: Record<string, Work>,
  worktrees: WorktreePolicy,
) {
  const harness: Harness = {
    async invoke(request) {
      await work[request.stepId]?.(request.cwd);
      return {
        text: 'done',
        sessionId: null,
        usage: { inputTokens: null, outputTokens: null, costUsd: null },
      };
    },
  };
  const stateDir = join(directory, 'runs');
  const definition = defineWorkflow({
    name: 'prepared',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: body,
  });
  const root = join(directory, 'caches');
  const options = {
    runId: 'prepared',
    cwd: repo,
    stateDir,
    harness,
    processRunner: new NodeProcessRunner(),
    worktrees: { root, ...worktrees },
  };
  return {
    run: () => runs.run(definition, { ...options, input: null }),
    /** Resumes with the policy `changed` in place of the first one. */
    resume: (changed = worktrees) =>
      runs.run(definition, { ...options, worktrees: { root, ...changed }, resume: true }),
    caches: async () =>
      Object.values((await readRun({ stateDir, runId: 'prepared' })).worktrees?.caches ?? {}),
  };
}
const call = async (ctx: WorkflowContext) =>
  (await ctx.claude.text('edit', { prompt: 'x', worktree: true })).worktree;
const onHandle =
  (...ids: string[]) =>
  async (ctx: WorkflowContext) => {
    const tree = await ctx.worktree('tree');
    let change;
    for (const id of ids)
      change = (await ctx.claude.text(id, { prompt: 'x', worktree: tree })).worktree;
    return change;
  };
const inGit =
  (...commands: string[][]): Work =>
  async (cwd) => {
    for (const args of commands) await git.run(cwd, args, testInvocation());
  };
const edit: Work = (cwd) => writeFile(join(cwd, 'a.txt'), 'mine\n');
const commitAll = inGit(['add', '--all'], ['commit', '-qm', 'mine']);
const env: WorktreePolicy['setup'] = ({ path }) => writeFile(join(path, '.env'), secret);
const link: WorktreePolicy['setup'] = async ({ path }) => {
  await rm(join(path, 'node_modules'), { force: true });
  await symlink(join(repo, 'dist'), join(path, 'node_modules'));
};
const warning = (names: string, step = 'edit') =>
  `Step ${step} added files that the preparation of its checkout had put there; its snapshot leaves them out: ${names}.`;
/** The snapshot's files, once the change is checked to be one. */
async function snapshot(change: unknown) {
  const parsed = z.looseObject({ base: z.string(), commit: z.string() }).parse(change);
  expect(parsed.base).toBe(base);
  return files(parsed.commit);
}

describe.for([
  ['a per-call checkout', call],
  ['a handle', onHandle('edit')],
] as const)('the snapshot of %s', ([, body]) => {
  it.for([
    ['a linked node_modules that the agent commits', link, commitAll, 'node_modules'],
    [
      'an ignored .env that the agent no longer ignores',
      env,
      (cwd: string) => writeFile(join(cwd, '.gitignore'), '*.js\n'),
      '.env',
    ],
    ['an ignored .env that the agent forces in', env, inGit(['add', '-f', '.env']), '.env'],
    [
      'an ignored .env that the agent commits',
      env,
      inGit(['add', '-f', '.env'], ['commit', '-qm', 'mine']),
      '.env',
    ],
  ] as const)('leaves out %s, also after a resume', async ([, setup, act, name]) => {
    let stop = true;
    const run = start(
      body,
      {
        async edit(cwd) {
          await edit(cwd);
          await act(cwd);
          if (stop) throw new Error('stopped');
        },
      },
      { setup },
    );
    await expect(run.run()).rejects.toThrow('stopped');
    stop = false;
    const { output, warnings } = await run.resume();
    expect(await snapshot(output)).toEqual(committed);
    expect(
      await command('show', `${z.object({ commit: z.string() }).parse(output).commit}:a.txt`),
    ).toBe('mine');
    expect(warnings).toEqual([warning(name)]);
  });
});

it.for([
  ['a per-call checkout', call, ['.gitignore', 'a.txt']],
  ['the next step on a handle', onHandle('edit', 'next'), ['.gitignore', 'a.txt', 'next.txt']],
] as const)(
  'captures the change when the agent ignores what setup created, in %s',
  async ([, body, changed]) => {
    const { output, warnings } = await start(
      body,
      {
        async edit(cwd) {
          await edit(cwd);
          await appendFile(join(cwd, '.gitignore'), 'node_modules\nlib/\né\n');
        },
        next: (cwd) => writeFile(join(cwd, 'next.txt'), 'next\n'),
      },
      {
        async setup(context) {
          await link(context);
          await mkdir(join(context.path, 'lib'), { recursive: true });
          await writeFile(join(context.path, 'lib', 'built.js'), 'built\n');
          // The agent ignores all but the last one, which must not count as the agent's file.
          for (const name of ['é', 'dist.js']) await writeFile(join(context.path, name), 'built\n');
        },
      },
    ).run();
    expect(output).toMatchObject({ files: changed.map((path) => ({ path })) });
    expect(warnings).toBeUndefined();
  },
);

it('captures the change when captureExclude names what Git ignores', async () => {
  const { output } = await start(
    call,
    {
      async edit(cwd) {
        await edit(cwd);
        await writeFile(join(cwd, '.env'), secret);
        await mkdir(join(cwd, 'node_modules'));
        await writeFile(join(cwd, 'node_modules', 'x.js'), 'x\n');
      },
    },
    { captureExclude: ['node_modules/**', '.env'] },
  ).run();
  expect(output).toMatchObject({ files: [{ path: 'a.txt', status: 'modified' }] });
});

it('captures the change when the agent links the directory where setup created a file', async () => {
  const { output, warnings } = await start(
    call,
    {
      async edit(cwd) {
        await rename(join(cwd, 'dist'), join(cwd, 'out'));
        await symlink('out', join(cwd, 'dist'));
      },
    },
    {
      async setup({ path }) {
        await writeFile(join(path, '.gitignore'), '');
        await writeFile(join(path, 'dist', 'built.js'), 'built\n');
      },
    },
  ).run();
  expect(await snapshot(output)).toEqual([
    '.gitignore',
    'a.txt',
    'dist',
    'out/built.js',
    'out/kept.js',
  ]);
  expect(warnings).toBeUndefined();
});

it('captures tracked edits as before, also beside prepared files', async () => {
  const { output, warnings } = await start(
    call,
    {
      async edit(cwd) {
        await edit(cwd);
        await writeFile(join(cwd, 'dist', 'kept.js'), 'mine\n');
        await writeFile(join(cwd, 'new.txt'), 'new\n');
        await rm(join(cwd, '.env'));
      },
    },
    {
      async setup({ path }) {
        await writeFile(join(path, '.env'), secret);
        await writeFile(join(path, 'dist', 'built.js'), 'built\n');
      },
    },
  ).run();
  expect(output).toMatchObject({
    files: [
      { path: 'a.txt', status: 'modified' },
      { path: 'dist/kept.js', status: 'modified' },
      { path: 'new.txt', status: 'added' },
    ],
  });
  expect(warnings).toBeUndefined();
});

it('returns an unchanged change when the agent only committed prepared files', async () => {
  const { output, warnings } = await start(call, { edit: commitAll }, { setup: link }).run();
  expect(output).toEqual({ base, commit: null, ref: null, files: [] });
  expect(warnings).toEqual([warning('node_modules')]);
});

it('does not count prepared files against a read-only call', async () => {
  const { output, warnings } = await start(
    async (ctx) =>
      (await ctx.claude.text('edit', { prompt: 'x', worktree: { access: 'read' } })).worktree,
    { edit: inGit(['add', '-f', '.env'], ['commit', '-qm', 'mine']) },
    { setup: env },
  ).run();
  expect(output).toEqual({ base, commit: null, ref: null, files: [] });
  expect(warnings).toBeUndefined();
});

it('keeps the committed files of a directory that setup replaced', async () => {
  const { output, warnings } = await start(
    call,
    { edit: commitAll },
    {
      async setup({ path }) {
        await rm(join(path, 'dist'), { recursive: true });
        await symlink(join(repo, 'dist'), join(path, 'dist'));
      },
    },
  ).run();
  expect(output).toEqual({ base, commit: null, ref: null, files: [] });
  expect(warnings).toEqual([warning('dist')]);
});

it('leaves out names with special characters, and counts them after the tenth', async () => {
  const names = ['*.env', '-x.env', ':(top)x.env', 'a "b".env', 'line\nbreak.env', 'é.env'];
  const more = Array.from({ length: 300 }, (_, index) => `n${String(index).padStart(3, '0')}.env`);
  const { output, warnings } = await start(
    call,
    { edit: (cwd) => edit(cwd).then(() => writeFile(join(cwd, '.gitignore'), '')) },
    {
      async setup({ path }) {
        for (const name of [...names, ...more]) await writeFile(join(path, name), secret);
      },
    },
  ).run();
  expect(await snapshot(output)).toEqual(committed);
  const listed = '*.env, -x.env, :(top)x.env, a "b".env, line\nbreak.env';
  expect(warnings).toEqual([
    warning(`${listed}, n000.env, n001.env, n002.env, n003.env, n004.env, and 296 more`),
  ]);
});

// macOS refuses such a name.
describe.skipIf(process.platform !== 'linux')('a prepared file whose name is not UTF-8', () => {
  const setup: WorktreePolicy['setup'] = ({ path }) =>
    writeFile(Buffer.concat([Buffer.from(`${path}/caf`), Buffer.of(0xe9)]), secret);

  it.for([
    ['the agent commits it', commitAll],
    ['Git does not ignore it', edit],
  ] as const)('fails the step when %s', async ([, work]) => {
    await expect(start(call, { edit: work }, { setup }).run()).rejects.toThrow(
      'Cannot leave files that prepared the checkout out of the snapshot, because their names are not valid UTF-8: caf\uFFFD.',
    );
  });

  it('does no harm while Git ignores it', async () => {
    await writeFile(join(repo, '.gitignore'), 'caf*\n');
    await command('commit', '-qam', 'ignore');
    const { output } = await start(call, { edit }, { setup }).run();
    expect(output).toMatchObject({ files: [{ path: 'a.txt', status: 'modified' }] });
  });
});

it('tells prepared files on a handle from those that an earlier step left, also after a resume', async () => {
  let stop = true;
  const run = start(
    onHandle('build', 'gate', 'track'),
    {
      async build(cwd) {
        await mkdir(join(cwd, 'dist', 'web'));
        await writeFile(join(cwd, 'dist', 'web', 'x.js'), 'built\n');
        await edit(cwd);
      },
      gate: () => (stop ? Promise.reject(new Error('gate')) : Promise.resolve()),
      track: inGit(['add', '-f', '.env', 'dist'], ['commit', '-qm', 'mine']),
    },
    {
      keep: 'all',
      // Only the first preparation makes the file. It is ignored, so it stays for later steps.
      setup: async ({ path, stepId }) => {
        if (stepId === 'tree') await writeFile(join(path, '.env'), secret);
      },
    },
  );
  await expect(run.run()).rejects.toThrow('gate');
  expect(await run.caches()).toMatchObject([{ preparedPaths: ['.env'] }]);
  stop = false;
  const { output, warnings } = await run.resume();
  expect(await snapshot(output)).toEqual([...committed, 'dist/web/x.js']);
  expect(warnings).toEqual([warning('.env', 'track')]);
});

it('still leaves them out on a handle that a changed setup no longer prepares', async () => {
  let stop = true;
  const run = start(
    onHandle('first', 'track'),
    {
      track: async (cwd) => {
        if (stop) throw new Error('stopped');
        await inGit(['add', '-f', '.env'])(cwd);
      },
    },
    { keep: 'all', setup: env },
  );
  await expect(run.run()).rejects.toThrow('stopped');
  stop = false;
  const { output, warnings } = await run.resume({ keep: 'all', setup: () => undefined });
  expect(output).toEqual({ base, commit: null, ref: null, files: [] });
  expect(warnings).toEqual([warning('.env', 'track')]);
});

it('still leaves them out when Git names them differently after a change of the ignore rules', async () => {
  const { output, warnings } = await start(
    onHandle('rules', 'track'),
    {
      rules: (cwd) => writeFile(join(cwd, '.gitignore'), 'config/\nnode_modules/*.js\n'),
      track: inGit(['add', '-f', 'config', 'node_modules'], ['commit', '-qm', 'mine']),
    },
    {
      // Named `config/prod.env` and `node_modules` at first.
      async setup({ path, stepId }) {
        if (stepId !== 'tree') return;
        for (const file of ['config/prod.env', 'node_modules/x.js']) {
          await mkdir(join(path, dirname(file)));
          await writeFile(join(path, file), secret);
        }
      },
    },
  ).run();
  expect(await snapshot(output)).toEqual(committed);
  expect(warnings).toEqual([warning('config, node_modules/x.js', 'track')]);
});

it('counts everything in the checkout as prepared after an interrupted setup', async () => {
  let interrupted = false;
  const { output, warnings } = await start(
    async (ctx) => {
      const tree = await ctx.worktree('tree');
      const retry = { maxAttempts: 2, delayMs: 0 };
      return (await ctx.claude.text('edit', { prompt: 'x', worktree: tree, retry })).worktree;
    },
    { edit: (cwd) => edit(cwd).then(() => inGit(['add', '-f', 'late.env'])(cwd)) },
    {
      async setup({ path, stepId }) {
        if (stepId !== 'edit' || interrupted) return;
        interrupted = true;
        await writeFile(join(path, 'late.env'), secret);
        throw new Error('interrupted');
      },
    },
  ).run();
  expect(await snapshot(output)).toEqual(committed);
  expect(warnings).toEqual([warning('late.env')]);
});

it.for([
  ['the first preparation', 'tree'],
  ['the preparation of a step', 'edit'],
] as const)(
  'counts everything as prepared when the resume has no setup after a failure in %s',
  async ([, failing]) => {
    const run = start(
      onHandle('edit'),
      { edit: (cwd) => edit(cwd).then(() => inGit(['add', '-f', '.env'])(cwd)) },
      {
        async setup({ path, stepId }) {
          await writeFile(join(path, '.env'), secret);
          if (stepId === failing) throw new Error('npm ci failed');
        },
      },
    );
    await expect(run.run()).rejects.toThrow('npm ci failed');
    expect((await run.caches())[0]).not.toHaveProperty('preparedPaths');
    const { output, warnings } = await run.resume({});
    expect(await snapshot(output)).toEqual(committed);
    expect(warnings).toEqual([warning('.env')]);
  },
);

it('still leaves them out when the resume has no setup after a completed one', async () => {
  let stop = true;
  const run = start(
    onHandle('build', 'track'),
    {
      build: (cwd) => writeFile(join(cwd, 'dist', 'built.js'), 'built\n'),
      async track(cwd) {
        if (stop) throw new Error('stopped');
        await inGit(['add', '-f', '.env', 'dist'])(cwd);
      },
    },
    { setup: env },
  );
  await expect(run.run()).rejects.toThrow('stopped');
  stop = false;
  const { output, warnings } = await run.resume({});
  expect(await snapshot(output)).toEqual([...committed, 'dist/built.js'].sort());
  expect(warnings).toEqual([warning('.env', 'track')]);
});

it('tells them from earlier build output when only the resume has a setup', async () => {
  let stop = true;
  const run = start(
    onHandle('build', 'track'),
    {
      build: (cwd) => writeFile(join(cwd, 'dist', 'built.js'), 'built\n'),
      async track(cwd) {
        if (stop) throw new Error('stopped');
        await inGit(['add', '-f', '.env', 'dist'])(cwd);
      },
    },
    {},
  );
  await expect(run.run()).rejects.toThrow('stopped');
  expect(await run.caches()).toMatchObject([{ preparedPaths: [] }]);
  stop = false;
  const { output, warnings } = await run.resume({ setup: env });
  expect(await snapshot(output)).toEqual([...committed, 'dist/built.js'].sort());
  expect(warnings).toEqual([warning('.env', 'track')]);
});

it.for([
  [
    'writes an ignored file that',
    '.env',
    (path: string) => writeFile(join(path, '.env'), 'SECRET=2\n'),
  ],
  [
    'replaces an ignored file that',
    '.env',
    async (path: string) => {
      await writeFile(join(path, 'new.env'), secret);
      await rename(join(path, 'new.env'), join(path, '.env'));
    },
  ],
  [
    'adds a file to an ignored directory that',
    'node_modules',
    (path: string) => writeFile(join(path, 'node_modules', '.npmrc'), secret),
  ],
  [
    'writes a file deep in an ignored directory that',
    'node_modules',
    (path: string) => writeFile(join(path, 'node_modules', 'x', 'y.js'), secret),
  ],
] as const)('leaves out what setup made when it %s an earlier step left', async ([, name, act]) => {
  const { output, warnings } = await start(
    onHandle('build', 'track'),
    {
      async build(cwd) {
        await writeFile(join(cwd, '.env'), 'EXAMPLE=1\n');
        await mkdir(join(cwd, 'node_modules', 'x'), { recursive: true });
        await writeFile(join(cwd, 'node_modules', 'x', 'y.js'), 'SAMPLE=1\n');
      },
      track: inGit(['add', '-f', '.env', 'node_modules']),
    },
    { setup: ({ path, stepId }) => (stepId === 'track' ? act(path) : undefined) },
  ).run();
  // The other one is the step's own, so it is captured.
  const other = name === '.env' ? 'node_modules/x/y.js' : '.env';
  expect(await snapshot(output)).toEqual([...committed, other].sort());
  expect(warnings).toEqual([warning(name, 'track')]);
});

it('forgets the names with the checkout, and saves none for a per-call one', async () => {
  const run = start(
    async (ctx) => {
      await call(ctx);
      return onHandle('first')(ctx);
    },
    {
      async first(cwd) {
        await access(join(cwd, '.env'));
      },
    },
    { setup: env },
  );
  await run.run();
  for (const cache of await run.caches()) {
    expect(cache.state).toBe('removed');
    expect(cache).not.toHaveProperty('preparedPaths');
  }
});

describe('a file that matches captureExclude', () => {
  const captureExclude = ['**/*.log', 'dist/**', 'tmp'];
  const makeAll: Work = async (cwd) => {
    await mkdir(join(cwd, 'tmp'));
    for (const file of ['debug.log', 'dist/x.log', 'dist/built.js', 'dist/kept.js', 'tmp/x'])
      await writeFile(join(cwd, file), 'mine\n');
  };
  const forced = inGit(['add', '-f', '--all', '.', 'dist']);

  it.for([
    ['a per-call checkout, staged', call, forced],
    [
      'a per-call checkout, committed',
      call,
      (cwd: string) => forced(cwd).then(() => commitAll(cwd)),
    ],
    [
      'a handle, committed',
      onHandle('edit'),
      (cwd: string) => forced(cwd).then(() => commitAll(cwd)),
    ],
  ] as const)('stays out of the snapshot of %s', async ([, body, act]) => {
    const { output, warnings } = await start(
      body,
      {
        async edit(cwd) {
          await edit(cwd);
          await makeAll(cwd);
          await act(cwd);
        },
      },
      { captureExclude },
    ).run();
    // Among them, the tracked dist/kept.js keeps its content.
    expect(output).toMatchObject({ files: [{ path: 'a.txt', status: 'modified' }] });
    expect(warnings).toBeUndefined();
  });

  it('keeps a tracked file whose deletion or rename the agent commits', async () => {
    const { output } = await start(
      call,
      {
        edit: inGit(
          ['mv', 'a.txt', 'b.txt'],
          ['rm', '-q', 'dist/kept.js'],
          ['commit', '-qm', 'mine'],
        ),
      },
      { captureExclude: ['a.txt', 'dist/**'] },
    ).run();
    expect(output).toMatchObject({ files: [{ path: 'b.txt', status: 'added' }] });
  });

  it.for([
    ['a per-call checkout', call],
    ['a handle', onHandle('edit')],
  ] as const)(
    'does not hide a link that takes the place of its directory, in %s',
    async ([, body]) => {
      const { output } = await start(
        body,
        {
          async edit(cwd) {
            await inGit(['mv', 'dist', 'out'])(cwd);
            await symlink('out', join(cwd, 'dist'));
            await writeFile(join(cwd, '.gitignore'), '');
            await commitAll(cwd);
          },
        },
        { captureExclude: ['dist/**'] },
      ).run();
      expect(await snapshot(output)).toEqual(['.gitignore', 'a.txt', 'dist', 'out/kept.js']);
    },
  );

  it('is not a change of a read-only call that commits it', async () => {
    const { output } = await start(
      async (ctx) =>
        (await ctx.claude.text('edit', { prompt: 'x', worktree: { access: 'read' } })).worktree,
      {
        edit: (cwd) =>
          makeAll(cwd)
            .then(() => forced(cwd))
            .then(() => commitAll(cwd)),
      },
      { captureExclude },
    ).run();
    expect(output).toEqual({ base, commit: null, ref: null, files: [] });
  });
});
