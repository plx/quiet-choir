// `worktree: true | { base }` on `ctx.exec`, `ctx.exec.json` and `ctx.step` gives each attempt a fresh
// checkout and throws its changes away (#772), so a workflow needs no handle per probe (#795).
import { access, appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import {
  ConfigurationError,
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  z,
  type RunOptions,
  type WorkflowContext,
  type WorktreePolicy,
} from '../src/index.js';
import { formatRunSummary } from '../src/cli/inspection-view.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import { assertClean } from '../src/std/exec.js';
import { digest } from '../src/workflow/runtime/json.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { it } from './setup/state-dir.js';

// Every test drives real Git processes. measured: 0.2-1.8 s per case at a load average of 10 on 4 cores.
vi.setConfig({ testTimeout: 15_000 });

let directory: string, repo: string, base: string;
const real = new NodeProcessRunner();
const git = new WorktreeGit(real);
const command = (...args: string[]) => git.text(repo, args, testInvocation());
const commit = async (message: string) => {
  await command('add', '--all');
  await command('commit', '-qm', message);
  return command('rev-parse', 'HEAD');
};

it.beforeEach(async ({ cwd }) => {
  directory = cwd;
  repo = join(directory, 'repo');
  await mkdir(join(repo, 'pkg'), { recursive: true });
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, 'file.txt'), 'base\n');
  await writeFile(join(repo, 'pkg', 'lib.txt'), 'lib\n');
  base = await commit('base');
});

const options = (worktrees: WorktreePolicy = {}): Omit<RunOptions, 'input'> => ({
  runId: 'probes',
  cwd: repo,
  stateDir: join(directory, 'state'),
  processRunner: real,
  worktrees: { root: join(directory, 'caches'), ...worktrees },
});
const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({ name: 'probes', version: '1', input: z.null(), output: z.unknown(), run: body });
const saved = () => readRun({ stateDir: join(directory, 'state'), runId: 'probes' });
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
/** The checkouts that are still on disk, by step and attempt. */
async function leftovers(): Promise<string[]> {
  const { worktrees } = await saved();
  const found = [];
  for (const cache of Object.values(worktrees?.caches ?? {}))
    if (await exists(cache.path)) found.push(`${cache.stepId}#${String(cache.attempt)}`);
  return found.sort();
}
const snapshots = async () =>
  (await command('for-each-ref', '--format=%(objectname)', 'refs/quiet-choir'))
    .split('\n')
    .filter((oid) => oid !== '' && oid !== base);

/** Appends to a tracked file, adds a file, and prints the tracked file's former text as JSON. */
const probe = [
  process.execPath,
  '-e',
  `const fs = require('node:fs');
   process.stdout.write(JSON.stringify(fs.readdirSync('.').sort().concat(fs.readFileSync('file.txt', 'utf8'))));
   fs.appendFileSync('file.txt', 'written');
   fs.writeFileSync('added.txt', 'added');`,
] as const;
const clean = ['.git', 'file.txt', 'pkg', 'base\n'];

it('gives a command, a JSON command and a step a fresh checkout and throws their changes away', async ({
  runs,
}) => {
  await writeFile(join(repo, 'file.txt'), 'newer\n');
  await commit('newer');
  const Names = z.array(z.string());
  const { output } = await runs.run(
    workflow(async (ctx) => {
      const from = { base: { commit: base } };
      const plain = await ctx.exec('plain', probe, { worktree: from, overflow: 'fail' });
      const left = [await leftovers()];
      const parsed = await ctx.exec.json('parsed', probe, { worktree: from, schema: Names });
      left.push(await leftovers());
      const step = await ctx.step('step', {
        worktree: from,
        input: null,
        schema: Names,
        async run({ cwd }) {
          const names = (await readdir(cwd)).sort();
          await appendFile(join(cwd, 'file.txt'), 'written');
          await writeFile(join(cwd, 'added.txt'), 'added');
          return names;
        },
      });
      left.push(await leftovers());
      const head = await ctx.exec('head', ['cat', 'file.txt'], { worktree: true });
      return { plain: JSON.parse(plain.stdout) as unknown, parsed, step, head: head.stdout, left };
    }),
    { ...options(), input: null },
  );
  expect(output).toEqual({
    plain: clean,
    parsed: clean,
    step: clean.slice(0, -1),
    head: 'newer\n',
    // Each checkout is gone before the next line of the body runs.
    left: [[], [], []],
  });
  expect(await command('status', '--porcelain')).toBe('');
  // No snapshot commit was made: every pin is a base.
  expect(await snapshots()).toEqual([await command('rev-parse', 'HEAD')]);
  // One pin for the three effects that start from `base`, and one for the one that starts from HEAD.
  const pins = await command('for-each-ref', '--format=%(refname)', 'refs/quiet-choir');
  expect(pins.split('\n')).toHaveLength(2);
  const { steps, worktrees } = await saved();
  for (const id of ['plain', 'parsed', 'step'])
    expect(steps[id]?.worktree).toMatchObject({
      base,
      handleId: null,
      commit: null,
      ref: null,
      files: [],
    });
  expect(worktrees?.handles).toEqual({});
  const { summary } = await inspectRun(options());
  expect(formatRunSummary(summary)).toContain(
    `Worktree plain: base ${base}, changes not captured; removed `,
  );
});

