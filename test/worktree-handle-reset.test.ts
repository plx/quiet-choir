// The reset of a checkout that an earlier effect used: it moves no branch, leaves no submodule at
// another commit (#948), and undoes what an effect did inside one (#961). Every other place where
// the runtime moves HEAD or a ref is here too, with a branch that an agent or a command checked out.
import { cp, mkdir, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, vi } from 'vitest';
import {
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  z,
  type Harness,
  type HarnessInvocation,
  type RunOptions,
  type WorkflowHooks,
  type WorkflowContext,
  type WorktreeHandle,
  type WorktreePolicy,
} from '../src/index.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { it, type RunScope } from './setup/state-dir.js';

// Every test drives real Git processes. measured: 1.4-2.9 s per case at a load average of 12 on 4
// cores; the slowest one with nested submodules takes 2.4 s at a load average of 3.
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
  commands.length = 0;
});

type Work = (cwd: string, attempt: number, invocation: HarnessInvocation) => Promise<unknown>;
/** The arguments of every program that a run started. */
const commands: string[] = [];
class Recorder extends NodeProcessRunner {
  public override run(...args: Parameters<NodeProcessRunner['run']>) {
    commands.push(JSON.stringify(args[0].command));
    return super.run(...args);
  }
}

/** Run `body` with an agent that does `work[stepId]`. */
function run(
  body: (ctx: WorkflowContext) => Promise<unknown>,
  work: Record<string, Work> = {},
  worktrees: WorktreePolicy = {},
  hooks: WorkflowHooks = {},
  more: Partial<RunOptions> = {},
) {
  const harness: Harness = {
    kind: 'test',
    async invoke(request, invocation) {
      await work[request.call.stepId]?.(request.cwd, invocation.attempt, invocation);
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
      processRunner: new Recorder(),
      worktrees: { root: join(directory, 'caches'), ...worktrees },
      hooks,
      input: null,
      ...more,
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

describe('work inside a submodule (#961)', () => {
  const allow = ['-c', 'protocol.file.allow=always'];
  const populate =
    'git -c protocol.file.allow=always submodule --quiet update --init --recursive sub';
  /** `sub` ignores `*.log`, and holds the submodule `nested`, whose changes it tells Git to ignore. */
  it.beforeEach(async () => {
    const add = async (parent: string, source: string, name: string) => {
      await at(parent, ...allow, 'submodule', '--quiet', 'add', source, name);
      if (name === 'nested')
        await at(parent, 'config', '-f', '.gitmodules', 'submodule.nested.ignore', 'all');
      await at(parent, 'commit', '-qam', name);
    };
    const [inner, source] = [join(directory, 'inner'), join(directory, 'source')];
    for (const path of [inner, source]) {
      await repository(path);
      await writeFile(join(path, 's.txt'), 'first\n');
      await writeFile(join(path, '.gitignore'), '*.log\n');
      await at(path, 'add', '--all');
      await at(path, 'commit', '-qm', 'first');
    }
    await add(source, inner, 'nested');
    await add(repo, source, 'sub');
  });
  /** What a step sees in the submodule: its tracked changes and new files, and those one deeper. */
  const look = async (ctx: WorkflowContext, id: string, worktree: WorktreeHandle) =>
    (
      await ctx.exec(
        id,
        {
          shell:
            'git -C sub status --porcelain -unormal --ignored --ignore-submodules=none; git -C sub/nested status --porcelain',
        },
        { worktree, overflow: 'fail' },
      )
    ).stdout;
  const fails = { onError: 'return' } as const;

  it('is undone also when a killed Git left the lock of its index', async () => {
    const lock = (inside: string) =>
      `touch "$(git -C ${inside} rev-parse --path-format=absolute --git-path index.lock)"`;
    const { output } = await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      await ctx.exec('init', { shell: populate }, { worktree: tree });
      const killed = `echo half >> s.txt; echo half >> sub/s.txt; ${lock('.')}; ${lock('sub')}; exit 1`;
      await ctx.exec('killed', { shell: killed }, { worktree: tree, ...fails });
      return look(ctx, 'next', tree);
    });
    expect(output).toBe('');
  });

  it('is undone after a failed step, at any depth', async () => {
    const { output, warnings } = await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      await ctx.exec('init', { shell: populate }, { worktree: tree });
      const broken =
        'echo half >> sub/s.txt; echo half >> sub/nested/s.txt; mkdir sub/dir; touch sub/new sub/dir/new sub/nested/new sub/kept.log; git -C sub config status.showUntrackedFiles no; exit 1';
      await ctx.exec('one', { shell: broken }, { worktree: tree, ...fails });
      const both = await look(ctx, 'two', tree);
      await ctx.exec('three', { shell: 'touch sub/new; exit 1' }, { worktree: tree, ...fails });
      const added = await look(ctx, 'four', tree);
      // The submodule itself says that nothing changed.
      const deep =
        'git -C sub/nested -c user.name=h -c user.email=h@localhost commit -q --allow-empty -m deep; echo half >> sub/nested/s.txt; exit 1';
      await ctx.exec('five', { shell: deep }, { worktree: tree, ...fails });
      return [both, added, await look(ctx, 'six', tree)];
    });
    expect(output).toEqual(['!! kept.log\n', '!! kept.log\n', '!! kept.log\n']);
    expect(warnings).toBeUndefined();
  });

  it('keeps a branch that a completed step checked out there', async () => {
    const { output } = await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      const work = `${populate}; cd sub; git switch -q -c work; echo more >> s.txt; git -c user.name=h -c user.email=h@localhost commit -qam work`;
      await ctx.exec('work', { shell: work }, { worktree: tree });
      await ctx.exec('one', { shell: 'touch sub/new; exit 1' }, { worktree: tree, ...fails });
      const shell =
        'cd sub; git status --porcelain --branch; git log -1 --format=%s work; cat s.txt';
      return (await ctx.exec('two', { shell }, { worktree: tree, overflow: 'fail' })).stdout;
    });
    expect(output).toBe('## work\nwork\nfirst\nmore\n');
  });

  it('is lost with a warning when a completed step did not commit it', async () => {
    const { output, warnings } = await run(
      async (ctx) => {
        const tree = await ctx.worktree('tree');
        await ctx.exec('init', { shell: populate }, { worktree: tree });
        await ctx.claude.text('one', { prompt: 'x', worktree: tree });
        const seen = await look(ctx, 'two', tree);
        await ctx.claude.text('alone', { prompt: 'x', worktree: true });
        return seen;
      },
      {
        async one(cwd) {
          await writeFile(join(cwd, 'sub', 's.txt'), 'edited\n');
          await writeFile(join(cwd, 'sub', 'new'), '');
          await writeFile(join(cwd, 'sub', 'some.log'), '');
          await writeFile(join(cwd, 'sub', 'nested', 'new'), '');
        },
        async alone(cwd) {
          await at(cwd, ...allow, 'submodule', '--quiet', 'update', '--init', '--recursive');
          // `sub` does not record the new commit, and tells Git to call that no change.
          const identity = ['-c', 'user.name=test', '-c', 'user.email=test@localhost'];
          const nested = join(cwd, 'sub', 'nested');
          await at(nested, ...identity, 'commit', '-q', '--allow-empty', '-m', 'mine');
        },
      },
    );
    expect(output).toBe('!! some.log\n');
    const warning = (step: string, name: string, files: string) =>
      `Step ${step} left changes in the submodule ${name} that it did not commit there: ${files}. A snapshot holds only the commit of a submodule, so no later step has these changes. Commit them in the submodule.`;
    expect(warnings).toEqual([
      warning('one', 'sub', 's.txt, new'),
      warning('one', 'sub/nested', 'new'),
      warning('alone', 'sub', 'nested'),
    ]);
  });

  it('stays without a warning when the hook or `setup` put it there', async () => {
    const seen: string[] = [];
    const { warnings } = await run(
      async (ctx) => {
        const tree = await ctx.worktree('tree');
        for (const id of ['one', 'two', 'three'])
          await ctx.exec(id, { shell: 'echo x >> sub/built/x; exit 0' }, { worktree: tree });
        await ctx.claude.text('alone', { prompt: 'x', worktree: true });
      },
      {
        async alone(cwd) {
          seen.push(await at(join(cwd, 'sub'), 'status', '--porcelain'));
        },
      },
      {
        keep: 'all',
        async setup({ path, stepId }) {
          if (stepId === 'two') seen.push(await at(join(path, 'sub'), 'status', '--porcelain'));
          await writeFile(join(path, 'sub', 's.txt'), 'patched\n');
          await writeFile(join(path, 'sub', 'by-setup'), '');
        },
      },
      {
        'worktree.created': `${populate}; mkdir sub/built sub/nested/built; touch sub/built/x sub/nested/built/x; echo hook >> sub/nested/s.txt`,
      },
    );
    // The hook ran once. What it changed in a tracked file is undone at once, as in the checkout.
    expect(seen).toEqual(['?? built/', ' M s.txt\n?? built/\n?? by-setup']);
    const undone = (step: string): unknown =>
      expect.stringContaining(
        `Step ${step}: the hook worktree.created changed tracked files: sub/nested/s.txt. The runtime restored`,
      );
    expect(warnings).toEqual([undone('tree'), undone('alone')]);
    const { worktrees } = await record();
    const cache = Object.values(worktrees?.caches ?? {}).find(({ created }) => created);
    expect(cache?.created?.paths).toEqual(['sub/built', 'sub/nested/built']);
  });

  it.for(['.git', 'store'])(
    'is left alone where a `.git` file names another repository, in %s',
    async (name) => {
      const theirs = join(directory, 'theirs');
      const store = join(theirs, name);
      const source = join(directory, 'source');
      await command('clone', '-q', `--separate-git-dir=${store}`, source, join(theirs, 'files'));
      const { output } = await run(async (ctx) => {
        const tree = await ctx.worktree('tree');
        const foreign = `echo 'gitdir: ${store}' > sub/.git; echo half > sub/s.txt; git -C sub add s.txt; exit 1`;
        await ctx.exec('one', { shell: foreign }, { worktree: tree, ...fails });
        return (await ctx.exec('two', ['cat', 'sub/s.txt'], { worktree: tree, overflow: 'fail' }))
          .stdout;
      });
      expect(output).toBe('half\n');
      // What the step staged there is not the runtime's to undo either.
      expect(await at(join(theirs, 'files'), 'diff', '--cached', '--name-only')).toBe('s.txt');
    },
  );

  it('stays at its commit one level down when the new one was not fetched', async () => {
    const { output, warnings } = await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      await ctx.exec('init', { shell: populate }, { worktree: tree });
      const [inner, source] = [join(directory, 'inner'), join(directory, 'source')];
      await at(inner, 'commit', '-q', '--allow-empty', '-m', 'second');
      await at(join(source, 'nested'), ...allow, 'pull', '-q');
      // Newer versions of Git add a submodule whose changes they are told to ignore only with --force.
      await at(source, 'add', '--force', 'nested');
      await at(source, 'commit', '-qm', 'second');
      const move =
        'git -C sub fetch -q --no-recurse-submodules; git -C sub checkout -q origin/main; git -C sub/nested log -1 --format=%s';
      await ctx.exec('move', { shell: move }, { worktree: tree });
      const broken = 'echo half >> sub/nested/s.txt; touch sub/nested/new; exit 1';
      await ctx.exec('broken', { shell: broken }, { worktree: tree, ...fails });
      const subjects =
        'git -C sub log -1 --format=%s; git -C sub/nested log -1 --format=%s; git -C sub/nested status --porcelain';
      return (await ctx.exec('look', { shell: subjects }, { worktree: tree, overflow: 'fail' }))
        .stdout;
    });
    expect(output).toBe('second\nfirst\n');
    expect(warnings).toEqual([
      'Step move left changes in the submodule sub that it did not commit there: nested. A snapshot holds only the commit of a submodule, so no later step has these changes. Commit them in the submodule.',
      expect.stringMatching(
        /^The submodule \/.*\/sub\/nested stays at another commit than the one that sub records, because its repository does not have that commit or is not in this checkout\./u,
      ),
    ]);
  });

  it('gets no warning for what was there when a resume finishes the step with its report', async () => {
    const attempts: number[] = [];
    const step = (rule: string) => (ctx: WorkflowContext) =>
      ctx.claude.value('one', {
        prompt: 'x',
        worktree: true,
        answerBy: 'report',
        schema: z.object({ id: z.string().refine((id) => id.startsWith(rule)) }),
      });
    const start = (rule: string, more: Partial<RunOptions> = {}) =>
      run(
        step(rule),
        {
          async one(cwd, attempt, { report }) {
            attempts.push(attempt);
            await writeFile(join(cwd, 'sub', 'mine'), '');
            await report?.submit({ id: 'A' });
          },
        },
        { setup: ({ path }) => writeFile(join(path, 'sub', 'by-setup'), '') },
        { 'worktree.created': `${populate}; mkdir sub/built; touch sub/built/x` },
        more,
      );
    await expect(start('T')).rejects.toThrow('Invalid input');
    const { output, warnings } = await start('A', { resume: true });
    expect([output, attempts]).toEqual([{ id: 'A' }, [1]]);
    expect(warnings).toEqual([
      'Step one left changes in the submodule sub that it did not commit there: mine. A snapshot holds only the commit of a submodule, so no later step has these changes. Commit them in the submodule.',
    ]);
  });

  it('costs no command in a repository without submodules', async () => {
    const inside = () =>
      commands.filter((line) => /--ignore-submodules=none|\.gitmodules/u.test(line)).length;
    const body = async (ctx: WorkflowContext) => {
      const tree = await ctx.worktree('tree');
      await ctx.exec('one', { shell: 'touch new' }, { worktree: tree });
      await ctx.claude.text('two', { prompt: 'x', worktree: tree });
    };
    const setup = () => undefined;
    const hooks = { 'worktree.created': 'true' };
    await run(body, {}, { setup }, hooks);
    expect(inside()).toBeGreaterThan(0);
    await command('rm', '-q', 'sub', '.gitmodules');
    await command('commit', '-qm', 'no submodules');
    commands.length = 0;
    await run(body, {}, { setup }, hooks, { runId: 'without' });
    expect(commands.length).toBeGreaterThan(0);
    expect(inside()).toBe(0);
  });
});

