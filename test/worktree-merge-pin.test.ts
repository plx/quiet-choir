// ctx.merge can pin the commit it starts from (`onto`) and publish an earlier result exactly
// (`from`), so that a checkout or a branch gets the tree or the commit that was verified (#768).
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigurationError,
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  runWorkflow,
  z,
  type MergeOptions,
  type MergeResult,
  type MergeStepError,
  type ProcessRunner,
  type RunOptions,
  type Settled,
  type WorkflowContext,
  type WorktreeChange,
} from '../src/index.js';
import { digest } from '../src/workflow/runtime/json.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';

// Every test drives real Git processes. measured: 0.1-1.7 s per case at a load average of 25 on 4 cores.
vi.setConfig({ testTimeout: 15_000 });

let directory: string, repo: string, stateDir: string, base: string, edit: WorktreeChange;
const real = new NodeProcessRunner();
const git = new WorktreeGit(real);
const command = (...args: string[]) => git.text(repo, args, testInvocation());

async function commit(path: string, text = `${path}\n`): Promise<string> {
  await writeFile(join(repo, path), text);
  await command('add', '--all');
  await command('commit', '-qm', path);
  return command('rev-parse', 'HEAD');
}
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'choir-merge-pin-')));
  repo = join(directory, 'repo');
  stateDir = join(directory, 'runs');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  base = await commit('a.txt');
  edit = { base, commit: await commit('edit.txt'), ref: null, files: [] };
  await command('reset', '-q', '--hard', base);
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const options = (runId: string): RunOptions => ({
  runId,
  cwd: repo,
  stateDir,
  processRunner: real,
  worktrees: { root: join(directory, 'caches') },
});
const dry = { kind: 'dry-run', invoke: () => Promise.reject(new Error('no agent call')) } as const;
const tree = (revision: string) => command('rev-parse', `${revision}^{tree}`);

interface Published {
  readonly integrated: MergeResult;
  readonly published: Settled<MergeResult, MergeStepError>;
}
/** The options that publish what `integrate` returned: pinned to its start, or exactly. */
const publications = {
  onto: ({ base }: MergeResult) => {
    assert(base);
    return { changes: [edit], options: { onto: base } };
  },
  from: (result: MergeResult) => ({ changes: [], options: { from: result } }),
} satisfies Record<
  string,
  (result: MergeResult) => { changes: WorktreeChange[]; options: MergeOptions }
>;
const pins = ['onto', 'from'] as const;

/** Integrate onto a run-owned ref, let `between` run, then publish to `target`; `tail` runs last. */
function verifyThenPublish(
  pin: keyof typeof publications,
  target: NonNullable<MergeOptions['target']>,
  between: () => Promise<unknown>,
  tail: () => void = () => undefined,
) {
  return defineWorkflow({
    name: 'verify',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    async run(ctx: WorkflowContext): Promise<Published> {
      const integrated = await ctx.merge('integrate', [edit]);
      await ctx.step('between', {
        input: null,
        schema: z.null(),
        run: async () => {
          await between();
          return null;
        },
      });
      const { changes, options } = publications[pin](integrated);
      const published = await ctx.merge('publish', changes, {
        ...options,
        target,
        onError: 'return',
      });
      tail();
      return { integrated, published };
    },
  });
}

