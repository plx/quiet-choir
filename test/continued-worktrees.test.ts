// A session that worked in a checkout goes on there (#23, ADR 0074): the next attempt gets the files as
// the last one left them, or a clean checkout and a new session. With a fake Claude Code or Codex
// (`test/bin/session-agent.mjs`), and real Git. test/continued-sessions.test.ts has everything that
// does not depend on a checkout.
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, vi } from 'vitest';

import {
  CliHarness,
  defineWorkflow,
  readRun,
  z,
  type AttemptRecord,
  type Harness,
  type JsonValue,
  type RunOptions,
  type RunRecord,
} from '../src/index.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import {
  continuedOptions,
  continuedWorkflow,
  home,
  log,
  preparations,
  repository,
  runId,
  type Scenario,
} from './continued-session-workflow.js';
import { it, type RunScope } from './setup/state-dir.js';

const report = (id: string): JsonValue => ({ report: { id } });
/** The same answer as the last message, for a call without the report tool. */
const text = (id: string): JsonValue => ({ text: JSON.stringify({ id }) });
const sh = (command: string): JsonValue => ({ sh: command });
const hang: JsonValue = { hang: true };
const again = { maxAttempts: 2, delayMs: 0, on: ['schema'] } as const;
const state = (root: string): string => join(root, 'state');
const attempts = ({ steps }: Pick<RunRecord, 'steps'>): AttemptRecord[] =>
  steps['call']?.attemptHistory ?? [];
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function repo(root: string): Promise<string> {
  const path = repository(root);
  await mkdir(path);
  git(path, 'init', '-q');
  git(path, 'config', 'user.name', 't');
  git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'tracked.txt'), 'original\n');
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'x');
  return path;
}

