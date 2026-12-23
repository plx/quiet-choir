// A settled ctx.merge failure says why the merge was refused (#796), the same way in a real run, on
// replay and in a dry run.
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import {
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  runWorkflow,
  type MergeOptions,
  type MergeRefusal,
  type MergeResult,
  type MergeStepError,
  type ProcessRunner,
  type Settled,
  type WorktreeChange,
} from '../src/index.js';
import { digest } from '../src/workflow/runtime/json.js';
import { mergeRefusalSchema } from '../src/workflow/runtime/worktree-schema.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';

// Every test drives real Git processes. measured: 0.9-1.9 s per case at a load average of 25 on 4 cores.
vi.setConfig({ testTimeout: 10_000 });

let directory: string, repo: string, stateDir: string;
/** The baseline commit, checked out on `main`, and commits on top of it that each change one file. */
let base: string, one: WorktreeChange, two: WorktreeChange, three: WorktreeChange;
const real = new NodeProcessRunner();
const git = new WorktreeGit(real);
const command = (...args: string[]) => git.text(repo, args, testInvocation());

async function commit(message: string, files: Readonly<Record<string, string>>): Promise<string> {
  for (const [path, text] of Object.entries(files)) await writeFile(join(repo, path), text);
  await command('add', '--all');
  await command('commit', '-qm', message);
  return command('rev-parse', 'HEAD');
}
/** A change against the baseline that leaves the checkout at the baseline. */
async function change(files: Readonly<Record<string, string>>): Promise<WorktreeChange> {
  const id = await commit(JSON.stringify(files), files);
  await command('reset', '-q', '--hard', base);
  return { base, commit: id, ref: null, files: [] };
}

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'choir-merge-refusals-')));
  repo = join(directory, 'repo');
  stateDir = join(directory, 'runs');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  base = await commit('baseline', {
    'a.txt': 'base\n',
    'b.txt': 'base\n',
    '.gitignore': 'local\n',
  });
  one = await change({ 'a.txt': 'one\n' });
  two = await change({ 'a.txt': 'two\n', 'b.txt': 'two\n' });
  three = await change({ 'a.txt': 'three\n' });
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** The arguments after `-C <cwd>` of a Git command, or none for another command. */
function gitArguments(request: Parameters<ProcessRunner['run']>[0]): readonly string[] {
  if (!Array.isArray(request.command)) return [];
  const words: readonly string[] = request.command;
  return words.slice(words.indexOf('-C') + 2);
}
/** A runner that does `work` once, just before the first Git command that `when` accepts. */
function before(when: (args: readonly string[]) => boolean, work: () => Promise<unknown>) {
  let done = false;
  const runner: ProcessRunner = {
    async run(request, invocation) {
      if (!done && when(gitArguments(request))) {
        done = true;
        await work();
      }
      return real.run(request, invocation);
    },
  };
  return runner;
}

/**
 * Run one settled merge, check that a resume replays the same failure without running Git, and
 * return it.
 */
async function refused(
  changes: readonly WorktreeChange[],
  options: MergeOptions,
  processRunner: ProcessRunner = real,
): Promise<MergeStepError> {
  let tail = true;
  const workflow = defineWorkflow({
    name: 'refused',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    async run(ctx) {
      const result = await ctx.merge('publish', changes, { ...options, onError: 'return' });
      if (tail) throw new Error('tail');
      return result;
    },
  });
  const shared = {
    runId: 'refused',
    cwd: repo,
    stateDir,
    worktrees: { root: join(directory, 'c') },
  };
  await expect(runWorkflow(workflow, { ...shared, input: null, processRunner })).rejects.toThrow(
    'tail',
  );
  const saved = (await readRun(shared)).steps['publish'];
  expect(saved?.status).toBe('settled-failed');
  tail = false;
  const run = vi.fn<ProcessRunner['run']>(() => {
    throw new Error('replay must not run Git');
  });
  const resumed = await runWorkflow(workflow, {
    ...shared,
    resume: true,
    processRunner: { run },
  });
  expect(run).not.toHaveBeenCalled();
  const result = resumed.output as unknown as Settled<MergeResult, MergeStepError>;
  assert(!result.ok);
  expect(result.error).toEqual(saved?.settledError);
  return result.error;
}