it('says that a kept checkout of a failed command holds changes that were not captured', async ({
  runs,
}) => {
  await expect(
    runs.run(
      workflow((ctx) =>
        ctx.exec('red', { shell: 'echo more >> file.txt; exit 3' }, { worktree: true }),
      ),
      { ...options(), input: null },
    ),
  ).rejects.toThrow('Command exited with 3.');
  const path = (await saved()).steps['red']?.worktree?.path ?? '';
  expect(await readFile(join(path, 'file.txt'), 'utf8')).toBe('base\nmore\n');
  const { summary } = await inspectRun(options());
  expect(formatRunSummary(summary)).toContain(
    `Worktree red: base ${base}, changes not captured; present ${path}`,
  );
});

it('retries in a new checkout, runs setup in each, and keeps the pinned base on resume', async ({
  runs,
}) => {
  const setups: { stepId: string; attempt: number; base: string; inside: boolean }[] = [];
  let fail = true;
  const definition = workflow(async (ctx) => {
    const retry = { maxAttempts: 2, delayMs: 0 };
    // Fails when it sees the marker of an earlier attempt; otherwise only its first attempt fails.
    const script = `test ! -e marker || exit 9; touch marker; cat setup.txt lib.txt; test "$QUIET_CHOIR_ATTEMPT" != 1`;
    const test = await ctx.exec(
      'test',
      { shell: script },
      { worktree: true, cwd: 'pkg', retry, okExitCodes: [0] },
    );
    const step = await ctx.step('step', {
      worktree: true,
      input: null,
      schema: z.string(),
      retry,
      async run({ cwd, attempt, exec }) {
        if (await exists(join(cwd, 'marker'))) throw new Error('saw an earlier attempt');
        await writeFile(join(cwd, 'marker'), '');
        if (attempt === 1 || fail) throw new Error('step failed');
        return (await exec(['git', 'rev-parse', 'HEAD'], { overflow: 'fail' })).stdout.trim();
      },
    });
    return { test: test.stdout, step };
  });
  const run = options({
    setup: async ({ cwd, path, stepId, attempt, base: start }) => {
      await writeFile(join(cwd, 'setup.txt'), 'setup ');
      setups.push({ stepId, attempt, base: start, inside: cwd === join(path, 'pkg') });
    },
  });
  await expect(runs.run(definition, { ...run, input: null })).rejects.toThrow('step failed');
  await writeFile(join(repo, 'file.txt'), 'moved\n');
  await commit('moved');
  fail = false;
  const { output } = await runs.run(definition, { ...run, resume: true });
  expect(output).toEqual({ test: 'setup lib\n', step: base });
  // setup gets the effect's own directory: the command's `cwd`, or the run's for a step.
  expect(setups).toEqual(
    [
      ['test', 1],
      ['test', 2],
      ['step', 1],
      ['step', 2],
      ['step', 3],
    ].map(([stepId, attempt]) => ({ stepId, attempt, base, inside: stepId === 'test' })),
  );
});

it('runs each probe of a fan-out in one prepared checkout, with no handle and none left behind', async ({
  runs,
}) => {
  const Verdict = z.object({ code: z.number().nullable(), saw: z.string() });
  // The steps wait for each other, so a lock shared by the checkouts would hang the run.
  let running = 0;
  let release = (): void => undefined;
  const together = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { output } = await runs.run(
    workflow(async (ctx) => {
      const verdicts = await ctx.map(
        'probe',
        ['pass', 'fail'],
        { key: (name) => name, concurrency: 2 },
        (name) =>
          ctx.step('run', {
            worktree: { base: { commit: base } },
            input: name,
            schema: Verdict,
            async run({ exec }) {
              if (++running === 2) release();
              await together;
              // The prepare command and the probe share the checkout, as one durable step.
              await exec({ shell: `echo ${name} >> prepared` });
              const result = await exec(
                { shell: `cat prepared; test ${name} = pass` },
                { okExitCodes: 'any', overflow: 'fail' },
              );
              return { code: result.code, saw: result.stdout };
            },
          }),
      );
      const left = await leftovers();
      const red = await ctx.exec('red', ['false'], { worktree: true, onError: 'return' });
      const any = await ctx.exec('any', ['false'], { worktree: true, okExitCodes: 'any' });
      return { verdicts, left, red: red.ok, any: any.code, kept: await leftovers() };
    }),
    { ...options(), input: null },
  );
  expect(output).toEqual({
    verdicts: [
      { code: 0, saw: 'pass\n' },
      { code: 1, saw: 'fail\n' },
    ],
    left: [],
    red: false,
    any: 1,
    // Only a failed attempt keeps its checkout, until the run completes.
    kept: ['red#1'],
  });
  expect(await leftovers()).toEqual([]);
  expect((await saved()).worktrees?.handles).toEqual({});
});

