// What a captured change says about one effect: on a shared handle the receipt is cumulative, an
// effect that changed nothing repeats the snapshot it started from, and the std Git helpers list
// what one effect changed (#774).
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  runWorkflow,
  z,
  type Harness,
  type ProcessRunner,
  type WorkflowContext,
  type WorktreeChange,
  type WorktreeHandle,
} from '../src/index.js';
import * as exec from '../src/std/exec.js';
import { cleanWorktrees } from '../src/workflow/runtime/worktree-clean.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';

// Every test drives real Git processes. measured: 2.5-6.4 s per case at a load average of 25 on 4 cores.
vi.setConfig({ testTimeout: 20_000 });

let directory: string, repo: string, stateDir: string, base: string;
const real = new NodeProcessRunner();
const git = new WorktreeGit(real);
const command = (...args: string[]) => git.text(repo, args, testInvocation());

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'choir-receipts-')));
  repo = join(directory, 'repo');
  stateDir = join(directory, 'runs');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, 'file.txt'), 'base\n');
  await command('add', '--all');
  await command('commit', '-qm', 'base');
  base = await command('rev-parse', 'HEAD');
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** An agent whose prompt is JSON: the files to write, by path, with null to delete one. */
const editor: Harness = {
  async invoke(request) {
    const edits = JSON.parse(request.options.prompt) as Record<string, string | null>;
    for (const [path, text] of Object.entries(edits))
      if (text === null) await rm(join(request.cwd, path));
      else await writeFile(join(request.cwd, path), text);
    return {
      text: 'done',
      sessionId: null,
      usage: { inputTokens: null, outputTokens: null, costUsd: null },
    };
  },
};
const options = (runId: string) => ({
  runId,
  cwd: repo,
  stateDir,
  harness: editor,
  processRunner: real,
  worktrees: { root: join(directory, 'caches') },
});

const edit = async (
  ctx: WorkflowContext,
  id: string,
  worktree: WorktreeHandle,
  files: Record<string, string | null>,
): Promise<WorktreeChange> => {
  const result = await ctx.claude.text(id, { prompt: JSON.stringify(files), worktree });
  assert(result.worktree);
  return result.worktree;
};
/** A command that writes `path`. */
const touch = (ctx: WorkflowContext, id: string, worktree: WorktreeHandle, path: string) =>
  ctx.exec(id, [process.execPath, '-e', `fs.writeFileSync('${path}', 'x')`], { worktree });
const added = (...paths: string[]) => paths.map((path) => ({ path, status: 'added' }));
const snapshots = async (): Promise<string[]> =>
  (await command('for-each-ref', '--format=%(refname)', 'refs/quiet-choir')).split('\n');

