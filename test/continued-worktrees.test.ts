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
  defineWorkflow,
  readRun,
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
    ['claude', 'fresh'],
    ['codex', 'fresh'],
    ['claude', 'handle'],
  ] as const)(
    'of %s goes on in its %s checkout, and the snapshot has what both sessions changed',
    async ([program, worktree], { cwd: root, runs }) => {
      const source = await repo(root);
      const scenario: Scenario = {
        program,
        root,
        worktree,
        hook: true,
        sessions: [
          [
            sh('echo one > one.txt; echo changed > tracked.txt; git add .'),
            sh('git -c user.name=a -c user.email=a@a commit -qam agent; echo x > left.txt'),
            report('T9'),
          ],
          [sh('rm left.txt; echo two > two.txt'), report('T1')],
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
  it('goes on in its checkout, which must be as it was before the first session', async ({
    cwd: root,
    runs,
  }) => {
    await repo(root);
    const scenario: Scenario = {
      program: 'claude',
      root,
      worktree: 'read',
      sessions: [
        [sh('echo x > stray.txt'), report('T9')],
        [report('T1')],
        [report('T9')],
        [report('T1')],
      ],
    };
    const options = { ...continuedOptions(scenario), maxStepAgentAttempts: null };
    await expect(runs.run(continuedWorkflow(scenario), options)).rejects.toThrow('not T1');
    await expect(resumed(scenario, runs)).rejects.toThrow(
      'declared read access but changed its checkout: added stray.txt',
    );
    const { run: failed, summary } = await inspectRun({ stateDir: state(root), runId });
    expect(attempts(failed)[1]).toMatchObject({
      errorKind: 'permission',
      continues: { attempt: 1 },
    });
    // The stray file is still there, so nothing can go on in that checkout.
    expect(summary).not.toHaveProperty('keptSessions');
    await expect(resumed(scenario, runs)).rejects.toThrow('not T1');
    const run = await resumed(scenario, runs);
    expect(attempts(run)[2]?.newSession).toBe('its read-only checkout may have changed');
    expect(attempts(run)[3]?.continues?.attempt).toBe(3);
    expect(run.output).toEqual({ output: { id: 'T1' }, files: [] });
  });
});
