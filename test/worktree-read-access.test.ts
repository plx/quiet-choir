// An isolated agent call that declares `access: 'read'` fails when it changes its checkout, instead
// of having the change captured (#770). Calls that start from one commit share its base pin, but not
// a checkout (#771).
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  runWorkflow,
  z,
  type ErrorKind,
  type Harness,
  type ProcessRunner,
  type RunOptions,
  type WorkflowContext,
  type WorktreePolicy,
} from '../src/index.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';

// Every test drives real Git processes. measured: 0.6-1.7 s per case at a load average of 30 on 4 cores.
vi.setConfig({ testTimeout: 15_000 });

let directory: string, repo: string, stateDir: string, base: string;
const real = new NodeProcessRunner();
const git = new WorktreeGit(real);
const run = (cwd: string, ...args: string[]) => git.text(cwd, args, testInvocation());
const command = (...args: string[]) => run(repo, ...args);
const usage = { inputTokens: 7, outputTokens: 3, costUsd: 0.5 };

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'choir-read-access-')));
  repo = join(directory, 'repo');
  stateDir = join(directory, 'runs');
  await mkdir(repo);
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, 'file.txt'), 'base\n');
  await writeFile(join(repo, 'old.txt'), 'old\n');
  await writeFile(join(repo, 'package-lock.json'), '{}\n');
  await writeFile(join(repo, '.gitignore'), 'node_modules/\n');
  await command('add', '--all');
  await command('commit', '-qm', 'base');
  base = await command('rev-parse', 'HEAD');
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** A harness that does `work` in the call's checkout and answers `clean`. */
function reader(work: (cwd: string) => Promise<unknown>) {
  const directories: string[] = [];
  const harness: Harness = {
    async invoke(request) {
      directories.push(request.cwd);
      await work(request.cwd);
      return { text: 'clean', sessionId: 'session-1', usage };
    },
  };
  return { harness, directories };
}
const options = (harness: Harness, worktrees: WorktreePolicy = {}): RunOptions => ({
  runId: 'read',
  cwd: repo,
  stateDir,
  harness,
  processRunner: real,
  worktrees: { root: join(directory, 'caches'), ...worktrees },
});
const read = { access: 'read' } as const;
const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({ name: 'read', version: '1', input: z.null(), output: z.unknown(), run: body });
const review = (ctx: WorkflowContext) => ctx.claude.text('review', { prompt: 'x', worktree: read });
const violation = (files: string): string =>
  `Step review declared read access but changed its checkout: ${files}.`;
const snapshotRefs = () => command('for-each-ref', '--format=%(objectname)', 'refs/quiet-choir');

