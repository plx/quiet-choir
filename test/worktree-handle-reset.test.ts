// The reset of a checkout that an earlier effect used: it moves no branch and leaves no submodule at
// another commit (#948). Every other place where the runtime moves HEAD or a ref is here too, with a
// branch that an agent or a command checked out.
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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

// Every test drives real Git processes. measured: 1.4-2.9 s per case at a load average of 12 on 4 cores.
vi.setConfig({ testTimeout: 20_000 });

let directory: string, repo: string, base: string, own: string, runs: RunScope;
const git = new WorktreeGit(new NodeProcessRunner());
const at = (cwd: string, ...args: string[]) => git.text(cwd, args, testInvocation());
const command = (...args: string[]) => at(repo, ...args);

async function repository(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await at(path, 'init', '-q', '-b', 'main');
  await at(path, 'config', 'user.name', 'test');
  await at(path, 'config', 'user.email', 'test@localhost');
}

it.beforeEach(async ({ stateDir, runs: scope }) => {
  runs = scope;
  directory = await realpath(stateDir);
  repo = join(directory, 'repo');
  await repository(repo);
  await writeFile(join(repo, 'a.txt'), 'a\n');
  await command('add', '--all');
  await command('commit', '-qm', 'base');
  base = await command('rev-parse', 'HEAD');
  await command('checkout', '-q', '-b', 'develop');
  await writeFile(join(repo, 'a.txt'), 'develop\n');
  await command('commit', '-qam', 'work on develop');
  own = await command('rev-parse', 'develop');
  await command('checkout', '-q', 'main');
});

type Work = (cwd: string, attempt: number) => Promise<unknown>;

/** Run `body` with an agent that does `work[stepId]`. */
function run(
  body: (ctx: WorkflowContext) => Promise<unknown>,
  work: Record<string, Work> = {},
  worktrees: WorktreePolicy = {},
) {
  const harness: Harness = {
    kind: 'test',
    async invoke(request, invocation) {
      await work[request.call.stepId]?.(request.cwd, invocation.attempt);
      return {
        text: 'done',
        sessionId: null,
        usage: { inputTokens: null, outputTokens: null, costUsd: null },
      };
    },
  };
  return runs.run(
    defineWorkflow({
      name: 'reset',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      run: async (ctx) => (await body(ctx)) ?? null,
    }),
    {
      runId: 'run',
      cwd: repo,
      stateDir: join(directory, 'runs'),
      harness,
      processRunner: new NodeProcessRunner(),
      worktrees: { root: join(directory, 'caches'), ...worktrees },
      input: null,
    },
  );
}
const record = () => readRun({ stateDir: join(directory, 'runs'), runId: 'run' });
/** What moved the branch, newest first, without who and when. */
const reflog = async (branch: string) =>
  (await command('reflog', 'show', '--format=%gs', branch)).split('\n');
/** Commit a new file on the branch that is checked out in `cwd`, as an agent does. */
async function commitFile(cwd: string, name: string): Promise<string> {
  await writeFile(join(cwd, name), `${name}\n`);
  await at(cwd, 'add', '--all');
  await at(cwd, 'commit', '-qm', name);
  return at(cwd, 'rev-parse', 'HEAD');
}

