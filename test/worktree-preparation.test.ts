// What makes a new checkout ready before `worktrees.setup` runs: the ignored files that waft or
// another command copies, and then the hook `worktree.created` (#773).
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, vi } from 'vitest';
import {
  ConfigurationError,
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  z,
  type Harness,
  type HarnessRequest,
  type RunOptions,
  type WorkflowContext,
  type WorkflowHooks,
  type WorktreePolicy,
} from '../src/index.js';
import { formatRunSummary } from '../src/cli/inspection-view.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { installFakeWaft, pathWithoutWaft } from './setup/fake-waft.js';
import { it, type RunScope } from './setup/state-dir.js';

// Every test drives real Git processes. measured: 0.3-2.1 s per case at a load average of 12 on 4 cores.
vi.setConfig({ testTimeout: 20_000 });

let directory: string, repo: string, bin: string, log: string, base: string, runs: RunScope;
const git = new WorktreeGit(new NodeProcessRunner());
const command = (...args: string[]) => git.text(repo, args, testInvocation());
const secret = 'TOKEN=do-not-save-me\n';

it.beforeEach(async ({ stateDir, runs: scope }) => {
  runs = scope;
  directory = await realpath(stateDir);
  repo = join(directory, 'repo');
  bin = join(directory, 'bin');
  log = join(directory, 'log.txt');
  await mkdir(repo, { recursive: true });
  await command('init', '-q', '-b', 'main');
  await command('config', 'user.name', 'test');
  await command('config', 'user.email', 'test@localhost');
  await writeFile(join(repo, '.gitignore'), '.env\nconfig/dev.local\nnode_modules/\n*.log\n');
  await writeFile(join(repo, 'a.txt'), 'a\n');
  await command('add', '--all');
  await command('commit', '-qm', 'base');
  base = await command('rev-parse', 'HEAD');
  vi.stubEnv('PATH', await installFakeWaft(bin));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** Commit a `.worktreeinclude` for two ignored files, which the main worktree has. */
async function include(names = '.env\nconfig/dev.local\n') {
  await writeFile(join(repo, '.worktreeinclude'), names);
  await command('add', '--all');
  await command('commit', '-qm', 'include');
  base = await command('rev-parse', 'HEAD');
  await writeFile(join(repo, '.env'), secret);
  await mkdir(join(repo, 'config'), { recursive: true });
  await writeFile(join(repo, 'config', 'dev.local'), 'port=1\n');
}

type Work = (cwd: string, request: HarnessRequest) => Promise<unknown>;
interface Setup {
  readonly body?: (ctx: WorkflowContext) => Promise<unknown>;
  readonly work?: Record<string, Work>;
  readonly definition?: { readonly worktrees?: WorktreePolicy; readonly hooks?: WorkflowHooks };
  readonly options?: Partial<RunOptions>;
  readonly kind?: string;
}
const read = async (ctx: WorkflowContext, id = 'edit') =>
  (await ctx.claude.text(id, { prompt: 'x', worktree: true })).worktree;

/** A run whose agent does `work[stepId]`, and which can be resumed with other options. */
function start({ body = read, work = {}, definition = {}, options = {}, kind = 'test' }: Setup) {
  const invoked: string[] = [];
  const notices: string[] = [];
  const harness: Harness = {
    kind,
    async invoke(request) {
      invoked.push(request.call.stepId);
      await work[request.call.stepId]?.(request.cwd, request);
      return {
        text: 'done',
        sessionId: null,
        usage: { inputTokens: null, outputTokens: null, costUsd: null },
      };
    },
  };
  const stateDir = join(directory, 'runs');
  const workflow = defineWorkflow({
    name: 'preparation',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    ...definition,
    run: (ctx) => body(ctx),
  });
  const all = (changed: Partial<RunOptions>) => ({
    runId: 'run',
    cwd: repo,
    stateDir,
    harness,
    processRunner: new NodeProcessRunner(),
    ...changed,
    worktrees: { root: join(directory, 'caches'), ...changed.worktrees },
    configuration: {
      notice: (message: string) => {
        notices.push(message);
      },
      ...changed.configuration,
    },
  });
  return {
    invoked,
    notices,
    run: () => runs.run(workflow, { ...all(options), input: null }),
    resume: (changed = options) => runs.run(workflow, { ...all(changed), resume: true }),
    record: () => readRun({ stateDir, runId: 'run' }),
    inspect: async () => formatRunSummary((await inspectRun({ stateDir, runId: 'run' })).summary),
  };
}
const logged = async () =>
  existsSync(log) ? (await readFile(log, 'utf8')).split('\n').filter(Boolean) : [];
const waftCalls = async () =>
  existsSync(join(bin, 'waft.log'))
    ? (await readFile(join(bin, 'waft.log'), 'utf8')).split('\n').filter(Boolean)
    : [];
/** A hook that logs one line and runs `more`. */
const logs = (more = '') => ({ 'worktree.created': `echo hook >> '${log}'${more && `; ${more}`}` });
const caches = async (run: { record: ReturnType<typeof start>['record'] }) =>
  Object.values((await run.record()).worktrees?.caches ?? {});

describe('the order and the environment', () => {
  it('copies the files, runs the hook, then setup, then the agent, each in the new checkout', async () => {
    await include();
    vi.stubEnv('CLAUDECODE', '1');
    vi.stubEnv('GIT_AUTHOR_NAME', 'someone');
    vi.stubEnv('MY_TOKEN', 'mine');
    const seen = `[ -f .env ] && echo "hook $PWD $(cat | wc -c | tr -d ' ')" >> '${log}'; env > '${directory}/env.txt'; touch from-hook`;
    let checkout = '';
    const run = start({
      definition: { hooks: { 'worktree.created': seen } },
      options: {
        worktrees: {
          setup: async ({ path }) => {
            expect(existsSync(join(path, 'from-hook'))).toBe(true);
            await writeFile(log, `${await readFile(log, 'utf8')}setup\n`);
          },
        },
      },
      work: {
        async edit(cwd) {
          checkout = cwd;
          expect(await readFile(join(cwd, '.env'), 'utf8')).toBe(secret);
          await writeFile(log, `${await readFile(log, 'utf8')}agent\n`);
        },
      },
    });
    await run.run();
    expect(await logged()).toEqual([`hook ${checkout} 0`, 'setup', 'agent']);
    expect(await waftCalls()).toEqual([
      `copy --quiet --isolated --source ${repo} --dest ${checkout}`,
    ]);
    const env = Object.fromEntries(
      (await readFile(join(directory, 'env.txt'), 'utf8'))
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    expect(env).toMatchObject({
      MY_TOKEN: 'mine',
      QUIET_CHOIR_HOOK: 'worktree.created',
      QUIET_CHOIR_WORKTREE: checkout,
      QUIET_CHOIR_WORKTREE_BASE: base,
      QUIET_CHOIR_WORKTREE_ACCESS: 'write',
      QUIET_CHOIR_SOURCE_CHECKOUT: repo,
      QUIET_CHOIR_MAIN_WORKTREE: repo,
      QUIET_CHOIR_RUN_ID: 'run',
      QUIET_CHOIR_STEP_ID: 'edit',
      QUIET_CHOIR_ATTEMPT: '1',
    });
    expect(env).not.toHaveProperty('CLAUDECODE');
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME');
  });

  it('prepares the checkouts of commands and local steps too, and tells a hook of a reader', async () => {
    await include();
    const run = start({
      definition: {
        hooks: { 'worktree.created': `echo "$QUIET_CHOIR_WORKTREE_ACCESS" >> '${log}'; touch new` },
      },
      async body(ctx) {
        const { stdout } = await ctx.exec('test', ['cat', '.env', 'new'], { worktree: true });
        const step = await ctx.step('probe', {
          input: null,
          schema: z.string(),
          worktree: true,
          run: ({ cwd }) => readFile(join(cwd, '.env'), 'utf8'),
        });
        const receipt = await ctx.claude.text('look', {
          prompt: 'x',
          worktree: { access: 'read' },
        });
        return [stdout, step, receipt.worktree.commit];
      },
    });
    expect((await run.run()).output).toEqual([secret, secret, null]);
    expect(await logged()).toEqual(['write', 'write', 'read']);
  });
});

describe('ignored files', () => {
  it('needs no waft and says nothing without a .worktreeinclude', async () => {
    vi.stubEnv('PATH', pathWithoutWaft());
    await writeFile(join(repo, '.env'), secret);
    const run = start({
      work: { edit: (cwd) => expect(readFile(join(cwd, '.env'))).rejects.toThrow('ENOENT') },
    });
    const { warnings } = await run.run();
    expect([warnings, run.notices, (await run.record()).configuration]).toEqual([
      undefined,
      [],
      undefined,
    ]);
  });

  it('names the copied files once in a run and per checkout, never their contents', async () => {
    await include();
    const run = start({
      body: async (ctx) => {
        await Promise.all(['one', 'two'].map((id) => read(ctx, id)));
        return null;
      },
    });
    await run.run();
    expect(run.notices).toEqual([
      'Copied ignored files into new checkouts with waft: .env, config/dev.local. Agents there can read them.',
    ]);
    const copied = { names: ['.env', 'config/dev.local'] };
    expect(await caches(run)).toMatchObject([
      { state: 'removed', copied },
      { state: 'removed', copied },
    ]);
    expect(JSON.stringify(await run.record())).not.toContain('do-not-save-me');
    expect(
      (await run.inspect()).match(/ignored files copied into it: \.env, config\/dev\.local/gu),
    ).toHaveLength(2);
  });

  it('keeps a copied file out of the snapshot when the agent commits it', async () => {
    await include();
    const run = start({
      work: {
        async edit(cwd) {
          await writeFile(join(cwd, 'a.txt'), 'mine\n');
          await git.run(cwd, ['add', '-f', '--all'], testInvocation());
          await git.run(cwd, ['commit', '-qm', 'mine'], testInvocation());
        },
      },
    });
    const { output, warnings } = await run.run();
    expect(output).toMatchObject({ files: [{ path: 'a.txt', status: 'modified' }] });
    expect(warnings).toEqual([
      'Step edit added files that the preparation of its checkout had put there; its snapshot leaves them out: .env, config/dev.local.',
    ]);
  });

  it('stops before the agent and before a checkout when waft is missing, and goes on once it is there', async () => {
    await include();
    const path = process.env['PATH'];
    vi.stubEnv('PATH', pathWithoutWaft());
    const run = start({
      body: async (ctx) => {
        const settled = await ctx.claude.text('edit', {
          prompt: 'x',
          worktree: true,
          retry: { maxAttempts: 3 },
          onError: 'return',
        });
        return settled.ok;
      },
    });
    const failure = await run.run().catch((error: unknown) => error);
    expect(String(failure)).toContain(
      'This repository has a .worktreeinclude. quiet-choir copies its files with waft (https://github.com/plx/waft), which is not on PATH. Install it, pass --worktree-files off, or pass another command.',
    );
    expect((await run.record()).steps['edit']).toMatchObject({
      status: 'failed',
      attempts: 1,
      attemptHistory: [{ errorKind: 'configuration' }],
    });
    expect(await caches(run)).toEqual([]);
    vi.stubEnv('PATH', path);
    expect((await run.resume()).output).toBe(true);
    expect(run.invoked).toEqual(['edit']);
  });

  it('runs waft, but not another command, under the lock of worktree administration', async () => {
    await include();
    // The real waft reads every linked worktree, and fails while Git adds or removes one.
    const list = `ls "$QUIET_CHOIR_SOURCE_CHECKOUT/.git/quiet-choir" >> '${log}'; echo done >> '${log}'`;
    await writeFile(join(bin, 'waft'), `#!/bin/sh\n${list}\n`);
    await start({}).run();
    expect(await logged()).toEqual(['worktree-admin.lock', 'done']);
    await rm(log);
    await rm(join(directory, 'runs'), { recursive: true });
    await start({ options: { worktrees: { files: { shell: list } } } }).run();
    expect(await logged()).toEqual(['done']);
  });

  it("copies nothing with 'off'", async () => {
    await include();
    vi.stubEnv('PATH', pathWithoutWaft());
    const run = start({
      definition: { worktrees: { files: 'off' } },
      work: { edit: (cwd) => expect(readFile(join(cwd, '.env'))).rejects.toThrow('ENOENT') },
    });
    await run.run();
    expect(await waftCalls()).toEqual([]);
  });

  it('fails the run with the end of the output when waft fails', async () => {
    await include();
    await writeFile(join(repo, 'waft-fails'), '');
    const run = start({});
    await expect(run.run()).rejects.toThrow(
      /waft could not copy the ignored files into the new checkout .*, so the step did not start: it exited with 3\. The end of its stderr: no space left Fix the cause and resume\. --worktree-files off copies nothing\./u,
    );
    expect(run.invoked).toEqual([]);
  });

  it.for([
    ['a shell command', { shell: 'cp "$QUIET_CHOIR_SOURCE_CHECKOUT/.env" .' }],
    ['an argument list', ['sh', '-c', 'cp "$QUIET_CHOIR_MAIN_WORKTREE/.env" .']],
  ] as const)('runs %s instead of waft, also without a .worktreeinclude', async ([, files]) => {
    await writeFile(join(repo, '.env'), secret);
    const run = start({
      options: { worktrees: { files } },
      work: {
        edit: async (cwd) => {
          expect(await readFile(join(cwd, '.env'), 'utf8')).toBe(secret);
        },
      },
    });
    await run.run();
    expect(run.invoked).toEqual(['edit']);
    expect(await waftCalls()).toEqual([]);
    expect(run.notices[0]).toMatch(/^Copied ignored files into new checkouts with .*: \.env\./u);
  });

  it('copies from the main worktree when the run starts in a linked one', async () => {
    await include();
    const linked = join(directory, 'linked');
    await command('worktree', 'add', '-q', linked);
    await writeFile(join(linked, '.env'), 'other\n');
    const run = start({
      options: { cwd: linked, hooks: logs('echo "$QUIET_CHOIR_MAIN_WORKTREE" >> "$LOG"') },
      work: {
        edit: async (cwd) => {
          expect(await readFile(join(cwd, '.env'), 'utf8')).toBe(secret);
        },
      },
    });
    vi.stubEnv('LOG', log);
    await run.run();
    expect(await logged()).toEqual(['hook', repo]);
  });

  it.for(['bare', 'without the file'])(
    'warns once and copies nothing when the main worktree is %s',
    async (main) => {
      await include();
      const linked = join(directory, 'linked');
      if (main === 'bare') {
        const bare = join(directory, 'bare.git');
        await command('clone', '-q', '--bare', repo, bare);
        await git.text(bare, ['worktree', 'add', '-q', linked], testInvocation());
      } else {
        await command('worktree', 'add', '-q', linked);
        await rm(join(repo, '.worktreeinclude'));
      }
      vi.stubEnv('PATH', pathWithoutWaft());
      const run = start({
        options: { cwd: linked },
        body: async (ctx) => {
          await read(ctx, 'one');
          await read(ctx, 'two');
          return null;
        },
      });
      expect((await run.run()).warnings).toEqual([
        `The checkout in which the run was started has a .worktreeinclude, but no ignored files are copied into new checkouts: waft copies only from the repository's main worktree, and ${main === 'bare' ? 'this repository is bare' : `${repo} has no such file`}. To copy them anyway, pass a command with --worktree-files.`,
      ]);
    },
  );
});

describe('the hook worktree.created', () => {
  it('says when it starts and ends, and leaves its files out of the snapshot', async () => {
    const run = start({
      definition: { hooks: logs('mkdir -p node_modules gen; touch node_modules/x gen/y') },
      work: { edit: (cwd) => writeFile(join(cwd, 'a.txt'), 'mine\n') },
    });
    const { output, warnings } = await run.run();
    expect(output).toMatchObject({ files: [{ path: 'a.txt', status: 'modified' }] });
    expect(warnings).toBeUndefined();
    expect(run.notices).toEqual([
      expect.stringMatching(
        /^edit: started worktree\.created: echo hook >> .* \(workflow file\)$/u,
      ),
      expect.stringMatching(/^edit: finished worktree\.created in \d+\.\ds$/u),
    ]);
  });

  it.for([
    [
      'an exit code',
      'echo out; echo "$(printf %2000s | tr " " x)END" >&2; exit 7',
      'it exited with 7. The end of its stderr: x',
    ],
    ['a signal', 'kill -9 $$', 'it was stopped by SIGKILL.'],
  ])(
    'fails the run for good on %s, although the call retries and settles',
    async ([, fails = '', text = '']) => {
      const run = start({
        definition: { hooks: logs(fails) },
        body: async (ctx) =>
          ctx.claude.text('edit', {
            prompt: 'x',
            worktree: true,
            retry: { maxAttempts: 3 },
            onError: 'return',
          }),
      });
      const failure = await run.run().catch((error: unknown) => error);
      expect(String(failure)).toContain(text);
      expect(String(failure)).toContain("--hook 'worktree.created=COMMAND' replaces the hook");
      expect(run.invoked).toEqual([]);
      expect(await logged()).toEqual(['hook']);
      const step = (await run.record()).steps['edit'];
      expect(step).toMatchObject({ status: 'failed', attempts: 1 });
      if (text.includes('END')) expect(step?.error).toContain(`${'x'.repeat(1021)}END`);
      // Without the hook the step runs in a new checkout.
      expect((await run.resume({ hooks: { 'worktree.created': null } })).output).toMatchObject({
        ok: true,
      });
    },
  );

  it('stops a hook at its own time limit', async () => {
    const run = start({
      definition: {
        hooks: { 'worktree.created': { command: ['sleep', '60'], timeoutMs: 200 } },
      },
    });
    await expect(run.run()).rejects.toThrow(
      /Hook worktree\.created: \["sleep","60"\] \(workflow file\) failed in the new checkout .*: sleep exceeded its 200ms deadline\./u,
    );
    expect(run.invoked).toEqual([]);
  });

  it('records a cancellation during the hook as one', async () => {
    const controller = new AbortController();
    const run = start({
      definition: { hooks: logs('sleep 60') },
      options: { signal: controller.signal },
    });
    const outcome = run.run().catch((error: unknown) => error);
    await vi.waitFor(
      async () => {
        expect(await logged()).toEqual(['hook']);
      },
      { timeout: 10_000 },
    );
    controller.abort();
    expect(await outcome).not.toBeInstanceOf(ConfigurationError);
    expect(await run.record()).toMatchObject({
      status: 'cancelled',
      steps: { edit: { status: 'cancelled' } },
    });
  });

  it('lets the agents that already run finish, and saves them', async () => {
    let finish = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const run = start({
      definition: { hooks: logs('[ "$QUIET_CHOIR_STEP_ID" = good ] || { sleep 1; exit 1; }') },
      body: (ctx) => Promise.all([read(ctx, 'good'), read(ctx, 'bad')]),
      work: { good: () => gate },
    });
    const outcome = run.run().catch((error: unknown) => error);
    await vi.waitFor(
      async () => {
        expect((await run.record()).steps['bad']?.status).toBe('failed');
      },
      {
        timeout: 10_000,
      },
    );
    finish();
    expect(String(await outcome)).toContain('exited with 1');
    expect((await run.record()).steps['good']?.status).toBe('completed');
  });

  it('restores the tracked files that it changed, with a warning', async () => {
    const run = start({
      definition: {
        hooks: {
          'worktree.created':
            'echo changed > a.txt; rm .gitignore; touch new; git add new; git -c user.name=h -c user.email=h@localhost commit -qm hook; echo again > a.txt; touch .env',
        },
      },
      work: {
        async edit(cwd) {
          expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('a\n');
          expect(existsSync(join(cwd, 'new'))).toBe(false);
          await writeFile(join(cwd, 'b.txt'), 'b\n');
        },
      },
    });
    const { output, warnings } = await run.run();
    expect(output).toMatchObject({ base, files: [{ path: 'b.txt', status: 'added' }] });
    expect(warnings).toEqual([
      'Step edit: the hook worktree.created changed tracked files: .gitignore, a.txt, new and moved HEAD. The runtime restored the starting commit. What prepares a checkout may only add files that Git ignores or does not track.',
    ]);
  });
});

describe('a hook that moves what the checkout stands on', () => {
  const checkedOut = (branch: string) =>
    `checked out the branch ${branch}. The runtime restored the starting commit. What prepares a checkout may only add files that Git ignores or does not track.`;

  it.for([
    ['a branch with a commit of its own', 'develop', 'git checkout -q develop'],
    ['a branch that it made at the starting commit', 'work', 'git switch -q -c work'],
  ])('never moves %s', async ([, branch = '', hook = '']) => {
    await command('checkout', '-q', '-b', 'develop');
    await writeFile(join(repo, 'a.txt'), 'develop\n');
    await command('commit', '-qam', 'work on develop');
    const own = await command('rev-parse', 'develop');
    await command('checkout', '-q', 'main');
    const run = start({
      definition: { hooks: { 'worktree.created': hook } },
      work: {
        async edit(cwd) {
          expect(await readFile(join(cwd, 'a.txt'), 'utf8')).toBe('a\n');
          await writeFile(join(cwd, 'b.txt'), 'b\n');
          await git.run(cwd, ['add', '--all'], testInvocation());
          await git.run(cwd, ['commit', '-qm', 'mine'], testInvocation());
        },
      },
    });
    const { output, warnings } = await run.run();
    expect(output).toMatchObject({ base, files: [{ path: 'b.txt', status: 'added' }] });
    // Neither the runtime nor the agent, whose HEAD is detached, commits to it.
    expect(await command('rev-parse', branch)).toBe(branch === 'develop' ? own : base);
    expect(warnings).toEqual([expect.stringContaining(checkedOut(branch))]);
  });

  it('is told the same about the command that copies files', async () => {
    const run = start({
      options: { worktrees: { files: { shell: 'git checkout -q --orphan new' } } },
    });
    const { output, warnings } = await run.run();
    expect(output).toMatchObject({ base, commit: null });
    expect(warnings).toEqual([
      expect.stringContaining(
        `the command that copies ignored files (git checkout -q --orphan new) ${checkedOut('new')}`,
      ),
    ]);
  });

  /** A submodule `sub` at its first commit, whose repository has a second one. */
  async function submodule() {
    const source = join(directory, 'source');
    const other = (...args: string[]) => git.text(source, args, testInvocation());
    await mkdir(source);
    await other('init', '-q', '-b', 'main');
    await other('config', 'user.name', 'test');
    await other('config', 'user.email', 'test@localhost');
    await writeFile(join(source, 's.txt'), 'first\n');
    await other('add', '--all');
    await other('commit', '-qm', 'first');
    await command('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', source, 'sub');
    await command('commit', '-qm', 'submodule');
    base = await command('rev-parse', 'HEAD');
    await writeFile(join(source, 's.txt'), 'second\n');
    await other('commit', '-qam', 'second');
  }
  it.for([
    ['', undefined, 'none'],
    ['--remote', 'changed tracked files: sub.', 'none'],
    // Such a setting hides the change from a plain `git status`.
    ['--remote', 'changed tracked files: sub.', 'all'],
  ])(
    'leaves a submodule at its recorded commit after `update --init %s`',
    async ([remote = '', text, ignore = '']) => {
      await submodule();
      await command('config', 'submodule.sub.ignore', ignore);
      const run = start({
        definition: {
          hooks: {
            'worktree.created': `git -c protocol.file.allow=always submodule --quiet update --init ${remote} sub`,
          },
        },
        work: {
          edit: async (cwd) => {
            expect(await readFile(join(cwd, 'sub', 's.txt'), 'utf8')).toBe('first\n');
          },
        },
      });
      const { output, warnings } = await run.run();
      expect(run.invoked).toEqual(['edit']);
      expect(output).toMatchObject({ commit: null, files: [] });
      if (text === undefined) expect(warnings).toBeUndefined();
      else expect(warnings).toEqual([expect.stringContaining(text)]);
    },
  );

  it('stops before the agent when it cannot put a submodule back', async () => {
    await submodule();
    // Another repository in its place, which does not have the recorded commit.
    const run = start({
      definition: {
        hooks: {
          'worktree.created':
            'git init -q sub; git -C sub -c user.name=h -c user.email=h@localhost commit -q --allow-empty -m other',
        },
      },
    });
    const failure = await run.run().catch((error: unknown) => error);
    expect((await run.record()).steps['edit']?.attemptHistory).toMatchObject([
      { errorKind: 'configuration' },
    ]);
    expect(String(failure)).toMatch(
      /The hook worktree\.created changed tracked files: sub in the new checkout .*, and the runtime could not restore the starting commit, so the step did not start: .*nonexistent object/u,
    );
    expect(run.invoked).toEqual([]);
    expect((await run.record()).worktreeWarnings ?? []).toEqual([]);
  });
});

it('does not blame the hook for a file that Git would only store in another form', async () => {
  await writeFile(join(repo, 'crlf.txt'), 'one\r\n');
  await command('add', '--all');
  await command('commit', '-qm', 'crlf');
  await writeFile(join(repo, '.gitattributes'), '*.txt text\n');
  await command('add', '.gitattributes');
  await command('commit', '-qm', 'attributes');
  // The new time makes Git compare the contents, and it then calls the file modified.
  const run = start({ options: { hooks: { 'worktree.created': 'touch -d 2001-01-01 crlf.txt' } } });
  // Git says the same about the source checkout, whose warning is not about the hook.
  expect((await run.run()).warnings ?? []).not.toContainEqual(
    expect.stringContaining('changed tracked files'),
  );
});

describe('a handle', () => {
  const steps =
    (...ids: string[]) =>
    async (ctx: WorkflowContext) => {
      const tree = await ctx.worktree('tree');
      let change;
      for (const id of ids)
        change = (await ctx.claude.text(id, { prompt: 'x', worktree: tree })).worktree;
      return change;
    };
  /** Leaves an ignored directory, an untracked link and an untracked directory. */
  const installs = () =>
    logs(
      'mkdir -p node_modules; touch node_modules/x; ln -s /nowhere deps; mkdir "odd [dir]*"; touch "odd [dir]*/y"',
    );
  const present = (cwd: string) => {
    expect(
      ['.env', 'node_modules/x', 'odd [dir]*/y'].map((name) => existsSync(join(cwd, name))),
    ).toEqual([true, true, true]);
  };

  it('is prepared once, and its reset keeps what the files and the hook put there', async () => {
    await include();
    let fail = true;
    const run = start({
      definition: { hooks: installs() },
      options: { worktrees: { keep: 'all' } },
      body: steps('one', 'two', 'three'),
      work: {
        async one(cwd) {
          present(cwd);
          await writeFile(join(cwd, 'a.txt'), 'one\n');
          await writeFile(join(cwd, '.env'), 'edited\n');
        },
        async two(cwd) {
          present(cwd);
          expect(await readFile(join(cwd, '.env'), 'utf8')).toBe('edited\n');
          await writeFile(join(cwd, 'left-over'), '');
          if (fail) throw new Error('stopped');
          // The link gets an ignore rule, so Git would refuse to be told to pass over it.
          await writeFile(
            join(cwd, '.gitignore'),
            `${await readFile(join(cwd, '.gitignore'), 'utf8')}deps\n`,
          );
        },
        async three(cwd) {
          present(cwd);
          await writeFile(join(cwd, 'c.txt'), 'c\n');
        },
      },
    });
    await expect(run.run()).rejects.toThrow('stopped');
    fail = false;
    const { output, warnings } = await run.resume();
    expect(await logged()).toEqual(['hook']);
    expect(await waftCalls()).toHaveLength(1);
    expect(output).toMatchObject({
      files: [
        { path: '.gitignore', status: 'modified' },
        { path: 'a.txt', status: 'modified' },
        { path: 'c.txt', status: 'added' },
        { path: 'left-over', status: 'added' },
      ],
    });
    expect(warnings).toBeUndefined();
    expect(await caches(run)).toMatchObject([
      {
        created: {
          steps: ['files', 'hook'],
          paths: ['deps', 'odd [dir]*', '.env', 'config/dev.local', 'node_modules'],
        },
        copied: { names: ['.env', 'config/dev.local'] },
      },
    ]);
  });

  it('is prepared again, with the files as they are then, after its checkout was removed', async () => {
    await include();
    let fail = true;
    const run = start({
      definition: { hooks: installs() },
      options: { worktrees: { keep: 'none' } },
      body: steps('one', 'two'),
      work: {
        one: (cwd) => writeFile(join(cwd, 'b.txt'), 'b\n'),
        async two(cwd) {
          if (fail) throw new Error('stopped');
          present(cwd);
          expect(await readFile(join(cwd, '.env'), 'utf8')).toBe('new\n');
          expect(existsSync(join(cwd, 'b.txt'))).toBe(true);
        },
      },
    });
    await expect(run.run()).rejects.toThrow('stopped');
    expect((await caches(run))[0]).not.toHaveProperty('created');
    fail = false;
    await writeFile(join(repo, '.env'), 'new\n');
    expect((await run.resume()).output).toMatchObject({ files: [{ path: 'b.txt' }] });
    expect(await logged()).toEqual(['hook', 'hook']);
  });

  it('makes the checkout again after a hook failed there, so that a corrected .env arrives', async () => {
    await include();
    // Neither part of the hook could run a second time in the same directory.
    const run = start({
      definition: { hooks: logs('mkdir node_modules && touch part && grep -q good .env') },
      body: steps('one'),
      work: {
        one: async (cwd) => {
          expect(await readFile(join(cwd, '.env'), 'utf8')).toBe('TOKEN=good\n');
        },
      },
    });
    await expect(run.run()).rejects.toThrow('exited with 1');
    const [kept] = await caches(run);
    expect(kept).toMatchObject({ state: 'ready', preparing: true });
    expect(existsSync(join(kept?.path ?? '', 'part'))).toBe(true);
    await writeFile(join(repo, '.env'), 'TOKEN=good\n');
    const { output } = await run.resume();
    const [again] = await caches(run);
    expect(again?.path).toBe(kept?.path);
    expect(again).not.toHaveProperty('preparing');
    expect(output).toMatchObject({ commit: null, files: [] });
    expect(await logged()).toEqual(['hook', 'hook']);
  });

  it('makes a new checkout again when setup failed there, but not one that an effect used', async () => {
    await include();
    let fail = 'tree';
    const run = start({
      definition: { hooks: logs('touch from-hook') },
      options: {
        worktrees: {
          keep: 'all',
          setup: ({ stepId }) => {
            if (stepId === fail) throw new Error(`setup of ${stepId}`);
          },
        },
      },
      body: steps('one', 'two'),
      work: {
        one: async (cwd) => {
          expect(await readFile(join(cwd, '.env'), 'utf8')).toBe('TOKEN=good\n');
          await writeFile(join(cwd, 'build.log'), 'one\n');
        },
        two: async (cwd) => {
          expect(await readFile(join(cwd, 'build.log'), 'utf8')).toBe('one\n');
          expect(existsSync(join(cwd, 'from-hook'))).toBe(true);
        },
      },
    });
    await expect(run.run()).rejects.toThrow('setup of tree');
    await writeFile(join(repo, '.env'), 'TOKEN=good\n');
    fail = 'two';
    await expect(run.resume()).rejects.toThrow('setup of two');
    expect(await logged()).toEqual(['hook', 'hook']);
    fail = '';
    await run.resume();
    expect(await logged()).toEqual(['hook', 'hook']);
    expect(await waftCalls()).toHaveLength(2);
  });

  it('keeps a used checkout, and does not repeat a new hook there, when setup fails after it', async () => {
    let fail = '';
    const run = start({
      body: steps('one', 'two'),
      work: {
        one: (cwd) => writeFile(join(cwd, 'build.log'), 'one\n'),
        async two(cwd) {
          if (fail === '') throw new Error('no node_modules');
          expect(await readFile(join(cwd, 'build.log'), 'utf8')).toBe('one\n');
        },
      },
      options: { worktrees: { keep: 'all' } },
    });
    await expect(run.run()).rejects.toThrow('no node_modules');
    const more = {
      hooks: logs('mkdir node_modules'),
      worktrees: {
        keep: 'all' as const,
        setup: () => {
          if (fail === 'setup') throw new Error('setup failed');
        },
      },
    };
    fail = 'setup';
    await expect(run.resume(more)).rejects.toThrow('setup failed');
    fail = 'nothing';
    await run.resume(more);
    expect(await logged()).toEqual(['hook']);
  });

  it('does not delete an unfinished checkout that somebody locked', async () => {
    const run = start({ definition: { hooks: logs('exit 1') }, body: steps('one') });
    await expect(run.run()).rejects.toThrow('exited with 1');
    const path = (await caches(run))[0]?.path ?? '';
    await command('worktree', 'lock', path);
    await expect(run.resume()).rejects.toThrow(
      `Worktree cache ${path} was not prepared completely and is locked. Unlock it with git worktree unlock to create it again.`,
    );
    expect(existsSync(path)).toBe(true);
    await command('worktree', 'unlock', path);
    await run.resume({ hooks: logs() });
    expect(run.invoked).toEqual(['one']);
  });

  it('runs a hook that only the resume has in a kept checkout, and keeps what steps left apart', async () => {
    let fail = true;
    const run = start({
      options: { worktrees: { keep: 'all' } },
      body: steps('one', 'two'),
      work: {
        one: async (cwd) => {
          await writeFile(join(cwd, 'build.log'), 'one\n');
        },
        async two(cwd) {
          if (fail) throw new Error('no node_modules');
          await git.run(cwd, ['add', '-f', 'build.log', '.env'], testInvocation());
        },
      },
    });
    await expect(run.run()).rejects.toThrow('no node_modules');
    fail = false;
    const { output, warnings } = await run.resume({
      worktrees: { keep: 'all' },
      hooks: logs('touch .env'),
    });
    expect(await logged()).toEqual(['hook']);
    // The step's own ignored file may be added; the hook's may not.
    expect(output).toMatchObject({ files: [{ path: 'build.log', status: 'added' }] });
    expect(warnings).toEqual([expect.stringMatching(/snapshot leaves them out: \.env\.$/u)]);
  });

  it('is not marked as prepared while the hook runs, so a killed run prepares it again', async () => {
    await include();
    const during = join(directory, 'during');
    const run = start({
      definition: { hooks: { 'worktree.created': `cp -R '${directory}/runs' '${during}'` } },
      options: { worktrees: { keep: 'all' } },
      body: steps('one'),
    });
    await run.run();
    const saved = await readRun({ stateDir: during, runId: 'run' });
    const [cache] = Object.values(saved.worktrees?.caches ?? {});
    expect(cache).toMatchObject({
      state: 'ready',
      copied: { names: ['.env', 'config/dev.local'] },
    });
    expect(cache).toHaveProperty('preparing', true);
    expect(cache).not.toHaveProperty('created');
    expect(cache).not.toHaveProperty('preparedPaths');
    const [done] = await caches(run);
    expect(done).toMatchObject({ created: { steps: ['files', 'hook'] } });
    expect(done).not.toHaveProperty('preparing');
  });
});

describe('the layers', () => {
  const text = async (run: ReturnType<typeof start>) =>
    (await run.inspect()).split('\n').filter((line) => /^(?:Hook|Worktree files)/u.test(line));

  it('lets RunOptions replace the workflow, saves both, and names them', async () => {
    const run = start({
      definition: { worktrees: { files: 'off' }, hooks: { 'worktree.created': 'exit 1' } },
      options: { hooks: { 'worktree.created': { command: ['touch', log], timeoutMs: 5000 } } },
    });
    await run.run();
    expect(existsSync(log)).toBe(true);
    expect((await run.record()).configuration).toEqual([
      { setting: 'worktrees.files', source: 'workflow', value: 'off', effective: true },
      {
        setting: 'hooks.worktree.created',
        source: 'workflow',
        value: { shell: 'exit 1' },
        effective: false,
      },
      {
        setting: 'hooks.worktree.created',
        source: 'options',
        value: ['touch', log],
        timeoutMs: 5000,
        effective: true,
      },
    ]);
    expect(await text(run)).toEqual([
      'Worktree files: off (workflow file)',
      `Hook worktree.created: ["touch","${log}"] (RunOptions; replaces exit 1 from workflow file)`,
    ]);
  });

  it('runs nothing from the workflow and copies nothing with a fixture harness, unless told to', async () => {
    await include();
    const setup = { definition: { hooks: logs() }, kind: 'fixture' };
    const run = start(setup);
    await run.run();
    expect([await logged(), await waftCalls()]).toEqual([[], []]);
    expect(await text(run)).toEqual([
      `Hook worktree.created: not used with a fixture harness (echo hook >> '${log}', workflow file)`,
    ]);
    await rm(join(directory, 'runs'), { recursive: true });
    await start({ ...setup, options: { hooks: logs(), worktrees: { files: 'auto' } } }).run();
    expect([await logged(), await waftCalls()]).toMatchObject([['hook'], { length: 1 }]);
  });

  it('counts a fixture harness also beside a named one, whose kind the run records', async () => {
    await include();
    vi.stubEnv('PATH', pathWithoutWaft());
    const codex = { kind: 'fixture', invoke: () => Promise.reject(new Error('unused')) };
    const run = start({
      definition: { hooks: logs() },
      kind: 'fixture',
      options: { adapters: { codex } },
    });
    await run.run();
    expect((await run.record()).harness?.kind).toMatch(/^registered:/u);
    expect([run.invoked, await logged()]).toEqual([['edit'], []]);
  });

  it('checks a project command each time before it starts, and refuses it without a check', async () => {
    const project = (hook: string) => ({
      layers: [
        {
          source: 'project' as const,
          path: '/r/quiet-choir.json',
          hooks: { 'worktree.created': hook },
        },
      ],
    });
    const body = steps2;
    const refused = start({ options: { configuration: project(`echo hook >> '${log}'`) }, body });
    await expect(refused.run()).rejects.toThrow('nothing here can check its approval');
    expect([await logged(), refused.invoked]).toEqual([[], []]);
    const checked: unknown[] = [];
    let approved = true;
    const checkApproval = (entry: { value: unknown }, gitDirectory: string) => {
      checked.push([entry.value, gitDirectory]);
      return approved
        ? Promise.resolve('2026-12-24T10:00:00.000Z')
        : Promise.reject(new ConfigurationError('revoked'));
    };
    const configuration = { ...project(`echo hook >> '${log}'`), checkApproval };
    await rm(join(directory, 'runs'), { recursive: true });
    const run = start({
      options: { configuration },
      body,
      work: {
        one: () => {
          approved = false;
          return Promise.resolve();
        },
      },
    });
    await expect(run.run()).rejects.toThrow('revoked');
    expect(run.invoked).toEqual(['one']);
    expect(await logged()).toEqual(['hook']);
    // Before the first checkout, before its hook, and before the second checkout.
    const check = [{ shell: `echo hook >> '${log}'` }, join(repo, '.git')];
    expect(checked).toEqual([check, check, check]);
    expect(await caches(run)).toHaveLength(1);
    expect(await text(run)).toEqual([
      `Hook worktree.created: echo hook >> '${log}' (/r/quiet-choir.json, not approved)`,
    ]);

    // The check before the checkout only saves work: a revoke after it still stops the command.
    await rm(join(directory, 'runs'), { recursive: true });
    let calls = 0;
    const late = start({
      options: {
        configuration: {
          ...configuration,
          checkApproval: () =>
            ++calls === 1
              ? Promise.resolve('2026-12-24T10:00:00.000Z')
              : Promise.reject(new ConfigurationError('revoked')),
        },
      },
      body,
    });
    await expect(late.run()).rejects.toThrow('revoked');
    expect([calls, late.invoked, await logged()]).toEqual([2, [], ['hook']]);
  });
  const steps2 = async (ctx: WorkflowContext) => {
    await read(ctx, 'one');
    await read(ctx, 'two');
    return null;
  };

  it("never repeats a finished step for another hook, and ignores a child's", async () => {
    const child = defineWorkflow({
      name: 'child',
      version: '1',
      input: z.null(),
      output: z.null(),
      worktrees: { files: { shell: 'exit 1' } },
      hooks: { 'worktree.created': 'exit 1' },
      run: async (ctx) => {
        await ctx.claude.text('inside', { prompt: 'x', worktree: true });
        return null;
      },
    });
    let fail = true;
    const run = start({
      definition: { hooks: logs() },
      body: async (ctx) => {
        await ctx.workflow('child', child, null);
        await ctx.step('gate', {
          input: null,
          schema: z.null(),
          run: () => {
            if (fail) throw new Error('gate');
            return null;
          },
        });
        return null;
      },
    });
    await expect(run.run()).rejects.toThrow('gate');
    fail = false;
    await run.resume({ hooks: { 'worktree.created': 'exit 1' }, worktrees: { files: 'off' } });
    expect(run.invoked).toHaveLength(1);
    expect(await logged()).toEqual(['hook']);
  });

  it.for([
    [{ hooks: { 'worktree.create': 'npm ci' } }, 'hooks names the unknown event "worktree.create"'],
    [{ hooks: { 'worktree.created': ' ' } }, 'must be a shell command'],
    [{ worktrees: { files: 'npm ci' } }, "worktrees.files must be 'auto', 'off'"],
  ])('refuses %j before any work', async ([options, message]) => {
    const run = start({ options: options as Partial<RunOptions> });
    await expect(run.run()).rejects.toThrow(message);
    expect(run.invoked).toEqual([]);
  });
});

// The fake is installed only inside a test, so this is the machine's own.
const realPath = process.env['PATH'];
const realWaft = (realPath ?? '').split(delimiter).some((entry) => existsSync(join(entry, 'waft')));

it.runIf(realWaft)('works with the real waft, when this machine has it', async () => {
  vi.stubEnv('PATH', realPath);
  await include('.env\nconfig/\nmissing\n');
  const run = start({
    work: {
      edit: async (cwd) => {
        expect(await readFile(join(cwd, '.env'), 'utf8')).toBe(secret);
      },
    },
  });
  expect((await run.run()).output).toMatchObject({ commit: null });
  expect(run.notices).toEqual([
    'Copied ignored files into new checkouts with waft: .env, config/dev.local. Agents there can read them.',
  ]);
});