describe('a read-only isolated call', () => {
  it.each<[string, (cwd: string) => Promise<unknown>, string]>([
    ['adds a file', (cwd) => writeFile(join(cwd, 'notes.txt'), 'n'), 'added notes.txt'],
    ['modifies a file', (cwd) => writeFile(join(cwd, 'file.txt'), 'mine'), 'modified file.txt'],
    ['deletes a file', (cwd) => rm(join(cwd, 'file.txt')), 'deleted file.txt'],
    [
      'commits a file',
      async (cwd) => {
        await writeFile(join(cwd, 'notes.txt'), 'n');
        await run(cwd, 'add', '--all');
        await run(cwd, 'commit', '-qm', 'mine');
      },
      'added notes.txt',
    ],
    [
      'adds many files, naming ten of them',
      async (cwd) => {
        for (let index = 10; index < 22; index++)
          await writeFile(join(cwd, `f${String(index)}`), String(index));
      },
      `${Array.from({ length: 10 }, (_, index) => `added f${String(index + 10)}`).join(', ')}, and 2 more`,
    ],
  ])('fails when it %s, and captures nothing', async (_name, work, files) => {
    const { harness, directories } = reader(work);
    await expect(
      runWorkflow(workflow(review), { ...options(harness), input: null }),
    ).rejects.toThrow(violation(files));
    const step = (await readRun({ stateDir, runId: 'read' })).steps['review'];
    expect(step).toMatchObject({ status: 'failed', output: null, attempts: 1 });
    expect(step?.worktree).toMatchObject({ base, commit: null, ref: null, files: [] });
    // The attempt keeps what the agent reported, and its checkout for inspection.
    expect(step?.attemptHistory?.[0]).toMatchObject({
      errorKind: 'permission',
      sessionId: 'session-1',
      usage: { inputTokens: 7, costUsd: 0.5 },
      response: 'clean',
    });
    await access(String(directories[0]));
    // Only the base is pinned.
    expect(await snapshotRefs()).toBe(base);
  });

  it('is retried under retry.on permission in a fresh checkout', async () => {
    let attempts = 0;
    const { harness, directories } = reader(async (cwd) => {
      expect(await readFile(join(cwd, 'file.txt'), 'utf8')).toBe('base\n');
      if (++attempts === 1) await writeFile(join(cwd, 'file.txt'), 'mine');
    });
    const body = (kind: ErrorKind) => (ctx: WorkflowContext) =>
      ctx.claude.value('review', {
        prompt: 'x',
        worktree: read,
        retry: { maxAttempts: 2, delayMs: 0, on: [kind] },
      });
    const result = await runWorkflow(workflow(body('permission')), {
      ...options(harness),
      input: null,
    });
    // value() is safe on a read call: nothing is lost with the receipt.
    expect(result.output).toBe('clean');
    expect(new Set(directories).size).toBe(2);
  });

  it('settles with onError return and replays without Git or the harness', async () => {
    const { harness } = reader((cwd) => writeFile(join(cwd, 'notes.txt'), 'n'));
    let tail = true;
    const definition = workflow(async (ctx) => {
      const result = await ctx.claude.text('review', {
        prompt: 'x',
        worktree: read,
        onError: 'return',
      });
      if (tail) throw new Error('tail');
      return result;
    });
    await expect(runWorkflow(definition, { ...options(harness), input: null })).rejects.toThrow(
      'tail',
    );
    const saved = (await readRun({ stateDir, runId: 'read' })).steps['review'];
    expect(saved).toMatchObject({ status: 'settled-failed', output: null });
    tail = false;
    const refuse = () => {
      throw new Error('replay must run nothing');
    };
    const resumed = await runWorkflow(definition, {
      ...options({ invoke: refuse }, { keep: 'all' }),
      processRunner: { run: vi.fn<ProcessRunner['run']>(refuse) },
      resume: true,
    });
    expect(resumed.output).toEqual({
      ok: false,
      error: { kind: 'permission', attempts: 1, message: violation('added notes.txt') },
    });
  });

  it('returns the receipt of an unchanged call, and a dry run the same one', async () => {
    const { harness } = reader(async (cwd) => {
      // Ignored files are not part of the checkout's tree.
      await mkdir(join(cwd, 'node_modules'));
      await writeFile(join(cwd, 'node_modules', 'x.js'), 'x');
    });
    const definition = workflow(async (ctx) => (await review(ctx)).worktree);
    const { output } = await runWorkflow(definition, { ...options(harness), input: null });
    expect(output).toEqual({ base, commit: null, ref: null, files: [] });
    const preview = await runWorkflow(definition, {
      ...options(harness),
      stateDir: join(directory, 'dry'),
      rehearsal: {},
      input: null,
      harness: {
        kind: 'dry-run',
        invoke: () => Promise.resolve({ text: 'planned', sessionId: null, usage }),
      },
    });
    expect(preview.output).toEqual(output);
  });

  it('does not count a committed file that Git stores in another form when it is staged', async () => {
    // Committed with CRLF before .gitattributes declared it as text, so staging it again changes it.
    await writeFile(join(repo, 'win.txt'), 'a\r\nb\r\n');
    await command('add', '--all');
    await command('commit', '-qm', 'crlf');
    await writeFile(join(repo, '.gitattributes'), '*.txt text\n');
    await command('add', '.gitattributes');
    await command('commit', '-qm', 'attributes');
    const head = await command('rev-parse', 'HEAD');
    let edit = false;
    const { harness } = reader(async (cwd) => {
      if (edit) await writeFile(join(cwd, 'win.txt'), 'a\r\nc\r\n');
    });
    const definition = workflow(async (ctx) => (await review(ctx)).worktree);
    const { output } = await runWorkflow(definition, { ...options(harness), input: null });
    expect(output).toEqual({ base: head, commit: null, ref: null, files: [] });
    edit = true;
    await expect(
      runWorkflow(definition, { ...options(harness), runId: 'edits', input: null }),
    ).rejects.toThrow(violation('modified win.txt'));
  });

  it('does not count what setup changed or captureExclude names, but still sees the agent', async () => {
    let edit = false;
    const { harness } = reader(async (cwd) => {
      await mkdir(join(cwd, 'tmp'));
      await writeFile(join(cwd, 'tmp', 'log'), 'l');
      if (edit) await writeFile(join(cwd, 'package-lock.json'), '{"agent":true}\n');
    });
    const setup = async ({ path }: { path: string }) => {
      await writeFile(join(path, 'package-lock.json'), '{"setup":true}\n');
      await writeFile(join(path, 'generated.txt'), 'g');
    };
    const policy = { setup, captureExclude: ['tmp/**'] };
    const clean = await runWorkflow(workflow(review), { ...options(harness, policy), input: null });
    expect(clean.status).toBe('completed');
    edit = true;
    await expect(
      runWorkflow(workflow(review), { ...options(harness, policy), runId: 'edits', input: null }),
    ).rejects.toThrow(violation('modified package-lock.json'));
  });
});