describe('a branch that an effect checked out', () => {
  it('keeps its commit when the next step on the handle starts', async () => {
    const { output } = await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      await ctx.exec('one', ['git', 'checkout', '-q', 'develop'], { worktree: tree });
      const { stdout } = await ctx.exec('two', ['git', 'rev-parse', '--abbrev-ref', 'HEAD'], {
        overflow: 'fail',
        worktree: tree,
      });
      return {
        head: stdout.trim(),
        text: (await ctx.exec('text', ['cat', 'a.txt'], { worktree: tree })).stdout,
      };
    });
    expect(await command('rev-parse', 'develop')).toBe(own);
    expect(await reflog('develop')).toEqual([
      'commit: work on develop',
      'branch: Created from HEAD',
    ]);
    // The next step stands on the handle's snapshot, which has the files of the branch.
    expect(output).toEqual({ head: 'HEAD', text: 'develop\n' });
  });

  it('keeps what the agent committed to it, also after a failed attempt', async () => {
    let first = '';
    await run(
      async (ctx) => {
        const tree = await ctx.worktree('tree');
        await ctx.claude.text('agent', { prompt: 'x', worktree: tree, retry: { maxAttempts: 2 } });
        await ctx.exec('two', ['git', 'status'], { worktree: tree });
      },
      {
        async agent(cwd, attempt) {
          if (attempt === 2) {
            expect(await at(cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
            await at(cwd, 'switch', '-q', '-c', 'second');
            return;
          }
          await at(cwd, 'switch', '-q', '-c', 'work');
          first = await commitFile(cwd, 'b.txt');
          throw new Error('stopped halfway');
        },
      },
    );
    expect(await command('rev-parse', 'work')).toBe(first);
    expect(await command('rev-parse', 'second')).toBe(base);
    expect(await reflog('second')).toEqual(['branch: Created from HEAD']);
  });

  it('is not created when it had no commit yet', async () => {
    await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      await ctx.exec('one', ['git', 'switch', '-q', '--orphan', 'new'], { worktree: tree });
      await ctx.exec('two', ['git', 'status'], { worktree: tree });
    });
    expect(await command('branch', '--list', 'new')).toBe('');
  });

  it('keeps its commit when the deleted checkout is made again', async () => {
    await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      await ctx.exec('one', ['git', 'checkout', '-q', 'develop'], { worktree: tree });
      await rm(tree.path, { recursive: true });
      await ctx.exec('two', ['git', 'status'], { worktree: tree });
    });
    expect(await command('rev-parse', 'develop')).toBe(own);
  });

  it('keeps the commit of an agent in a checkout of its own', async () => {
    const commits: string[] = [];
    const { output } = await run(
      async (ctx) =>
        (
          await ctx.claude.text('agent', {
            prompt: 'x',
            worktree: true,
            retry: { maxAttempts: 2 },
          })
        ).worktree,
      {
        async agent(cwd, attempt) {
          await at(cwd, 'checkout', '-q', '--ignore-other-worktrees', 'develop');
          commits.push(await commitFile(cwd, `${String(attempt)}.txt`));
          if (attempt === 1) throw new Error('stopped halfway');
          await writeFile(join(cwd, 'left.log'), 'log\n');
        },
      },
      // The capture puts these files back with a path reset.
      { captureExclude: ['*.log'] },
    );
    expect(commits).toHaveLength(2);
    expect(await command('rev-parse', 'develop')).toBe(commits[1]);
    expect(await command('rev-parse', 'develop~2')).toBe(own);
    expect(output).toMatchObject({
      base,
      files: [
        { path: '1.txt', status: 'added' },
        { path: '2.txt', status: 'added' },
        { path: 'a.txt', status: 'modified' },
      ],
    });
  });

  it('is refused as a merge target until the next step on the handle lets it go', async () => {
    const { output } = await run(
      async (ctx) => {
        const tree = await ctx.worktree('tree', { base: 'develop' });
        const { worktree } = await ctx.claude.text('agent', { prompt: 'x', worktree: tree });
        const publish = (id: string) =>
          ctx.merge(id, [worktree], { target: { branch: 'develop' }, onError: 'return' });
        const occupied = await publish('occupied');
        const held = await ctx.exec('held', ['git', 'rev-parse', 'develop'], { overflow: 'fail' });
        await ctx.exec('two', ['git', 'status'], { worktree: tree });
        const free = await publish('free');
        return { occupied, held: held.stdout.trim(), free };
      },
      {
        async agent(cwd) {
          await at(cwd, 'checkout', '-q', 'develop');
          await writeFile(join(cwd, 'b.txt'), 'b\n');
        },
      },
    );
    const { occupied, held, free } = output as {
      occupied: unknown;
      held: string;
      free: { value: { commit: string } };
    };
    expect(occupied).toMatchObject({ ok: false, error: { reason: 'branch-occupied' } });
    expect(held).toBe(own);
    expect(await command('rev-parse', 'develop')).toBe(free.value.commit);
    expect(await command('rev-parse', 'develop~1')).toBe(own);
  });
});

describe('a submodule that an effect moved', () => {
  /** A submodule `sub` at its first commit, whose repository has a second one. */
  it.beforeEach(async () => {
    const source = join(directory, 'source');
    await repository(source);
    await writeFile(join(source, 's.txt'), 'first\n');
    await at(source, 'add', '--all');
    await at(source, 'commit', '-qm', 'first');
    await command('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', source, 'sub');
    await command('commit', '-qm', 'submodule');
    await writeFile(join(source, 's.txt'), 'second\n');
    await at(source, 'commit', '-qam', 'second');
  });
  const update = 'git -c protocol.file.allow=always submodule --quiet update --init --remote sub';
  /** One command on a handle, and then an agent that changes nothing; returns the agent's receipt. */
  const receipt = (shell: string) => async (ctx: WorkflowContext) => {
    const tree = await ctx.worktree('tree');
    await ctx.exec('one', { shell }, { worktree: tree, onError: 'return' });
    return (await ctx.claude.text('two', { prompt: 'x', worktree: tree })).worktree;
  };
  let seen: string;
  const work = {
    async two(cwd: string) {
      seen = await readFile(join(cwd, 'sub', 's.txt'), 'utf8');
    },
  };

  it('goes back to the recorded commit after a failed step', async () => {
    const { output } = await run(receipt(`${update}; exit 1`), work);
    expect(seen).toBe('first\n');
    expect(output).toMatchObject({ commit: null, files: [] });
  });

  it('stays where a completed step put it', async () => {
    const { output } = await run(receipt(update), work);
    expect(seen).toBe('second\n');
    expect(output).toMatchObject({ files: [{ path: 'sub', status: 'modified' }] });
  });

  it('stops the run when it does not have the recorded commit', async () => {
    const other =
      'git init -q sub; git -C sub -c user.name=h -c user.email=h@localhost commit -q --allow-empty -m other; exit 1';
    const failure = await run(receipt(other), work).catch((error: unknown) => error);
    expect(String(failure)).toMatch(
      /could not put a submodule in the worktree checkout .* back to the commit of the latest snapshot, so the step did not start: .*nonexistent object.*Delete that directory and resume/su,
    );
    const { steps } = await record();
    expect(steps['two']?.attemptHistory).toMatchObject([{ errorKind: 'configuration' }]);
  });
});
