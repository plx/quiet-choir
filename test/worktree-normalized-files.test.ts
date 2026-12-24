// A committed file that Git stores in another form when it is staged again, such as one with CRLF
// that .gitattributes now declares as text, is not the agent's change (#890).
import { chmod, mkdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, vi } from 'vitest';
import {
  defineWorkflow,
  NodeProcessRunner,
  z,
  type Harness,
  type WorkflowContext,
} from '../src/index.js';
import * as std from '../src/std/index.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { it, type RunScope } from './setup/state-dir.js';

// Every test drives real Git processes. measured: 0.5-1.5 s per case at a load average of 15 on 4 cores.
vi.setConfig({ testTimeout: 15_000 });

const crlf = 'a\r\nb\r\n';
const raw = 'raw\n';
const later = new Date(Date.now() + 60_000);
let directory: string, repo: string, base: string, runs: RunScope;
const git = new WorktreeGit(new NodeProcessRunner());
const command = (...args: string[]) => git.text(repo, args, testInvocation());
/** The bytes of a file as a commit stores them. */
const stored = async (commit: string, path: string) =>
  (await git.run(repo, ['cat-file', 'blob', `${commit}:${path}`], testInvocation())).stdout;

it.beforeEach(async ({ stateDir, runs: scope }) => {
  runs = scope;
  directory = await realpath(stateDir);
  repo = join(directory, 'repo');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  // A clean filter that stores another form, as LFS does.
  await command('config', 'filter.upper.clean', 'tr a-z A-Z');
  await writeFile(join(repo, 'win.txt'), crlf);
  await writeFile(join(repo, 'data.bin'), raw);
  await writeFile(join(repo, 'a.md'), 'a\n');
  await writeFile(join(repo, 'b.md'), 'b\n');
  await command('add', '--all');
  await command('commit', '-qm', 'raw files');
  await writeFile(join(repo, '.gitattributes'), '*.txt text\n*.bin filter=upper\n');
  await command('add', '.gitattributes');
  await command('commit', '-qm', 'attributes');
  base = await command('rev-parse', 'HEAD');
});

/**
 * Run `body` with an agent that does `work` in its checkout. As in a large checkout, Git takes the
 * raw files for unchanged until something touches them, which each call does.
 */
async function run(
  body: (ctx: WorkflowContext) => Promise<unknown>,
  work: (cwd: string, stepId: string) => Promise<unknown>,
  captureExclude: string[] = [],
) {
  const harness: Harness = {
    async invoke(request) {
      for (const path of ['win.txt', 'data.bin']) await utimes(join(request.cwd, path), 1, 1);
      await work(request.cwd, request.stepId);
      return {
        text: 'done',
        sessionId: null,
        usage: { inputTokens: null, outputTokens: null, costUsd: null },
      };
    },
  };
  const definition = defineWorkflow({
    name: 'normalized',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: body,
  });
  const { output } = await runs.run(definition, {
    runId: 'normalized',
    cwd: repo,
    stateDir: join(directory, 'runs'),
    harness,
    processRunner: new NodeProcessRunner(),
    worktrees: {
      root: join(directory, 'caches'),
      captureExclude,
      async setup({ path }) {
        const index = await git.text(path, ['rev-parse', '--git-path', 'index'], testInvocation());
        await utimes(resolve(path, index), later, later);
      },
    },
    input: null,
  });
  return output;
}
const edit =
  (access: 'read' | 'write' = 'write') =>
  (ctx: WorkflowContext) =>
    ctx.claude.text('edit', { prompt: 'x', worktree: { access } }).then(({ worktree }) => worktree);
const unchanged = () => ({ base, commit: null, ref: null, files: [] });

it.for(['read', 'write'] as const)(
  'returns the unchanged receipt of a %s call that wrote nothing',
  async (access) => {
    expect(await run(edit(access), () => Promise.resolve())).toEqual(unchanged());
  },
);