describe('isolated calls that start from one commit', () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  /** The real runner, which hands the `update-ref` commands that create a pin to `work`. */
  type Pin = () => ReturnType<ProcessRunner['run']>;
  const pinning = (work: (pin: Pin) => ReturnType<Pin>) => {
    let pins = 0;
    const runner: ProcessRunner = {
      async run(request, invocation) {
        const argv: readonly string[] = 'shell' in request.command ? [] : request.command;
        const next = () => real.run(request, invocation);
        if (!argv.includes('update-ref')) return next();
        pins++;
        return work(next);
      },
    };
    return { runner, pins: () => pins };
  };

  it('share one base pin, also with a retry, a writer and a resume, but no checkout', async () => {
    await writeFile(join(repo, 'later.txt'), 'later\n');
    await command('add', '--all');
    await command('commit', '-qm', 'later');
    const later = await command('rev-parse', 'HEAD');
    let attempts = 0;
    const { harness, directories } = reader(async (cwd) => {
      if (++attempts === 1) await writeFile(join(cwd, 'notes.txt'), 'n');
    });
    let tail = true;
    const definition = workflow(async (ctx) => {
      await ctx.map('readers', [0, 1, 2, 3], { concurrency: 4 }, () =>
        ctx.claude.value('read', {
          prompt: 'x',
          worktree: { base: { commit: base }, access: 'read' },
          retry: { maxAttempts: 2, delayMs: 0, on: ['permission'] },
        }),
      );
      await ctx.claude.text('other', { prompt: 'x', worktree: true });
      if (tail) throw new Error('tail');
      return ctx.claude.value('late', { prompt: 'x', worktree: { base: { commit: base } } });
    });
    const { runner, pins } = pinning((pin) => pin());
    const settings = { ...options(harness, { keep: 'all' }), processRunner: runner };
    await expect(runWorkflow(definition, { ...settings, input: null })).rejects.toThrow('tail');
    // Four readers and a retry on one commit, one call on another: five calls, six checkouts.
    expect(new Set(directories).size).toBe(6);
    expect((await snapshotRefs()).split('\n').sort()).toEqual([base, later].sort());
    expect(pins()).toBe(2);
    tail = false;
    expect((await runWorkflow(definition, { ...settings, resume: true })).status).toBe('completed');
    expect(new Set(directories).size).toBe(7);
    expect((await snapshotRefs()).split('\n').sort()).toEqual([base, later].sort());
  });

  it('keep the pin when the call that started it is cancelled', async () => {
    const { harness } = reader(() => Promise.resolve());
    const started = deferred();
    const cancelled = deferred();
    const { runner, pins } = pinning(async (pin) => {
      started.resolve();
      await cancelled.promise;
      return pin();
    });
    const definition = workflow(async (ctx) => {
      const steps: Record<string, () => Promise<unknown>> = {
        review: () => review(ctx),
        // Says when this map's scope is cancelled, which `fail` causes.
        watch: () =>
          ctx.step('watch', {
            input: null,
            schema: z.null(),
            run: ({ signal }) =>
              new Promise<null>((_resolve, reject) => {
                signal.addEventListener('abort', () => {
                  cancelled.resolve();
                  reject(new Error('cancelled'));
                });
              }),
          }),
        fail: () =>
          ctx.step('fail', {
            input: null,
            schema: z.null(),
            async run() {
              await started.promise;
              throw new Error('fail');
            },
          }),
      };
      const first = ctx.map(
        'first',
        Object.keys(steps),
        { concurrency: 3, cancelSiblings: true, onError: 'return' },
        async (item) => {
          await steps[item]?.();
          return null;
        },
      );
      await started.promise;
      const second = ctx.claude.value('second', { prompt: 'x', worktree: read });
      const [items, text] = await Promise.all([first, second]);
      return { failed: items.filter((item) => !item.ok).length, text };
    });
    const { output } = await runWorkflow(definition, {
      ...options(harness),
      processRunner: runner,
      input: null,
    });
    expect(output).toEqual({ failed: 3, text: 'clean' });
    expect(pins()).toBe(1);
  });

  it('try the pin again after it failed', async () => {
    const { harness } = reader(() => Promise.resolve());
    const { runner, pins } = pinning((pin) =>
      pins() === 1 ? Promise.reject(new Error('no space left')) : pin(),
    );
    const definition = workflow((ctx) =>
      ctx.claude.value('review', { prompt: 'x', worktree: read, retry: { maxAttempts: 2 } }),
    );
    const { output } = await runWorkflow(definition, {
      ...options(harness),
      processRunner: runner,
      input: null,
    });
    expect(output).toBe('clean');
    expect(pins()).toBe(2);
  });
});