describe.each(pins)('a publication pinned with %s', (pin) => {
  it.each([
    ['the checkout', 'checkout', 'HEAD'],
    ['a branch', { branch: 'release' }, 'refs/heads/release'],
  ] as const)('is refused when %s moved, and replays without Git', async (_name, target, ref) => {
    if (typeof target === 'object') await command('branch', target.branch, base);
    let moved = '';
    let stop = true;
    const workflow = verifyThenPublish(
      pin,
      target,
      async () => {
        moved = await commit('external.txt');
        if (typeof target === 'object') await command('branch', '-f', target.branch, moved);
      },
      () => {
        if (stop) throw new Error('tail');
      },
    );
    await expect(runWorkflow(workflow, { ...options('moved'), input: null })).rejects.toThrow(
      'tail',
    );
    stop = false;
    const run = vi.fn<ProcessRunner['run']>(() => {
      throw new Error('replay must not run Git');
    });
    const resumed = await runWorkflow(workflow, {
      ...options('moved'),
      resume: true,
      processRunner: { run },
    });
    expect(run).not.toHaveBeenCalled();
    const { integrated, published } = resumed.output as unknown as Published;
    expect(integrated.base).toBe(base);
    expect(published).toEqual({
      ok: false,
      error: {
        kind: 'unknown',
        attempts: 1,
        message: `Merge target ${ref} is at ${moved}, not at ${base} as ${pin === 'from' ? 'from.base' : 'onto'} requires.`,
        reason: 'target-moved',
        target: ref,
        expected: base,
        actual: moved,
      },
    });
    expect(await command('rev-parse', ref)).toBe(moved);
  });

  it('gives an unmoved checkout the verified tree', async () => {
    const workflow = verifyThenPublish(pin, 'checkout', () => Promise.resolve());
    const { output } = await runWorkflow(workflow, { ...options('unmoved'), input: null });
    const { integrated, published } = output as unknown as Published;
    assert(published.ok);
    expect(published.value.base).toBe(base);
    const head = await command('rev-parse', 'HEAD');
    expect(head).toBe(published.value.commit);
    expect(await tree(head)).toBe(await tree(integrated.commit));
    // Only `from` publishes the verified commit itself; `onto` integrates again.
    if (pin === 'from') expect(published.value).toEqual({ ...integrated, merged: [] });
    else expect(published.value.merged).toEqual([edit.commit]);
  });

  it('creates a missing branch, and a dry run reports the same result', async () => {
    const workflow = verifyThenPublish(pin, { branch: 'new' }, () => Promise.resolve());
    const preview = await runWorkflow(workflow, {
      ...options('missing'),
      stateDir: join(directory, 'dry'),
      input: null,
      harness: dry,
      rehearsal: {},
    });
    await expect(command('rev-parse', '--verify', '-q', 'refs/heads/new')).rejects.toThrow();
    const { output } = await runWorkflow(workflow, { ...options('missing'), input: null });
    const { published } = output as unknown as Published;
    assert(published.ok);
    expect(await command('rev-parse', 'refs/heads/new')).toBe(published.value.commit);
    const previewed = (preview.output as unknown as Published).published;
    assert(previewed.ok);
    // Commit dates differ between the two runs.
    expect({ ...previewed.value, commit: '' }).toEqual({ ...published.value, commit: '' });
  });

  it('is refused by a dry run just as by the real run', async () => {
    const moved = await commit('external.txt');
    const { changes, options: pinned } = publications[pin]({
      base,
      commit: String(edit.commit),
      merged: [],
      conflicts: [],
    });
    const workflow = defineWorkflow({
      name: 'parity',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      run: (ctx) =>
        ctx.merge('publish', changes, { ...pinned, target: 'checkout', onError: 'return' }),
    });
    const preview = await runWorkflow(workflow, {
      ...options('parity'),
      stateDir: join(directory, 'dry'),
      input: null,
      harness: dry,
      rehearsal: {},
    });
    const outcome = await runWorkflow(workflow, { ...options('parity'), input: null });
    expect(outcome.output).toMatchObject({ ok: false, error: { expected: base, actual: moved } });
    expect(preview.output).toEqual(outcome.output);
  });

  it('stays refused on resume after a dirty checkout hid a moved one', async () => {
    let dirty = true;
    const workflow = defineWorkflow({
      name: 'dirty',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      async run(ctx) {
        const { changes, options: pinned } = publications[pin](
          await ctx.merge('integrate', [edit]),
        );
        if (dirty) await writeFile(join(repo, 'a.txt'), 'mine\n');
        return ctx.merge('publish', changes, { ...pinned, target: 'checkout' });
      },
    });
    await expect(runWorkflow(workflow, { ...options('dirty'), input: null })).rejects.toThrow(
      'Merge target checkout is dirty',
    );
    dirty = false;
    await writeFile(join(repo, 'a.txt'), 'a.txt\n');
    const moved = await commit('external.txt');
    await expect(runWorkflow(workflow, { ...options('dirty'), resume: true })).rejects.toThrow(
      `Merge target HEAD is at ${moved}, not at ${base}`,
    );
    expect(await command('rev-parse', 'HEAD')).toBe(moved);
  });
});

/** Run one merge in a fresh run and return its settled outcome. */
async function merged(
  changes: readonly WorktreeChange[],
  settings: MergeOptions,
  runId = 'merged',
  run: Omit<RunOptions, 'runId'> = {},
): Promise<Settled<MergeResult, MergeStepError>> {
  const workflow = defineWorkflow({
    name: 'merged',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) => ctx.merge('merge', changes, { ...settings, onError: 'return' }),
  });
  const { output } = await runWorkflow(workflow, { ...options(runId), ...run, input: null });
  return output as unknown as Settled<MergeResult, MergeStepError>;
}