/** The same merge under a dry run, against the same repository. */
async function previewed(
  changes: readonly WorktreeChange[],
  options: MergeOptions,
): Promise<MergeStepError> {
  const workflow = defineWorkflow({
    name: 'previewed',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: (ctx) => ctx.merge('publish', changes, { ...options, onError: 'return' }),
  });
  const { output } = await runWorkflow(workflow, {
    runId: 'previewed',
    cwd: repo,
    stateDir: join(directory, 'dry'),
    worktrees: { root: join(directory, 'c') },
    processRunner: real,
    rehearsal: {},
    harness: { kind: 'dry-run', invoke: () => Promise.reject(new Error('no agent call')) },
    input: null,
  });
  const result = output as unknown as Settled<MergeResult, MergeStepError>;
  assert(!result.ok);
  return result.error;
}

describe('a settled merge refusal', () => {
  it('lists every conflicting input, and names the first one in its message', async () => {
    const options = { onConflict: 'fail', target: { branch: 'result' } } as const;
    const expected = {
      kind: 'unknown',
      attempts: 1,
      message: `Merge input ${String(two.commit)} conflicts: a.txt`,
      reason: 'conflict',
      conflicts: [
        { commit: two.commit, files: ['a.txt'] },
        { commit: three.commit, files: ['a.txt'] },
      ],
    };
    expect(await previewed([one, two, three], options)).toEqual(expected);
    expect(await refused([one, two, three], options)).toEqual(expected);
    // The same data that the default onConflict: 'report' returns, and nothing was published.
    await expect(command('rev-parse', '--verify', 'refs/heads/result')).rejects.toThrow();
  });

  it('says that the checkout is dirty', async () => {
    await writeFile(join(repo, 'untracked.txt'), 'mine\n');
    const expected = {
      kind: 'unknown',
      attempts: 1,
      message: 'Merge target checkout is dirty; commit or stash changes before integration.',
      reason: 'dirty-target',
      target: 'HEAD',
    };
    expect(await previewed([one], { target: 'checkout' })).toEqual(expected);
    expect(await refused([one], { target: 'checkout' })).toEqual(expected);
  });

  it('says that the target branch is checked out', async () => {
    const target = { branch: 'main' };
    const expected = {
      kind: 'unknown',
      attempts: 1,
      message:
        "Merge target refs/heads/main is checked out; use target: 'checkout' explicitly for this checkout.",
      reason: 'branch-occupied',
      target: 'refs/heads/main',
    };
    expect(await previewed([one], { target })).toEqual(expected);
    expect(await refused([one], { target })).toEqual(expected);
  });

  it.each([
    ['is not a valid name', 'bad..name', 'process', 'Git check-ref-format failed: 1'],
    ['is a symbolic ref', 'alias', 'unknown', 'Merge branch target cannot be a symbolic ref.'],
  ])('says that a branch target %s', async (_name, branch, kind, message) => {
    await command('symbolic-ref', 'refs/heads/alias', 'refs/heads/elsewhere');
    const target = { branch };
    const reason = 'invalid-target';
    const expected = { kind, attempts: 1, message, reason, target: `refs/heads/${branch}` };
    expect(await previewed([one], { target })).toEqual(expected);
    expect(await refused([one], { target })).toEqual(expected);
  });

  it('says that an input commit is not in the repository', async () => {
    const missing = { ...one, commit: 'b'.repeat(40) };
    const expected = {
      kind: 'unknown',
      attempts: 1,
      message: 'Merge input commit is unavailable in this repository.',
      reason: 'input-unavailable',
    };
    expect(await previewed([missing], {})).toEqual(expected);
    expect(await refused([missing], {})).toEqual(expected);
  });

  it('says that there is no commit to start from', async () => {
    await command('symbolic-ref', 'HEAD', 'refs/heads/unborn');
    const expected = {
      kind: 'unknown',
      attempts: 1,
      message: 'Merge requires a committed HEAD or existing target branch.',
      reason: 'no-base',
    };
    expect(await previewed([one], {})).toEqual(expected);
    expect(await refused([one], {})).toEqual(expected);
  });

  it('says that an unrecorded ref holds the run-owned target', async () => {
    const occupy = before(
      // The merge's own lookup of its run-owned target.
      (args) => args[0] === 'rev-parse' && Boolean(args.at(-1)?.startsWith('refs/quiet-choir/')),
      async () => {
        const { worktrees, steps } = await readRun({ stateDir, runId: 'refused' });
        assert(worktrees && steps['publish']);
        const key = digest(`merge:publish:${steps['publish'].fingerprint}`);
        await command('update-ref', `refs/quiet-choir/refused/${worktrees.namespace}/${key}`, base);
      },
    );
    const error = await refused([one], {}, occupy);
    expect(error).toMatchObject({
      message: 'Unrecorded merge target already exists.',
      reason: 'target-exists',
    });
    expect(error.target).toMatch(/^refs\/quiet-choir\/refused\//u);
  });

  it('names the expected and the actual commit of a target that moved after preparation', async () => {
    let moved = '';
    const error = await refused(
      [one],
      { target: 'checkout' },
      before(
        (args) => args[0] === 'merge-tree',
        async () => (moved = await commit('external', { 'c.txt': 'external\n' })),
      ),
    );
    expect(error).toEqual({
      kind: 'unknown',
      attempts: 1,
      message: 'Merge target changed since integration was prepared.',
      reason: 'target-moved',
      target: 'HEAD',
      expected: base,
      actual: moved,
    });
    expect(await command('rev-parse', 'HEAD')).toBe(moved);
  });

  it('says that the target moved when Git loses the compare-and-swap', async () => {
    const error = await refused(
      [one],
      { target: { branch: 'result' } },
      before(
        (args) => args[0] === 'update-ref' && args.includes('refs/heads/result'),
        () => command('branch', 'result', base),
      ),
    );
    // Git's own failure, so it keeps its kind.
    expect(error.message).toMatch(/^Git update-ref failed: /u);
    expect(error).toMatchObject({
      kind: 'process',
      reason: 'target-moved',
      target: 'refs/heads/result',
      expected: null,
      actual: base,
    });
    expect(await command('rev-parse', 'refs/heads/result')).toBe(base);
  });

  it('names the branches when another one was checked out after preparation', async () => {
    const error = await refused(
      [one],
      { target: 'checkout' },
      before(
        (args) => args[0] === 'merge-tree',
        () => command('checkout', '-q', '-b', 'other'),
      ),
    );
    expect(error).toEqual({
      kind: 'unknown',
      attempts: 1,
      message: 'Merge checkout branch changed since integration was prepared.',
      reason: 'branch-changed',
      target: 'HEAD',
      expected: 'refs/heads/main',
      actual: 'refs/heads/other',
    });
  });

  it('says that Git refused to publish, and names the merge command', async () => {
    await writeFile(join(repo, 'local'), 'ignored, mine\n');
    // The change adds the path that the checkout holds as an ignored file.
    await command('checkout', '-q', '-b', 'side');
    await command('add', '--force', 'local');
    await command('commit', '-qm', 'track the ignored path');
    const adds = { base, commit: await command('rev-parse', 'HEAD'), ref: null, files: [] };
    await command('checkout', '-q', 'main');
    await writeFile(join(repo, 'local'), 'ignored, mine\n');
    const error = await refused([adds], { target: 'checkout' });
    expect(error.message).toMatch(
      /^Git merge failed: error: The following untracked working tree/u,
    );
    expect(error).toMatchObject({ kind: 'process', reason: 'publish-refused', target: 'HEAD' });
    expect(error).not.toHaveProperty('actual');
    expect(await readFile(join(repo, 'local'), 'utf8')).toBe('ignored, mine\n');
    // The attempt keeps Git's exit code and output.
    const attempt = (await readRun({ stateDir, runId: 'refused' })).steps['publish'];
    expect(attempt?.execError?.stderrTail).toContain('untracked working tree files');
  });

  it('gives no reason for a Git command that could not run', async () => {
    const error = await refused(
      [one],
      { target: { branch: 'result' } },
      {
        run: (request, invocation) =>
          gitArguments(request)[0] === 'check-ref-format'
            ? Promise.reject(Object.assign(new Error('spawn git ENOENT'), { phase: 'spawn' }))
            : real.run(request, invocation),
      },
    );
    expect(error).toEqual({ kind: 'process', attempts: 1, message: 'spawn git ENOENT' });
  });
});

it('validates exactly the declared refusals', () => {
  expectTypeOf<z.infer<typeof mergeRefusalSchema>>().toEqualTypeOf<MergeRefusal>();
  expect(new Set(mergeRefusalSchema.options).size).toBe(mergeRefusalSchema.options.length);
});