describe('a copy of a whole linked worktree, with its `.git` file (#967)', () => {
  let linked: string;
  it.beforeEach(async () => {
    linked = join(directory, 'linked');
    await command('worktree', 'add', '-q', '-b', 'mine', linked);
    await writeFile(join(linked, 'a.txt'), 'staged\n');
    await at(linked, 'add', 'a.txt');
    await writeFile(join(linked, 'a.txt'), 'open edit\n');
  });
  it.afterEach(async () => {
    expect(await at(linked, 'status', '--porcelain', '--branch')).toBe('## mine\nMM a.txt');
    expect(await at(linked, 'show', ':a.txt')).toBe('staged');
    // The checkouts of the run could be removed.
    expect(await command('worktree', 'list')).not.toContain('caches');
  });
  const copy = () => `cp -a '${linked}/.' .`;
  const head = async (ctx: WorkflowContext, worktree: WorktreeHandle) =>
    (
      await ctx.exec('head', ['git', 'status', '--porcelain', '--branch'], {
        worktree,
        overflow: 'fail',
      })
    ).stdout;
  const put = (source: string) =>
    expect.stringMatching(
      new RegExp(`^${source} replaced the \\.git file in .* with the one of ${linked}\\.`, 'u'),
    ) as unknown;
  const clean = '## HEAD (no branch)\n';
  const more = { cwd: '' };

  it.beforeEach(() => {
    more.cwd = linked;
  });

  it('by the hook changes nothing in the original', async () => {
    const { output, warnings } = await run(
      async (ctx) => head(ctx, await ctx.worktree('tree')),
      {},
      {},
      { 'worktree.created': copy() },
      more,
    );
    expect(output).toBe(clean);
    expect(warnings).toContainEqual(put('Step tree: the hook worktree\\.created'));
  });

  it('by `worktrees.setup` changes nothing in the original', async () => {
    const { warnings } = await run(
      async (ctx) => head(ctx, await ctx.worktree('tree')),
      {},
      { setup: ({ path }) => cp(linked, path, { recursive: true, force: true }) },
      {},
      more,
    );
    expect(warnings).toContainEqual(put('Step head: worktrees\\.setup'));
  });

  it('by a step or an agent is captured in the checkout, and changes nothing in the original', async () => {
    const { output, warnings } = await run(
      async (ctx) => {
        const tree = await ctx.worktree('tree');
        await ctx.exec(
          'one',
          { shell: `${copy()}; exit 1` },
          { worktree: tree, onError: 'return' },
        );
        const between = await head(ctx, tree);
        const { worktree } = await ctx.claude.text('agent', { prompt: 'x', worktree: true });
        return { between, files: worktree.files };
      },
      { agent: (cwd) => cp(linked, cwd, { recursive: true, force: true }) },
      {},
      {},
      more,
    );
    expect(output).toEqual({ between: clean, files: [{ path: 'a.txt', status: 'modified' }] });
    expect(warnings).toContainEqual(put('An earlier step'));
    expect(warnings).toContainEqual(put('Step agent'));
  });
});