it('does not count a file that the agent staged or wrote with the same bytes', async () => {
  const receipt = await run(edit(), async (cwd) => {
    await writeFile(join(cwd, 'win.txt'), crlf);
    await git.run(cwd, ['add', '--all'], testInvocation());
  });
  expect(receipt).toEqual(unchanged());
});

// Both change the size, which Git sees even though the index looks newer than the file.
it.for([
  ['edit', 'a\r\nb\r\nc\r\n', 'a\nb\nc\n'],
  ['LF conversion', 'a\nb\n', 'a\nb\n'],
] as const)('captures an %s of such a file, and only that file', async ([, written, content]) => {
  const receipt = await run(edit(), (cwd) => writeFile(join(cwd, 'win.txt'), written));
  expect(receipt).toMatchObject({ base, files: [{ path: 'win.txt', status: 'modified' }] });
  const { commit } = z.object({ commit: z.string() }).parse(receipt);
  expect(await stored(commit, 'win.txt')).toBe(content);
  expect(await stored(commit, 'data.bin')).toBe(raw);
});

it('captures a new mode with the stored content', async () => {
  const receipt = await run(edit(), (cwd) => chmod(join(cwd, 'win.txt'), 0o755));
  expect(receipt).toMatchObject({ files: [{ path: 'win.txt', status: 'modified' }] });
  const { commit } = z.object({ commit: z.string() }).parse(receipt);
  expect(await stored(commit, 'win.txt')).toBe(crlf);
  expect(await command('ls-tree', '--format=%(objectmode)', commit, 'win.txt')).toBe('100755');
});

it.for([
  ['an excluded file', ['a.md'], [], ['b.md']],
  ['a file that Git is told to skip', [], ['--skip-worktree'], ['a.md', 'b.md']],
] as const)(
  'captures a call that staged %s and then deleted it',
  async ([, captureExclude, flags, captured]) => {
    const receipt = await run(
      edit(),
      async (cwd) => {
        await writeFile(join(cwd, 'a.md'), 'staged\n');
        await git.run(cwd, ['add', 'a.md'], testInvocation());
        await git.run(cwd, ['update-index', ...flags, 'a.md'], testInvocation());
        await rm(join(cwd, 'a.md'));
        await writeFile(join(cwd, 'b.md'), 'mine\n');
      },
      [...captureExclude],
    );
    expect(receipt).toMatchObject({ files: captured.map((path) => ({ path })) });
  },
);

it('merges other edits without changing the stored form', async () => {
  const merged = await run(
    async (ctx) => {
      const tree = await ctx.worktree('tree');
      await ctx.claude.text('a.md', { prompt: 'x', worktree: tree });
      const second = await ctx.claude.text('b.md', { prompt: 'x', worktree: tree });
      expect(second.worktree.files.map(({ path }) => path)).toEqual(['a.md', 'b.md']);
      return (await ctx.merge('merge', [tree])).commit;
    },
    (cwd, stepId) => writeFile(join(cwd, stepId), 'mine\n'),
  );
  const commit = z.string().parse(merged);
  expect(await command('diff', '--name-only', base, commit)).toBe('a.md\nb.md');
  expect(await stored(commit, 'win.txt')).toBe(crlf);
});

it('accepts isolated edits that change only the file they own', async () => {
  const result = await run(
    (ctx) =>
      std.patterns.isolatedEdits(ctx, {
        id: 'edits',
        team: { editor: ctx.claude.bind({}) },
        items: ['a.md', 'b.md'],
        key: (file) => file,
        task: (file) => `Edit ${file}.`,
        owns: (file) => [file],
      }),
    (cwd, stepId) => writeFile(join(cwd, String(stepId.split('/')[2])), 'mine\n'),
  );
  expect(result).toMatchObject({
    status: 'complete',
    violations: [],
    merged: ['a.md', 'b.md'],
    changes: [{ files: ['a.md'] }, { files: ['b.md'] }],
  });
});