describe('effects on one shared handle', () => {
  it('repeat the snapshot when they change nothing, and return null when they revert to the base', async () => {
    let tail = true;
    const workflow = defineWorkflow({
      name: 'handle',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      async run(ctx) {
        const tree = await ctx.worktree('tree');
        const untouched = await edit(ctx, 'untouched', tree, {});
        const one = await edit(ctx, 'one', tree, { 'one.txt': '1' });
        const same = await edit(ctx, 'same', tree, { 'one.txt': '1' });
        await ctx.exec('read', ['git', 'status'], { worktree: tree });
        await touch(ctx, 'install', tree, 'lock.json');
        const noop = await edit(ctx, 'noop', tree, {});
        await ctx.step('look', {
          worktree: tree,
          input: null,
          schema: z.string(),
          run: ({ cwd }) => readFile(join(cwd, 'lock.json'), 'utf8'),
        });
        const merged = await ctx.merge('merge', [tree]);
        const reverted = await edit(ctx, 'revert', tree, { 'one.txt': null, 'lock.json': null });
        const after = await edit(ctx, 'after', tree, {});
        if (tail) throw new Error('tail');
        return { untouched, one, same, noop, merged, reverted, after };
      },
    });
    await expect(runWorkflow(workflow, { ...options('handle'), input: null })).rejects.toThrow(
      'tail',
    );
    const { steps } = await readRun({ stateDir, runId: 'handle' });
    const receipt = (id: string) => steps[id]?.worktree;
    const one = receipt('one');
    const install = receipt('install');
    assert(one?.commit && install?.commit);
    expect(receipt('untouched')).toMatchObject({ commit: null, ref: null, files: [] });
    expect(one.files).toEqual(added('one.txt'));
    for (const id of ['same', 'read'])
      expect(receipt(id)).toMatchObject({ commit: one.commit, ref: one.ref, files: one.files });
    // Cumulative from the handle's base, so the command's receipt names the agent's file too.
    expect(install.commit).not.toBe(one.commit);
    expect(install.files).toEqual(added('lock.json', 'one.txt'));
    for (const id of ['noop', 'look'])
      expect(receipt(id)).toMatchObject({ commit: install.commit, ref: install.ref });
    for (const id of ['revert', 'after'])
      expect(receipt(id)).toMatchObject({ commit: null, ref: null, files: [] });
    // One pin for the handle's base, one for each snapshot, and the merge's three.
    expect(await snapshots()).toHaveLength(6);

    tail = false;
    const run = vi.fn<ProcessRunner['run']>(() => {
      throw new Error('replay must not run Git');
    });
    const resumed = await runWorkflow(workflow, {
      ...options('handle'),
      resume: true,
      worktrees: { ...options('handle').worktrees, keep: 'all' },
      processRunner: { run },
    });
    expect(run).not.toHaveBeenCalled();
    const output = resumed.output as unknown as Record<string, WorktreeChange>;
    expect(output['noop']).toEqual({
      base,
      commit: install.commit,
      ref: install.ref,
      files: install.files,
    });
    // The merge took the snapshot that the no-op effects kept.
    const merged = output['merged'];
    expect(merged).toMatchObject({ base, merged: [install.commit], conflicts: [] });
    expect(await command('ls-tree', '--name-only', String(merged?.commit))).toBe(
      'file.txt\nlock.json\none.txt',
    );
    // Two steps record one pin; removing the pins deletes it once, without a warning.
    const cleaned = await cleanWorktrees({ runId: 'handle', stateDir, refs: true }, real);
    expect(cleaned.warnings).toEqual([]);
    expect(cleaned.refs).toHaveLength(6);
    expect(await snapshots()).toEqual(['']);
  });

  it('list what one agent, command or step changed with the std Git helpers', async () => {
    const workflow = defineWorkflow({
      name: 'deltas',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      async run(ctx) {
        const tree = await ctx.worktree('tree');
        const at = (id: string) => exec.head(ctx, id, { worktree: tree });
        const since = (id: string, from: string) =>
          exec.changedFiles(ctx, id, `${from}..HEAD`, { worktree: tree });
        const start = await at('h0');
        await edit(ctx, 'edit', tree, { 'one.txt': '1' });
        const agent = await since('d1', start);
        const edited = await at('h1');
        await touch(ctx, 'install', tree, 'lock.json');
        const installed = await at('h2');
        const install = await since('d2', edited);
        await ctx.exec('noop', ['git', 'status'], { worktree: tree });
        const noop = await since('d3', installed);
        await ctx.step('revert', {
          worktree: tree,
          input: null,
          schema: z.null(),
          async run({ cwd }) {
            await rm(join(cwd, 'one.txt'));
            return null;
          },
        });
        return { start, agent, install, noop, revert: await since('d4', installed) };
      },
    });
    const { output, steps } = await runWorkflow(workflow, { ...options('deltas'), input: null });
    expect(output).toEqual({
      start: base,
      agent: ['one.txt'],
      install: ['lock.json'],
      noop: [],
      revert: ['one.txt'],
    });
    // The reads are effects on the handle too, and HEAD there is its latest snapshot.
    expect(steps['h2']?.worktree?.commit).toBe(steps['install']?.worktree?.commit);
  });

  it('publish an install without the files a later check writes', async () => {
    const workflow = defineWorkflow({
      name: 'by-products',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      async run(ctx) {
        const tree = await ctx.worktree('tree');
        await touch(ctx, 'install', tree, 'lock.json');
        const installed = await exec.head(ctx, 'installed', { worktree: tree });
        await touch(ctx, 'test', tree, 'coverage.json');
        const commit = installed === tree.base ? null : installed;
        return ctx.merge('publish', [{ base: tree.base, commit, ref: null, files: [] }]);
      },
    });
    const { output } = await runWorkflow(workflow, { ...options('by-products'), input: null });
    const { commit } = output as { commit: string };
    expect(await command('ls-tree', '--name-only', commit)).toBe('file.txt\nlock.json');
  });
});