it('starts a run-owned integration from onto, whatever HEAD is now', async () => {
  const head = await commit('external.txt');
  const pinned = await merged([edit], { onto: base }, 'pinned');
  assert(pinned.ok);
  expect(pinned.value.base).toBe(base);
  expect(await command('rev-parse', `${pinned.value.commit}^`)).toBe(base);
  const unpinned = await merged([edit], {}, 'unpinned');
  assert(unpinned.ok);
  expect(unpinned.value.base).toBe(head);
  expect(await command('rev-parse', `${unpinned.value.commit}^`)).toBe(head);
});

it('accepts a target that already holds the published result', async () => {
  const integrated = await merged([edit], {}, 'integrate');
  assert(integrated.ok);
  const settings = { from: integrated.value, target: { branch: 'release' } };
  const first = await merged([], settings, 'first');
  expect(await merged([], settings, 'second')).toEqual(first);
  expect(await command('rev-parse', 'refs/heads/release')).toBe(integrated.value.commit);
});

it('refuses a result that is not in the repository, or does not descend from its base, in a dry run too', async () => {
  const target = { branch: 'release' };
  const result = (commit: string, from = base) => ({
    from: { base: from, commit, merged: [], conflicts: [] },
    target,
  });
  const missing = await merged([], result('b'.repeat(40)), 'missing');
  expect(missing).toMatchObject({ ok: false, error: { reason: 'input-unavailable' } });
  // Publishing this one would rewind the branch from the edit to the baseline.
  await command('branch', 'release', String(edit.commit));
  const settings = result(base, String(edit.commit));
  const rewind = await merged([], settings, 'rewind');
  expect(rewind).toMatchObject({
    ok: false,
    error: { reason: 'publish-refused', target: 'refs/heads/release' },
  });
  const rehearsal = { stateDir: join(directory, 'dry'), harness: dry, rehearsal: {} };
  expect(await merged([], settings, 'dry', rehearsal)).toEqual(rewind);
  expect(await command('rev-parse', 'refs/heads/release')).toBe(edit.commit);
});

it('publishes once when it stops after moving the branch, and resumes', async () => {
  const integrated = await merged([edit], {}, 'integrate');
  assert(integrated.ok);
  let interrupt = true;
  const processRunner: ProcessRunner = {
    async run(request, invocation) {
      const result = await real.run(request, invocation);
      if (
        interrupt &&
        Array.isArray(request.command) &&
        request.command.includes('update-ref') &&
        request.command.includes('refs/heads/release')
      )
        throw new Error('interrupted after publication');
      return result;
    },
  };
  const workflow = defineWorkflow({
    name: 'interrupted',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) =>
      ctx.merge('publish', [], { from: integrated.value, target: { branch: 'release' } }),
  });
  const run = { ...options('interrupted'), processRunner };
  await expect(runWorkflow(workflow, { ...run, input: null })).rejects.toThrow('interrupted');
  interrupt = false;
  const resumed = await runWorkflow(workflow, { ...run, resume: true });
  expect(resumed.output).toEqual({ ...integrated.value, merged: [] });
});

it('finishes a merge whose saved result has no base, as an older build left it', async () => {
  let updates = 0;
  const processRunner: ProcessRunner = {
    run(request, invocation) {
      // The first update-ref pins the start; the second, which stops here, pins the saved result.
      if (
        Array.isArray(request.command) &&
        request.command.includes('update-ref') &&
        ++updates === 2
      )
        return Promise.reject(new Error('stopped before the publication'));
      return real.run(request, invocation);
    },
  };
  const workflow = defineWorkflow({
    name: 'older',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) => ctx.merge('integrate', [edit]),
  });
  const run = { ...options('older'), processRunner };
  await expect(runWorkflow(workflow, { ...run, input: null })).rejects.toThrow('stopped before');
  const saved = await readRun({ stateDir, runId: 'older' });
  const result = saved.steps['integrate']?.merge?.result;
  assert(result?.base);
  const snapshot = join(stateDir, 'older', 'run.json');
  const raw = JSON.parse(await readFile(snapshot, 'utf8')) as {
    steps: { integrate: { merge: { result: { base?: string } } } };
  };
  delete raw.steps.integrate.merge.result.base;
  await writeFile(snapshot, JSON.stringify(raw));
  await writeFile(join(stateDir, 'older', 'journal.jsonl'), '');
  const resumed = await runWorkflow(workflow, { ...run, resume: true });
  expect(resumed.output).toEqual({ commit: result.commit, merged: [edit.commit], conflicts: [] });
});