describe("a submodule of the user's main checkout", () => {
  let theirs: string, head: string;
  /** `vendor` holds only a submodule, in which the user has a branch and an open edit. */
  it.beforeEach(async () => {
    const source = join(directory, 'source');
    await repository(source);
    await writeFile(join(source, 's.txt'), 'first\n');
    await at(source, 'add', '--all');
    await at(source, 'commit', '-qm', 'first');
    const add = ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', source];
    await command(...add, 'vendor/sub');
    await command('commit', '-qm', 'submodule');
    theirs = join(repo, 'vendor', 'sub');
    head = await at(theirs, 'rev-parse', 'HEAD');
    await writeFile(join(theirs, 's.txt'), 'open edit\n');
  });
  /** Move the user's own submodule away from the commit that the repository records. */
  const goAhead = async () => {
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@localhost'];
    await at(theirs, ...identity, 'commit', '-q', '--allow-empty', '-m', 'mine');
    head = await at(theirs, 'rev-parse', 'HEAD');
  };
  it.afterEach(async () => {
    expect(await readFile(join(theirs, 's.txt'), 'utf8')).toBe('open edit\n');
    expect(await at(theirs, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(await at(theirs, 'rev-parse', 'main')).toBe(head);
    expect(await at(theirs, 'status', '--porcelain')).toBe(' M s.txt');
  });
  const link = async (cwd: string, place = 'vendor') => {
    await rm(join(cwd, place), { recursive: true, force: true });
    await symlink(join(repo, place), join(cwd, place));
  };
  /** What each effect finds in the place of the submodule, and the receipt of the last one. */
  const listing = async (ctx: WorkflowContext) => {
    const tree = await ctx.worktree('tree');
    const list = (id: string) =>
      ctx.exec(id, ['ls', 'vendor/sub'], { worktree: tree, overflow: 'fail' });
    const found = [(await list('one')).stdout, (await list('two')).stdout];
    const agent = await ctx.claude.text('agent', { prompt: 'x', worktree: tree });
    return { found, worktree: agent.worktree };
  };
  const unchanged = { commit: null, files: [] };
  const linked = ['s.txt\n', 's.txt\n'];
  const own = 'Worktree isolation sees committed files only';

  // Git 2.43 leaves a link that leads to the recorded commit, and Git 2.56 refuses to reset with one,
  // so each case is here with the user's submodule at that commit and at another one.
  it.for([false, true])(
    'keeps an open edit when `worktrees.setup` links its directory (ahead: %s)',
    async (ahead) => {
      if (ahead) await goAhead();
      const { output, warnings } = await run(listing, {}, { setup: ({ path }) => link(path) });
      expect(output).toMatchObject({ found: linked, worktree: unchanged });
      expect(warnings).toEqual([expect.stringContaining(own)]);
    },
  );

  it.for([
    ['vendor', false],
    ['vendor', true],
    ['vendor/sub', false],
    ['vendor/sub', true],
  ] as const)(
    'is not linked by the hook, which gets a warning (link: %s, ahead: %s)',
    async ([place, ahead]) => {
      if (ahead) await goAhead();
      const hook = `rm -rf ${place} && ln -s '${join(repo, place)}' ${place}`;
      const { output, warnings } = await run(listing, {}, {}, { 'worktree.created': hook });
      expect(output).toMatchObject({ found: ['', ''], worktree: unchanged });
      expect(warnings).toEqual([
        expect.stringContaining(own),
        expect.stringContaining('worktree.created changed tracked files: vendor/sub. The runtime'),
      ]);
    },
  );

  it.for([
    ['vendor', false],
    ['vendor', true],
    ['vendor/sub', false],
    ['vendor/sub', true],
  ] as const)(
    'keeps an open edit when a failed attempt linked its directory (link: %s, ahead: %s)',
    async ([place, ahead]) => {
      if (ahead) await goAhead();
      const found: string[][] = [];
      const { output } = await run(
        async (ctx) => {
          const tree = await ctx.worktree('tree');
          const options = { prompt: 'x', worktree: tree, retry: { maxAttempts: 2 } };
          return (await ctx.claude.text('agent', options)).worktree;
        },
        {
          async agent(cwd, attempt) {
            found.push(await readdir(join(cwd, 'vendor', 'sub')));
            if (attempt === 2) return;
            await link(cwd, place);
            throw new Error('stopped halfway');
          },
        },
      );
      // The second attempt has the empty directory of the submodule again, so no snapshot lacks it.
      expect(found).toEqual([[], []]);
      expect(output).toMatchObject(unchanged);
    },
  );

  it('keeps an open edit when Git is told to go into submodules', async () => {
    await command('config', 'submodule.recurse', 'true');
    const { output } = await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      const shell = `rm -rf vendor/sub && ln -s '${theirs}' vendor/sub && exit 1`;
      await ctx.exec('one', { shell }, { worktree: tree, onError: 'return' });
      return (await ctx.claude.text('two', { prompt: 'x', worktree: tree })).worktree;
    });
    expect(output).toMatchObject(unchanged);
  });

  it('is not touched when a linked worktree of it is reset', async () => {
    const { output } = await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      const linked = `git -C '${theirs}' worktree add -q --detach "$PWD/vendor/sub"; echo half > vendor/sub/s.txt; exit 1`;
      await ctx.exec('one', { shell: linked }, { worktree: tree, onError: 'return' });
      return (await ctx.exec('two', ['cat', 'vendor/sub/s.txt'], { worktree: tree })).stdout;
    });
    expect(output).toBe('first\n');
  });

  it('is not written to through a `.git` file, and the run stops', async () => {
    await goAhead();
    const failure = await run(async (ctx) => {
      const tree = await ctx.worktree('tree');
      const shell = `echo 'gitdir: ${join(repo, '.git', 'modules', 'vendor', 'sub')}' > vendor/sub/.git; exit 1`;
      await ctx.exec('one', { shell }, { worktree: tree, onError: 'return' });
      await ctx.exec('two', ['git', 'status'], { worktree: tree });
    }).catch((error: unknown) => error);
    expect(String(failure)).toMatch(
      /could not put a submodule .*: submodules at another commit: vendor\/sub\. Delete that directory and resume/su,
    );
    expect((await record()).steps['two']?.attemptHistory).toMatchObject([
      { errorKind: 'configuration' },
    ]);
  });
});