it('keeps the identity of effects on a handle, and names the base of a fresh checkout', async ({
  runs,
}) => {
  await runs.run(
    workflow(async (ctx) => {
      const tree = await ctx.worktree('tree');
      const none = { input: null, schema: z.null(), run: () => null };
      await ctx.exec('exec-handle', ['true'], { worktree: tree });
      await ctx.step('step-handle', { ...none, worktree: tree });
      await ctx.exec('exec-head', ['true'], { worktree: true });
      await ctx.step('step-head', { ...none, worktree: {} });
      await ctx.exec('exec-base', ['true'], { worktree: { base: 'main' } });
      await ctx.step('step-base', { ...none, worktree: { base: 'main' } });
      return null;
    }),
    { ...options(), input: null },
  );
  const { steps, worktrees } = await saved();
  const identity = (id: string) => steps[id]?.identity?.['worktree'];
  const handle = Object.values(worktrees?.handles ?? {})[0]?.handle;
  for (const kind of ['exec', 'step']) {
    expect(identity(`${kind}-handle`)).toBe(digest({ id: handle?.id, base }));
    expect(identity(`${kind}-head`)).toBe(digest({ kind: 'worktree', base: 'HEAD' }));
    expect(identity(`${kind}-base`)).toBe(digest({ kind: 'worktree', base: 'main' }));
  }
});

const expected = 'Expected true, { base } or a ctx.worktree handle';
it.for([
  ['access, which only an agent call takes,', { access: 'read' }, 'Unrecognized key'],
  ['a legacy spelling', 'worktree', expected],
  ['false', false, expected],
] as const)('refuses %s for a command or a step', async ([, worktree, text], { runs }) => {
  for (const [id, body] of [
    ['exec', (ctx: WorkflowContext) => ctx.exec('exec', ['true'], { worktree: worktree as never })],
    [
      'step',
      (ctx: WorkflowContext) =>
        ctx.step('step', {
          worktree: worktree as never,
          input: null,
          schema: z.null(),
          run: () => null,
        }),
    ],
  ] as const)
    await expect(
      runs.run(workflow(body), { ...options(), runId: `invalid-${id}`, input: null }),
    ).rejects.toThrow(text);
});

it('refuses a base that does not resolve before the command or callback runs', async ({ runs }) => {
  const ran = vi.fn(() => null);
  const failure: unknown = await runs
    .run(
      workflow((ctx) =>
        ctx.step('step', {
          worktree: { base: 'missing' },
          input: null,
          schema: z.null(),
          onError: 'return',
          run: ran,
        }),
      ),
      { ...options(), input: null },
    )
    .catch((error: unknown) => error);
  expect((failure as Error).cause).toBeInstanceOf(ConfigurationError);
  expect(ran).not.toHaveBeenCalled();
});

it('refuses a dry-run of an isolated step that no stub replaces, without running its callback', async ({
  runs,
}) => {
  const ran = vi.fn(() => null);
  const failure: unknown = await runs
    .run(
      workflow((ctx) =>
        ctx.step('step', {
          worktree: true,
          input: null,
          schema: z.null(),
          onError: 'return',
          retry: { maxAttempts: 2, delayMs: 0 },
          run: ran,
        }),
      ),
      {
        ...options(),
        input: null,
        rehearsal: {},
        harness: { kind: 'dry-run', invoke: () => Promise.reject(new Error('no agent')) },
      },
    )
    .catch((error: unknown) => error);
  expect((failure as Error).message).toContain('Stub the step with --stub-steps');
  expect((failure as Error).cause).toBeInstanceOf(ConfigurationError);
  expect(ran).not.toHaveBeenCalled();
  expect((await saved()).steps['step']).toMatchObject({ status: 'failed', attempts: 1 });
  expect(await exists(join(directory, 'caches'))).toBe(false);
  expect(await command('for-each-ref', 'refs/quiet-choir')).toBe('');
});

const isolatedLive = { worktree: true, live: true } as const;
it.for<[string, (ctx: WorkflowContext) => Promise<unknown>]>([
  ['ctx.exec', (ctx) => ctx.exec('probe', ['git', 'rev-parse', 'HEAD'], isolatedLive)],
  [
    'ctx.exec.json',
    (ctx) => ctx.exec.json('probe', ['echo', '1'], { ...isolatedLive, schema: z.number() }),
  ],
  [
    'context.exec',
    (ctx) =>
      ctx.step('probe', {
        worktree: true,
        input: null,
        schema: z.unknown(),
        run: ({ exec }) => exec(['git', 'rev-parse', 'HEAD'], { live: true }),
      }),
  ],
  ['std.exec.assertClean', (ctx) => assertClean(ctx, 'probe', isolatedLive)],
])(
  'refuses live: true on a fresh checkout, which a dry run would not have: %s',
  async ([, probe], { runs }) => {
    await expect(runs.run(workflow(probe), { ...options(), input: null })).rejects.toThrow(
      'live: true cannot be combined with worktree',
    );
  },
);