it('publishes a rehearsed result outside a repository, where every commit is a placeholder', async () => {
  const outside = join(directory, 'outside');
  await mkdir(outside);
  const zeros = '0'.repeat(40);
  const nothing = { base: zeros, commit: zeros, merged: [], conflicts: [] };
  const workflow = (from: MergeResult | null) =>
    defineWorkflow({
      name: 'outside',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      async run(ctx) {
        const integrated = from ?? (await ctx.merge('integrate', []));
        return ctx.merge('publish', [], { from: integrated, target: 'checkout' });
      },
    });
  const rehearse = (from: MergeResult | null, runId: string) =>
    runWorkflow(workflow(from), {
      ...options(runId),
      cwd: outside,
      input: null,
      harness: dry,
      rehearsal: {},
    });
  expect((await rehearse(null, 'zeros')).output).toEqual(nothing);
  const failure: unknown = await rehearse({ ...nothing, commit: base }, 'real').catch(
    (error: unknown) => error,
  );
  expect((failure as Error).message).toContain('Dry-run needs the Git repository');
  expect((failure as Error).cause).toBeInstanceOf(ConfigurationError);
});

describe('the options', () => {
  const from = { base: 'a'.repeat(40), commit: 'b'.repeat(40), merged: [], conflicts: [] };
  const old = { commit: from.commit, merged: [], conflicts: [] };
  const change = { base: from.base, commit: from.commit, ref: null, files: [] };
  const target = 'checkout';
  it.each<[string, readonly WorktreeChange[], object, string]>([
    ['a short onto', [], { onto: 'abc1234' }, 'onto must be a full commit ID'],
    ['an onto from an old result', [], { onto: undefined }, 'older merge results and std'],
    ['a from without a base', [], { from: old, target }, 'from.base is missing; older'],
    ['an undefined from', [], { from: undefined, target }, 'expected object'],
    ['from with changes', [change], { from, target }, 'pass no changes'],
    ['from with onto', [], { from, target, onto: from.base }, 'it takes no onto'],
    ['from with a strategy', [], { from, target, strategy: 'squash' }, 'it takes no onto'],
    ['from with onConflict', [], { from, target, onConflict: 'fail' }, 'it takes no onto'],
    ['from with a commit', [], { from, target, commit: { message: 'x' } }, 'it takes no onto'],
    ['from without a target', [], { from }, "from needs target: 'checkout' or a branch"],
    ['from with a ref target', [], { from, target: 'ref' }, "from needs target: 'checkout'"],
  ])('refuse %s before the merge is recorded', async (_name, changes, settings, message) => {
    const workflow = defineWorkflow({
      name: 'invalid',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      run: (ctx) => ctx.merge('merge', changes, { ...settings, onError: 'return' }),
    });
    const processRunner = { run: () => Promise.reject(new Error('Git ran')) };
    await expect(
      runWorkflow(workflow, { ...options('invalid'), processRunner, input: null }),
    ).rejects.toThrow(message);
    expect((await readRun({ stateDir, runId: 'invalid' })).steps).toEqual({});
  });

  it('enter identity only when supplied, and only as the commits they name', async () => {
    const processRunner = { run: () => Promise.reject(new Error('stop')) };
    const identity = async (runId: string, settings: MergeOptions) => {
      const workflow = defineWorkflow({
        name: 'identity',
        version: '1',
        input: z.null(),
        output: z.unknown(),
        run: (ctx) => ctx.merge('merge', [], settings),
      });
      await runWorkflow(workflow, { ...options(runId), processRunner, input: null }).catch(
        () => undefined,
      );
      return (await readRun({ stateDir, runId })).steps['merge']?.identity;
    };
    const plain = { changes: [], strategy: 'rebase', onConflict: 'report', target: 'checkout' };
    const unpinned = await identity('plain', { target });
    expect(unpinned?.['input']).toBe(digest(plain));
    expect(await identity('onto', { target, onto: from.base })).toEqual({
      ...unpinned,
      input: digest({ ...plain, onto: from.base }),
    });
    expect(await identity('from', { target, from })).toEqual({
      ...unpinned,
      input: digest({ ...plain, from: { base: from.base, commit: from.commit } }),
    });
  });
});