/** How the program was started each time: what it was told, where, and which files were there. */
async function starts(root: string): Promise<{ told: string; cwd: string; files: string[] }[]> {
  if (!existsSync(log(root))) return [];
  return (await readFile(log(root), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { told: string; cwd: string; files: string[] })
    .map((start) => ({ ...start, files: start.files.filter((name) => name !== '.git') }));
}

/** The checkouts of the run that are on disk now. */
async function checkouts(root: string): Promise<string[]> {
  const entries = await readdir(join(root, 'worktrees'), { recursive: true, withFileTypes: true });
  return entries.filter(({ name }) => name === '.git').map(({ parentPath }) => parentPath);
}

/** Run in an engine of its own until session `number` hangs, and kill the engine. */
async function crashed(scenario: Scenario, runs: RunScope, number = 1): Promise<void> {
  const child = runs.child(
    fork(
      fileURLToPath(new URL('./continued-session-child.mjs', import.meta.url)),
      [JSON.stringify(scenario), ...(number > 1 ? ['resume'] : [])],
      {
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        signal: runs.signal,
        killSignal: 'SIGKILL',
      },
    ),
  );
  let stderr = '';
  child.stderr?.on('data', (chunk) => (stderr += String(chunk)));
  const exited = once(child, 'exit');
  exited.catch(() => undefined);
  await vi.waitFor(
    async () => {
      expect(child.exitCode, stderr).toBeNull();
      expect(await readFile(`${log(scenario.root)}-hangs`, 'utf8')).toHaveLength(number);
      const run = await readRun({ stateDir: state(scenario.root), runId });
      expect(attempts(run).at(-1)?.sessionId).toEqual(expect.any(String));
    },
    { timeout: 20_000, interval: 50 },
  );
  child.kill('SIGKILL');
  expect((await exited)[1], stderr).toBe('SIGKILL');
}

const resumed = (scenario: Scenario, runs: RunScope, options: Partial<RunOptions> = {}) =>
  runs.run(continuedWorkflow(scenario), {
    ...continuedOptions(scenario),
    resume: true,
    ...options,
  });

// Each of these runs uses a real Git repository and starts a few programs. measured: 0.7-3.1 s alone
// at a load average of 11 on 4 cores, and once 5.4 s beside other tests.
const slow = { timeout: 20_000 };

describe('an attempt after the first', slow, () => {
  it.for([
    ['claude', 'fresh', 'report'],
    ['codex', 'fresh', 'report'],
    ['claude', 'handle', 'report'],
    ['codex', 'fresh', 'native'],
  ] as const)(
    'of %s goes on in its %s checkout with a %s answer, and the snapshot has what both sessions changed',
    async ([program, worktree, answer], { cwd: root, runs }) => {
      const source = await repo(root);
      const give = answer === 'native' ? text : report;
      const scenario: Scenario = {
        program,
        root,
        worktree,
        answer,
        hook: true,
        sessions: [
          [
            sh('echo one > one.txt; echo changed > tracked.txt; git add .'),
            sh('git -c user.name=a -c user.email=a@a commit -qam agent; echo x > left.txt'),
            give('T9'),
          ],
          [sh('rm left.txt; echo two > two.txt'), give('T1')],
        ],
        retry: again,
      };
      const run = await runs.run(continuedWorkflow(scenario), continuedOptions(scenario));
      expect(run.output).toEqual({
        output: { id: 'T1' },
        files: ['added one.txt', 'modified tracked.txt', 'added two.txt'],
      });
      const [first, second] = attempts(run);
      expect(second?.continues?.attempt).toBe(1);
      expect(second?.worktree?.path).toBe(first?.worktree?.path);
      const [one, two] = await starts(root);
      expect(one?.files).toEqual(['deps', 'prepared.txt', 'tracked.txt']);
      expect(two?.files).toEqual(['deps', 'left.txt', 'one.txt', 'prepared.txt', 'tracked.txt']);
      expect(two?.cwd).toBe(one?.cwd);
      expect(two?.told).toContain('Files may have changed since then.');
      // One snapshot, on the commit that the checkout was made from. Nothing prepared it twice.
      const { commit, base } = run.steps['call']?.worktree ?? {};
      expect(git(source, 'rev-parse', `${String(commit)}^`)).toBe(base);
      expect(git(source, 'show', `${String(commit)}:tracked.txt`)).toBe('changed');
      expect(await readFile(preparations(root), 'utf8')).toBe(worktree === 'handle' ? 'hss' : 'hs');
      expect(existsSync(first?.worktree?.path ?? '')).toBe(false);
      // Claude Code names a folder after the checkout. It is empty now.
      if (program === 'claude') expect(await readdir(join(home(root), 'projects'))).toEqual([]);
    },
  );

  // measured: 3-6 s alone at a load average of 13 on 4 cores, not yet in a full coverage run (tsx
  // compiles two engines)
  it(
    'goes on after two crashes of the engine, and a saved report still finishes the step',
    {
      timeout: 60_000,
    },
    async ({ cwd: root, runs }) => {
      const source = await repo(root);
      const scenario: Scenario = {
        program: 'codex',
        root,
        worktree: 'fresh',
        sessions: [
          // As when a killed program had just started Git.
          [sh('echo one > one.txt; touch "$(git rev-parse --git-path index.lock)"'), hang],
          [sh('echo two > two.txt'), { report: { id: 'T1' }, stay: true }, hang],
        ],
      };
      await crashed(scenario, runs);
      // The branch moves on, and the checkout does not.
      git(source, 'commit', '-q', '--allow-empty', '-m', 'later');
      await expect(resumed(scenario, runs)).rejects.toMatchObject({ code: 'run.orphans' });
      const { summary } = await inspectRun({ stateDir: state(root), runId });
      expect(summary.keptSessions).toEqual(['call']);

      await crashed(scenario, runs, 2);
      const left = await inspectRun({ stateDir: state(root), runId });
      expect(attempts(left.run)[1]?.continues?.attempt).toBe(1);
      // The report is of the second session, and its checkout was prepared for the first.
      expect(left.summary.savedReports).toEqual([{ stepId: 'call', accepted: true }]);
      const run = await resumed(scenario, runs, { killOrphans: true });
      expect(run.output).toEqual({
        output: { id: 'T1' },
        files: ['added one.txt', 'added two.txt'],
      });
      expect(await starts(root)).toHaveLength(2);
      expect(run.steps['call']?.worktree?.base).toBe(git(source, 'rev-parse', 'HEAD^'));
    },
  );

  it("leaves the index of the user's own worktree alone after a copy of its .git file", async ({
    cwd: root,
    runs,
  }) => {
    const source = await repo(root);
    const own = join(root, 'own');
    git(source, 'worktree', 'add', '-q', '--detach', own);
    // The user's Git is at work there at this moment.
    const lock = git(own, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock');
    await writeFile(lock, '');
    const scenario: Scenario = {
      program: 'claude',
      root,
      worktree: 'fresh',
      sessions: [[sh(`echo x > one.txt; cp '${own}/.git' .git`), report('T9')], [report('T1')]],
      retry: again,
    };
    const run = await runs.run(continuedWorkflow(scenario), continuedOptions(scenario));
    expect(run.output).toEqual({ output: { id: 'T1' }, files: ['added one.txt'] });
    expect(attempts(run)[1]?.continues?.attempt).toBe(1);
    expect(existsSync(lock)).toBe(true);
    expect(run.worktreeWarnings).toEqual([
      expect.stringMatching(/^An earlier session replaced the \.git file/u),
    ]);
  });

  it('keeps the checkout until the next one has started, also with keep none', async ({
    cwd: root,
    runs,
  }) => {
    await repo(root);
    const scenario: Scenario = {
      program: 'claude',
      root,
      worktree: 'fresh',
      keep: 'none',
      sessions: [[sh('echo x > one.txt'), report('T9')], [report('T8')], [report('T1')]],
      retry: again,
    };
    await expect(runs.run(continuedWorkflow(scenario), continuedOptions(scenario))).rejects.toThrow(
      'not T1',
    );
    expect((await starts(root))[1]?.files).toContain('one.txt');
    // The execution has ended, and with it the time that this policy gives a checkout.
    const { run: failed, summary } = await inspectRun({ stateDir: state(root), runId });
    expect(existsSync(attempts(failed)[1]?.worktree?.path ?? '')).toBe(false);
    // Nothing can go on with the conversations about it.
    expect(await readdir(join(home(root), 'projects'))).toEqual([]);
    expect(summary).not.toHaveProperty('keptSessions');
    const run = await resumed(scenario, runs, { maxStepAgentAttempts: null });
    expect(attempts(run)[2]?.newSession).toBe('its checkout is gone or was used again');
    expect(run.output).toEqual({ output: { id: 'T1' }, files: [] });
  });
});

describe('files that Git cannot capture', slow, () => {
  it.for([
    ['claude', 'report', 'Your last report cannot be used'],
    ['codex', 'native', 'This session ended before its answer was accepted'],
  ] as const)(
    'are named to the agent of %s after its %s answer, so that it can correct them',
    async ([program, answer, start], { cwd: root, runs }) => {
      await repo(root);
      const give = answer === 'native' ? text : report;
      const scenario: Scenario = {
        program,
        root,
        worktree: 'fresh',
        answer,
        sessions: [
          [sh('echo x > one.txt; mkdir nested; git -C nested init -q; touch nested/x'), give('T1')],
          [sh('rm -rf nested/.git'), give('T1')],
        ],
        retry: { maxAttempts: 2, delayMs: 0 },
      };
      const run = await runs.run(continuedWorkflow(scenario), continuedOptions(scenario));
      expect(run.output).toEqual({
        output: { id: 'T1' },
        files: ['added nested/x', 'added one.txt'],
      });
      const [first, second] = attempts(run);
      expect(first).toMatchObject({ errorKind: 'process', diagnostics: { captureFailed: true } });
      expect(second?.continues?.attempt).toBe(1);
      expect(second?.diagnostics).not.toHaveProperty('captureFailed');
      const told = (await starts(root))[1]?.told;
      expect(told).toContain(
        `${start} (reason: the files of its checkout could not be captured).\n`,
      );
      expect(told).toMatch(/correct that first:\nGit add failed: .*'nested\/'/su);
    },
  );
});

describe('a new session', slow, () => {
  it.for<[string, 'fresh' | 'handle', Partial<Scenario>, string]>(
    (['fresh', 'handle'] as const).flatMap((worktree) => [
      [
        'the call asks for one',
        worktree,
        { retry: { ...again, session: 'fresh' } },
        "retry.session is 'fresh'",
      ],
      [
        'the conversation is gone',
        worktree,
        {},
        'the conversation of attempt 1 is no longer on disk',
      ],
    ]),
  )(
    'gets a clean checkout when %s: %s',
    async ([, worktree, change, reason], { cwd: root, runs }) => {
      await repo(root);
      const scenario: Scenario = {
        program: 'claude',
        root,
        worktree,
        keep: 'none',
        sessions: [
          [sh('echo x > one.txt; echo x > tracked.txt'), report('T9')],
          [sh('echo x > two.txt'), report('T1')],
        ],
        retry: again,
        ...change,
      };
      const removed: string[] = [];
      const run = await runs.run(continuedWorkflow(scenario), {
        ...continuedOptions(scenario),
        onEvent: async ({ type }) => {
          if (type === 'step.failed') await rm(home(root), { recursive: true, force: true });
          if (type !== 'agent.started') return;
          const [first] = attempts(await readRun({ stateDir: state(root), runId }));
          const { path } = first?.worktree ?? {};
          if (first?.finishedAt && path !== undefined && !existsSync(path)) removed.push(path);
        },
      });
      const [first, second] = attempts(run);
      expect(second).toMatchObject({ status: 'completed', newSession: reason });
      expect(second).not.toHaveProperty('continues');
      expect(run.output).toEqual({ output: { id: 'T1' }, files: ['added two.txt'] });
      const [one, two] = await starts(root);
      expect(two).toMatchObject({ told: 'Do the task.', files: one?.files });
      if (worktree === 'handle') expect(two?.cwd).toBe(one?.cwd);
      else {
        expect(two?.cwd).toBe(second?.worktree?.path);
        // The policy keeps no failed checkout, and nothing went on in this one.
        expect(removed).toEqual([first?.worktree?.path]);
      }
    },
  );

  it('says where its conversation is when that depends on the directory', async ({
    cwd: root,
    runs,
  }) => {
    await repo(root);
    const cwds: string[] = [];
    const harness: Harness = {
      kind: 'custom',
      sessionFiles: ({ cwd }) => ({ directory: join(cwd, '.home'), patterns: ['{session}'] }),
      invoke: async ({ cwd }, { onSession }) => {
        cwds.push(cwd);
        await onSession?.(`session-${String(cwds.length)}`);
        throw new Error(`lost ${'x'.repeat(cwds.length)}`);
      },
    };
    const scenario: Scenario = {
      program: 'claude',
      root,
      worktree: 'fresh',
      sessions: [],
      retry: { maxAttempts: 2, delayMs: 0 },
    };
    await expect(
      runs.run(continuedWorkflow(scenario), { ...continuedOptions(scenario), harness }),
    ).rejects.toThrow('lost');
    const [first, second] = attempts(await readRun({ stateDir: state(root), runId }));
    expect(second?.newSession).toBe('the conversation of attempt 1 is no longer on disk');
    expect(cwds).toEqual([first?.worktree?.path, second?.worktree?.path]);
    expect(second?.conversation?.directory).toBe(join(cwds[1] ?? '', '.home'));
  });

  it.for([
    ['mv foo bar', ['renamed pkg/bar/x']],
    ['rm -r foo; touch foo', ['deleted pkg/foo/x', 'added pkg/foo']],
    ['rm -r foo; ln -s / foo', ['deleted pkg/foo/x', 'added pkg/foo']],
  ] as const)(
    'starts when the last one took its own working directory away: %s',
    async ([command, changed], { cwd: root, runs }) => {
      const source = await repo(root);
      await mkdir(join(source, 'pkg/foo'), { recursive: true });
      await writeFile(join(source, 'pkg/foo/x'), 'a file of its own\n');
      git(source, 'add', '.');
      git(source, 'commit', '-q', '-m', 'pkg');
      const scenario: Scenario = {
        program: 'claude',
        root,
        worktree: 'fresh',
        cwd: 'pkg/foo',
        sessions: [
          [sh(`cd ..; ${command}`), report('T9')],
          [sh('echo x > two.txt'), report('T1')],
          [sh(`cd ..; ${command}`), report('T9')],
        ],
        retry: again,
      };
      const run = await runs.run(continuedWorkflow(scenario), continuedOptions(scenario));
      expect(attempts(run)[1]?.newSession).toBe('its working directory is gone');
      expect((await starts(root)).map(({ files }) => files)).toEqual([['x'], ['x']]);
      expect(run.output).toEqual({ output: { id: 'T1' }, files: ['added pkg/foo/two.txt'] });
      // Only a program needs the directory. A saved report finishes the step without one.
      const other = {
        ...scenario,
        sessions: scenario.sessions.slice(2),
        retry: { maxAttempts: 1 },
      };
      const options = { ...continuedOptions(other), runId: 'reported' };
      await expect(runs.run(continuedWorkflow(other), options)).rejects.toThrow('not T1');
      const Loose = z.object({ id: z.string() });
      const finished = await runs.run(continuedWorkflow(other, Loose), {
        ...options,
        resume: true,
      });
      expect(finished.output).toMatchObject({ output: { id: 'T9' } });
      expect((finished.output as { files: string[] }).files.sort()).toEqual([...changed].sort());
      expect(await starts(root)).toHaveLength(3);
    },
  );

  it('starts when the last one destroyed what Git knows about its checkout', async ({
    cwd: root,
    runs,
  }) => {
    const source = await repo(root);
    const own = join(root, 'own');
    git(source, 'worktree', 'add', '-q', '--detach', own);
    const scenario: Scenario = {
      program: 'claude',
      root,
      worktree: 'fresh',
      sessions: [
        [sh(`rm -r "$(git rev-parse --git-dir)"; cp '${own}/.git' .git`), report('T1')],
        [report('T1')],
      ],
    };
    await expect(runs.run(continuedWorkflow(scenario), continuedOptions(scenario))).rejects.toThrow(
      'the checkout has no registration of its own',
    );
    const run = await resumed(scenario, runs);
    const [first, second] = attempts(run);
    // The error is one of the configuration, but there was a session, and it has been paid for.
    expect(first?.errorKind).toBe('configuration');
    expect(first?.sessionId).toEqual(expect.any(String));
    expect(first).not.toHaveProperty('endedBy');
    expect(second?.newSession).toBe('its checkout is gone or was used again');
    expect(run.output).toEqual({ output: { id: 'T1' }, files: [] });
  });

  it('starts when another step has used the handle since', async ({ cwd: root, runs }) => {
    await repo(root);
    const scenario: Scenario = {
      program: 'codex',
      root,
      sessions: [
        [sh('echo x > one.txt; sleep 0.5'), report('T9')],
        [sh('echo x > two.txt'), report('T1')],
      ],
      worktree: 'handle',
      retry: again,
    };
    const call = continuedWorkflow(scenario);
    let started: (() => void) | undefined;
    const session = new Promise<void>((resolve) => (started = resolve));
    const run = await runs.run(
      defineWorkflow({
        ...call,
        run: async (ctx, input) => {
          const result = call.run(ctx as never, input);
          await session;
          const tree = (await readRun({ stateDir: state(root), runId })).steps['tree']?.output;
          await ctx.exec('rival', ['sh', '-c', 'echo x > rival.txt'], { worktree: tree as never });
          return result;
        },
      }),
      {
        ...continuedOptions(scenario),
        onEvent: ({ type }) => {
          if (type === 'agent.started') started?.();
        },
      },
    );
    expect(attempts(run)[1]?.newSession).toBe('its checkout is gone or was used again');
    // The rival saw nothing of the failed session, and the new session has what the rival left.
    expect((await starts(root))[1]?.files).toEqual(['prepared.txt', 'rival.txt', 'tracked.txt']);
    expect(run.output).toEqual({
      output: { id: 'T1' },
      files: ['added rival.txt', 'added two.txt'],
    });
  });

  it('gets the preparation that a resume brings', async ({ cwd: root, runs }) => {
    await repo(root);
    const scenario: Scenario = {
      program: 'claude',
      root,
      worktree: 'fresh',
      sessions: [[sh('echo x > one.txt'), report('T9')], [report('T1')]],
    };
    await expect(runs.run(continuedWorkflow(scenario), continuedOptions(scenario))).rejects.toThrow(
      'not T1',
    );
    const run = await resumed({ ...scenario, hook: true }, runs);
    expect(attempts(run)[1]?.newSession).toBe('its checkout lacks what prepares a new one now');
    expect((await starts(root))[1]?.files).toEqual(['deps', 'prepared.txt', 'tracked.txt']);
  });
});

describe('a call that may only read', slow, () => {
  it.for(['report', 'native'] as const)(
    'goes on only in a checkout that is as it was before the first session, with a %s answer',
    async (answer, { cwd: root, runs }) => {
      await repo(root);
      const give = answer === 'native' ? text : report;
      const scenario: Scenario = {
        program: 'codex',
        root,
        worktree: 'read',
        answer,
        sessions: [
          [sh('echo x > stray.txt'), give('T9')],
          [give('T9')],
          [sh('echo x > stray.txt'), give('T1')],
          // `git add` refuses it, so nobody can say what changed.
          [sh('mkdir nested; git -C nested init -q; touch nested/x'), give('T9')],
          [give('T1')],
        ],
      };
      const execute = (resume: boolean) =>
        runs.run(continuedWorkflow(scenario), {
          ...continuedOptions(scenario),
          maxStepAgentAttempts: null,
          resume,
        });
      const kept = async () => (await inspectRun({ stateDir: state(root), runId })).summary;
      const changed = 'its read-only checkout was changed';
      await expect(execute(false)).rejects.toThrow('not T1');
      // The result of a session that goes on there would be refused, so none does.
      await expect(execute(true)).rejects.toThrow('not T1');
      expect(await kept()).toMatchObject({ keptSessions: ['call'] });
      await expect(execute(true)).rejects.toThrow(
        'declared read access but changed its checkout: added stray.txt',
      );
      // The record knows it already.
      expect(await kept()).not.toHaveProperty('keptSessions');
      await expect(execute(true)).rejects.toThrow('not T1');
      const run = await execute(true);
      expect(attempts(run).map(({ newSession }) => newSession)).toEqual([
        undefined,
        changed,
        undefined,
        changed,
        changed,
      ]);
      expect(attempts(run)[2]?.continues?.attempt).toBe(2);
      expect(run.output).toEqual({ output: { id: 'T1' }, files: [] });
    },
  );
});

describe("a checkout that keep: 'none' does not keep", slow, () => {
  it('goes at once when no session began there', async ({ cwd: root, runs }) => {
    await repo(root);
    const scenario: Scenario = {
      program: 'claude',
      root,
      worktree: 'fresh',
      keep: 'none',
      sessions: [],
      retry: { maxAttempts: 3, delayMs: 0 },
    };
    const present: number[] = [];
    await expect(
      runs.run(continuedWorkflow(scenario), {
        ...continuedOptions(scenario),
        harness: new CliHarness({ claudeBinary: join(root, 'nothing') }),
        onEvent: async ({ type }) => {
          if (type === 'agent.started') present.push((await checkouts(root)).length);
        },
      }),
    ).rejects.toThrow('Cannot start');
    expect(present).toEqual([1, 1, 1]);
    const failed = await readRun({ stateDir: state(root), runId });
    expect(attempts(failed).map(({ endedBy }) => endedBy)).toEqual(
      Array.from({ length: 3 }, () => 'no-session'),
    );
  });

  it('stays when a program could not start where an earlier session had worked', async ({
    cwd: root,
    runs,
  }) => {
    await repo(root);
    const scenario: Scenario = {
      program: 'claude',
      root,
      worktree: 'fresh',
      keep: 'none',
      sessions: [[sh('echo x > one.txt'), report('T9')], [], [report('T1')]],
      retry: { maxAttempts: 3, delayMs: 0, on: ['schema', 'process'] },
    };
    const options = continuedOptions(scenario);
    const cli = options.harness;
    if (!cli) throw new Error('no harness');
    const invoke = cli.invoke.bind(cli);
    const missing = Object.assign(new Error('spawn x ENOENT'), {
      code: 'ENOENT',
      syscall: 'spawn x',
    });
    vi.spyOn(cli, 'invoke').mockImplementation((request, invocation) =>
      invocation.attempt === 2 ? Promise.reject(missing) : invoke(request, invocation),
    );
    const run = await runs.run(continuedWorkflow(scenario), options);
    expect(attempts(run)[1]?.endedBy).toBe('no-session');
    expect(attempts(run)[2]?.continues?.attempt).toBe(1);
    expect(run.output).toEqual({ output: { id: 'T1' }, files: ['added one.txt'] });
  });

  it.for([true, false])(
    'takes the conversation about it along, unless a program may still write to it: %s',
    async (alive, { cwd: root, runs }) => {
      await repo(root);
      const path = join(root, 'the-session.jsonl');
      const harness: Harness = {
        kind: 'custom',
        sessionFiles: () => ({ directory: root, patterns: ['{session}.jsonl'] }),
        invoke: async (_request, invocation) => {
          // This process stands for a program that is still alive when its call has ended.
          if (alive)
            await invocation.trackProcess({
              pid: process.ppid,
              pgid: null,
              binary: 'claude',
              cwd: root,
              startedAt: new Date().toISOString(),
              osStartTime: null,
            });
          await invocation.onSession?.('the-session');
          await writeFile(path, 'x');
          throw new Error('lost');
        },
      };
      const scenario: Scenario = {
        program: 'claude',
        root,
        worktree: 'fresh',
        keep: 'none',
        sessions: [],
        answer: 'native',
      };
      await expect(
        runs.run(continuedWorkflow(scenario), { ...continuedOptions(scenario), harness }),
      ).rejects.toThrow('lost');
      const failed = await readRun({ stateDir: state(root), runId });
      expect(existsSync(attempts(failed)[0]?.worktree?.path ?? '')).toBe(false);
      expect(existsSync(path)).toBe(alive);
      expect(attempts(failed)[0]?.conversation !== undefined).toBe(alive);
    },
  );
});
