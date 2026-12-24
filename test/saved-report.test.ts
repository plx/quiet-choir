// A resume that finishes an agent step with the report of its last session (#23, ADR 0071): after a
// crash of the engine, and after a change of only the schema. The engine really dies here, while a
// fake Claude Code or Codex (`test/bin/report-agent.mjs`) is still running.
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, vi } from 'vitest';

import {
  checkResume,
  ConfigurationError,
  defineWorkflow,
  HarnessError,
  NodeProcessRunner,
  readRun,
  summarizeUsage,
  z,
  type ClaudeOptions,
  type ErrorKind,
  type Harness,
  type HarnessInvocation,
  type HarnessResponse,
  type JsonValue,
  type RunOptions,
  type RunRecord,
  type WorkflowEvent,
} from '../src/index.js';
import { AttemptTranscript } from '../src/workflow/runtime/agent-transcript.js';
import { writeRun } from '../src/workflow/runtime/store.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import { formatRunSummary } from '../src/cli/inspection-view.js';
import {
  runId,
  savedReportOptions,
  savedReportWorkflow,
  type Scenario,
} from './saved-report-workflow.js';
import { it, type RunScope } from './setup/state-dir.js';

const report = (id: string): JsonValue => ({ call: 'report', input: { result: { id } } });
const hang: JsonValue = { hang: true };
const attempts = ({ steps }: Pick<RunRecord, 'steps'>) => steps['call']?.attemptHistory ?? [];

async function repository(cwd: string): Promise<string> {
  const path = join(cwd, 'repository');
  await mkdir(path);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: path });
  git('init', '-q');
  await writeFile(join(path, 'tracked.txt'), 'original');
  await writeFile(join(path, '.gitignore'), '*.secret\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x');
  return path;
}

/** Start the engine in a process of its own, and kill it once the step holds an accepted report. */
async function crash(scenario: Scenario, runs: RunScope): Promise<void> {
  const child = runs.child(
    fork(
      fileURLToPath(new URL('./saved-report-child.mjs', import.meta.url)),
      [JSON.stringify(scenario)],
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
      const run = await readRun({ stateDir: scenario.stateDir, runId });
      expect(attempts(run)[0]?.report?.accepted).toBeDefined();
    },
    { timeout: 20_000, interval: 50 },
  );
  child.kill('SIGKILL');
  expect((await exited)[1], stderr).toBe('SIGKILL');
}

/** The lines that the fake agent wrote when it started. */
const starts = async (log: string) =>
  (await readFile(log, 'utf8')).split('\n').filter((line) => line.includes('"tools"')).length;

describe('after a crash of the engine', () => {
  // measured: 2-5 s alone on a loaded machine, not yet in a full coverage run (tsx compiles the engine
  // for the child process, and the test then waits for its agent)
  const slow = { timeout: 30_000 };

  it.for(['claude', 'codex'] as const)(
    'an accepted report of %s finishes the step, once the program is dead',
    slow,
    async (program, { cwd, runs }) => {
      const stateDir = join(cwd, 'state');
      const log = join(cwd, 'log');
      const scenario: Scenario = {
        program,
        turns: [report('T9'), report('T1'), hang],
        log,
        stateDir,
        cwd,
      };
      await crash(scenario, runs);
      const resume = { ...savedReportOptions(scenario), resume: true };
      const definition = savedReportWorkflow(scenario);
      // The original program still runs, so nothing may take up its work.
      await expect(runs.run(definition, resume)).rejects.toMatchObject({ code: 'run.orphans' });
      const { summary } = await inspectRun({ stateDir, runId });
      expect(summary.savedReports).toEqual([{ stepId: 'call', accepted: true }]);
      expect(formatRunSummary(summary)).toContain(
        'Reports: An accepted report is saved for step call: a resume finishes such a step with it, without a new session',
      );

      const done = await runs.run(definition, { ...resume, killOrphans: true });
      expect(done.output).toEqual({ output: { id: 'T1' }, files: null });
      expect(await starts(log)).toBe(1);
      const [attempt, ...more] = attempts(done);
      expect(more).toEqual([]);
      expect(done.steps['call']).toMatchObject({ status: 'completed', attempts: 1 });
      expect(attempt).toMatchObject({
        status: 'completed',
        execution: 1,
        error: null,
        durationMs: null,
        report: { rejected: 1, accepted: { at: expect.any(String) as string } },
        usage: { costUsd: null, completeness: 'unavailable' },
      });
      // The answer is in the output now, and in no other place.
      expect(attempt?.report?.accepted).not.toHaveProperty('value');
      expect(attempt).not.toHaveProperty('response');
      expect(done.steps['call']?.warnings).toEqual([
        'Finished with the report of attempt 1, which was accepted before the run stopped. No new session was started.',
      ]);
    },
  );

  it.for([
    ['claude', 'fresh'],
    ['codex', 'handle'],
  ] as const)(
    'the files of %s on a %s checkout are captured as after a normal end',
    slow,
    async ([program, checkout], { cwd, runs }) => {
      const repo = await repository(cwd);
      // The agent stops Git from ignoring what the preparation of the checkout had put there.
      const work = [
        { write: 'answer.txt', text: 'x' },
        { write: '.gitignore', text: '' },
        report('T1'),
      ];
      const scenario = (name: string, turns: readonly JsonValue[]): Scenario => ({
        program,
        turns,
        log: join(cwd, `${name}.log`),
        stateDir: join(cwd, name),
        cwd: repo,
        checkout,
      });
      const ended = scenario('ended', work);
      const normal = await runs.run(savedReportWorkflow(ended), savedReportOptions(ended));

      const crashed = scenario('crashed', [...work, hang]);
      await crash(crashed, runs);
      const done = await runs.run(savedReportWorkflow(crashed), {
        ...savedReportOptions(crashed),
        resume: true,
        killOrphans: true,
      });
      expect(await starts(crashed.log)).toBe(1);
      expect(done.output).toEqual(normal.output);
      expect(done.output).toEqual({
        output: { id: 'T1' },
        files: ['.gitignore', 'answer.txt', 'tracked.txt'].map(
          (path) => expect.objectContaining({ path }) as unknown,
        ),
      });
      const [change, before] = [done, normal].map((run) => attempts(run)[0]?.worktree);
      const tree = (commit: string | null | undefined) =>
        execFileSync('git', ['rev-parse', `${String(commit)}^{tree}`], { cwd: repo }).toString();
      expect(tree(change?.commit)).toBe(tree(before?.commit));
      expect(done.steps['call']?.worktree).toEqual(change);
      // What only the capture needed is gone with it, for a checkout of the call's own.
      if (checkout === 'fresh')
        for (const cache of Object.values(done.worktrees?.caches ?? {}))
          expect(cache).not.toHaveProperty('preparedPaths');
    },
  );

  it(
    'takes its checkout before another call on the same handle resets it',
    slow,
    async ({ cwd, runs }) => {
      const repo = await repository(cwd);
      const scenario: Scenario = {
        program: 'claude',
        turns: [{ write: 'first.txt', text: 'x' }, report('T1'), hang],
        rival: [{ write: 'second.txt', text: 'x' }, report('T1')],
        log: join(cwd, 'log'),
        stateDir: join(cwd, 'state'),
        cwd: repo,
        checkout: 'handle',
      };
      await crash(scenario, runs);
      const done = await runs.run(savedReportWorkflow(scenario), {
        ...savedReportOptions(scenario),
        resume: true,
        killOrphans: true,
      });
      const paths = (...names: string[]) =>
        names.map((path) => expect.objectContaining({ path }) as unknown);
      expect(done.output).toEqual({
        output: { id: 'T1' },
        files: paths('first.txt', 'tracked.txt'),
        rival: paths('first.txt', 'second.txt', 'tracked.txt'),
      });
      expect(await starts(scenario.log)).toBe(2);
      expect([done.steps['call']?.attempts, attempts(done).length]).toEqual([1, 1]);
    },
  );

  it.for([false, true])(
    'a read-only call still fails when it changed its checkout: %s',
    slow,
    async (changes, { cwd, runs }) => {
      const repo = await repository(cwd);
      const scenario: Scenario = {
        program: 'claude',
        turns: [...(changes ? [{ write: 'tracked.txt', text: 'agent' }] : []), report('T1'), hang],
        log: join(cwd, 'log'),
        stateDir: join(cwd, 'state'),
        cwd: repo,
        checkout: 'read',
      };
      await crash(scenario, runs);
      const running = runs.run(savedReportWorkflow(scenario), {
        ...savedReportOptions(scenario),
        resume: true,
        killOrphans: true,
      });
      if (changes) {
        await expect(running).rejects.toThrow(
          'Step call declared read access but changed its checkout: modified tracked.txt.',
        );
        const saved = await readRun({ stateDir: scenario.stateDir, runId });
        // The report is spent with it, so that the next resume starts a session.
        expect(attempts(saved)).toMatchObject([{ status: 'failed', report: { accepted: {} } }]);
        const { summary } = await inspectRun({ stateDir: scenario.stateDir, runId });
        expect(summary).not.toHaveProperty('savedReports');
      } else expect((await running).output).toEqual({ output: { id: 'T1' }, files: [] });
      expect(await starts(scenario.log)).toBe(1);
    },
  );
});

/** What a step of these runs is defined by, apart from its fixed ID and answer. */
interface Definition {
  readonly rule?: string;
  readonly shape?: 'wider';
  readonly prompt?: string;
  readonly catches?: boolean;
  readonly options?: Partial<ClaudeOptions> & { readonly answerBy?: 'report' | 'native' };
}
/** One call whose schema accepts IDs that match `rule`. The rule is a refinement, `shape` is not. */
const plan = ({ rule = '', shape, prompt = 'Plan.', catches, options }: Definition = {}) =>
  defineWorkflow({
    name: 'plan',
    version: '1',
    input: z.null(),
    output: z.json(),
    run: async (ctx) => {
      const id = z.string().refine((value) => value.startsWith(rule), `not ${rule}`);
      const running = ctx.claude.value('call', {
        prompt,
        schema: shape ? z.object({ id, note: z.string().optional() }) : z.object({ id }),
        answerBy: 'report',
        ...options,
      });
      return z.json().parse(await (catches ? running.catch(() => 'caught') : running));
    },
  });
/** An agent that hands in each of `ids`, and then ends as `end` says. */
const reporting = (ids: readonly string[], end: () => Promise<HarnessResponse> = ended) => {
  const invoke = vi.fn(async (_request: unknown, { report }: HarnessInvocation) => {
    for (const id of ids) await report?.submit({ id });
    return end();
  });
  return { invoke } satisfies Harness;
};
const ended = (): Promise<HarnessResponse> =>
  Promise.resolve({ text: 'Bye.', sessionId: 'session', usage, permissionDenials: 0 });
const usage = { inputTokens: 1, outputTokens: 1, costUsd: 4.7 };
const declining = (): Harness => ({
  invoke: async (_request, { report }) => {
    await report?.submit({ id: 'A' });
    await report?.decline('I cannot.');
    return ended();
  },
});
const nobody = { invoke: vi.fn(() => Promise.reject(new Error('A session was started.'))) };
/** A program that is not installed, so that an attempt fails before its session. */
const missing: Harness = {
  metadata: () => Promise.reject(new ConfigurationError('claude is not installed')),
  invoke: nobody.invoke,
};
const failure = (kind: ErrorKind) => () =>
  Promise.reject(
    new HarnessError({
      harness: 'claude',
      kind,
      exit: { code: 1, signal: null },
      failure: null,
      reason: 'stopped',
      stderr: '',
      stdout: '',
      rawText: 'The last message.',
    }),
  );

// Several of these runs use a real Git repository. measured: 1.3 s for the slowest at a load average
// of 16 on 4 cores, and once 5.2 s beside three other test processes.
describe('after a change of only the schema', { timeout: 20_000 }, () => {
  /** Run `first` until it fails with `harness`; then resume it as `second`. */
  const again = async (
    { stateDir, runs }: { readonly stateDir: string; readonly runs: RunScope },
    first: Definition,
    harness: Harness,
    second: Definition,
    resumed: Harness = nobody,
    more: Partial<RunOptions> = {},
  ) => {
    const options = { input: null, runId: 'plan', stateDir, cwd: stateDir } as const;
    const failed = await runs
      .run(plan(first), { ...options, fingerprint: 'first', harness })
      .catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    const before = await readRun(options);
    const done = await runs.run(plan(second), {
      ...options,
      fingerprint: 'second',
      harness: resumed,
      resume: true,
      acceptCodeChange: true,
      ...more,
    });
    return { before, done };
  };
  const strict: Definition = { rule: 'T' };

  it.for<[string, Definition]>([
    ['a refinement, which is in no identity', {}],
    ['the JSON Schema, which redefines the step', { shape: 'wider' }],
  ])('the last refused report finishes the step: %s', async ([, second], { stateDir, runs }) => {
    const { before, done } = await again({ stateDir, runs }, strict, reporting(['A', 'B']), second);
    expect(attempts(before)[0]).toMatchObject({ status: 'failed', response: '{"id":"B"}' });
    expect(done.output).toEqual({ id: 'B' });
    expect(nobody.invoke).not.toHaveBeenCalled();
    const step = done.steps['call'];
    expect(step).toMatchObject({ status: 'completed', attempts: 1, failedAttempts: [] });
    expect(step?.redefinitions?.length ?? 0).toBe(second.shape ? 1 : 0);
    expect(step?.warnings).toEqual([
      'Finished with the last report of attempt 1, which its schema had refused and the current one accepts. No new session was started. The attempt had ended with: id: not T',
    ]);
    const [attempt] = attempts(done);
    expect(attempt).toMatchObject({
      status: 'completed',
      error: null,
      usage: { costUsd: 4.7 },
      startedAt: attempts(before)[0]?.startedAt,
      finishedAt: attempts(before)[0]?.finishedAt,
      durationMs: attempts(before)[0]?.durationMs,
      report: { rejected: 2, accepted: { at: expect.any(String) as string } },
    });
    for (const gone of ['response', 'errorKind', 'report.accepted.value'])
      expect(attempt).not.toHaveProperty(gone);
  });

  it.for<[string, Definition, Harness]>([
    ['the new schema refuses it too', { rule: 'X' }, reporting(['A'])],
    ['the prompt changed as well', { prompt: 'Plan again.' }, reporting(['A'])],
    ['the model changed as well', { options: { model: 'opus' } }, reporting(['A'])],
    ['the agent then declined', {}, declining()],
    ['nothing was reported', {}, reporting([])],
  ])('a session starts when %s', async ([, second, harness], { stateDir, runs }) => {
    const live = reporting(['X1']);
    const { done } = await again({ stateDir, runs }, strict, harness, second, live);
    expect(done.output).toEqual({ id: 'X1' });
    expect(live.invoke).toHaveBeenCalledTimes(1);
    expect(done.steps['call']?.attempts).toBe(2);
  });

  it('the refused report counts however its session ended', async ({ stateDir, runs }) => {
    for (const kind of ['timeout', 'turn-limit'] as const) {
      const directory = join(stateDir, kind);
      const { before, done } = await again(
        { stateDir: directory, runs },
        strict,
        reporting(['A'], failure(kind)),
        {},
      );
      expect(attempts(before)[0]).toMatchObject({ errorKind: kind, response: '{"id":"A"}' });
      expect(done.output).toEqual({ id: 'A' });
      expect(done.steps['call']?.warnings?.[0]).toContain(
        'The attempt had ended with: claude stop',
      );
    }
  });

  // The agent of the read-only call changes its checkout, so its report cannot be used in the end.
  it.for(['write', 'read'] as const)(
    'an attempt that started no session does not hide the report before it: %s access',
    async (access, { cwd, runs }) => {
      const repo = await repository(cwd);
      const isolated = { worktree: access === 'read' ? { access } : true } as const;
      const invoke = vi.fn(async (request: { cwd: string }, { report }: HarnessInvocation) => {
        await writeFile(join(request.cwd, 'answer.txt'), 'x');
        await report?.submit({ id: 'A' });
        return ended();
      });
      const events: WorkflowEvent[] = [];
      const options = {
        input: null,
        runId: 'plan',
        stateDir: join(cwd, 'state'),
        cwd: repo,
        processRunner: new NodeProcessRunner(),
        worktrees: { root: join(cwd, 'worktrees') },
      };
      const loose = {
        ...options,
        fingerprint: 'second',
        resume: true,
        acceptCodeChange: true,
        onEvent: (event: WorkflowEvent) => void events.push(event),
      };
      const first = { ...options, fingerprint: 'first', harness: { invoke } };
      const definition = plan({ ...strict, options: isolated });
      await expect(runs.run(definition, first)).rejects.toThrow('id: not T');
      await expect(
        runs.run(definition, { ...first, harness: missing, resume: true }),
      ).rejects.toThrow('claude is not installed');
      const before = await readRun(options);
      expect(attempts(before)).toMatchObject([{ status: 'failed' }, { endedBy: 'no-session' }]);
      expect(before.recoveryHint).toContain(' The last report of step call was refused: ');

      const running = runs.run(plan({ options: isolated }), { ...loose, harness: nobody });
      if (access === 'write') {
        const done = await running;
        expect(done.output).toEqual({ id: 'A' });
        expect(done.steps['call']).toMatchObject({
          status: 'completed',
          attempts: 2,
          failedAttempts: [{ attempt: 2 }],
          worktree: { files: [{ path: 'answer.txt', status: 'added' }] },
        });
      } else {
        const refused =
          'Step call declared read access but changed its checkout: added answer.txt.';
        await expect(running).rejects.toThrow(refused);
        const failed = await readRun(options);
        // The last attempt still says how the step failed.
        expect(attempts(failed)[1]).toMatchObject({ status: 'failed', error: refused });
        expect(failed.steps['call']?.failedAttempts).toMatchObject([
          { attempt: 2 },
          { attempt: 1 },
        ]);
      }
      expect(nobody.invoke).not.toHaveBeenCalled();
      const saved = await readRun(options);
      expect(attempts(saved).map(({ attempt }) => attempt)).toEqual([2, 1]);
      // The answer stays with a failed attempt as evidence, and leaves a completed one.
      expect(attempts(saved)[1]?.report?.accepted).toEqual({
        at: expect.any(String) as string,
        ...(access === 'read' ? { value: { id: 'A' }, spent: true } : {}),
      });
      const last = events.findLast(({ type }) => type.startsWith('step.'));
      expect([last?.type, last?.attempt]).toEqual([
        access === 'write' ? 'step.completed' : 'step.failed',
        1,
      ]);
      if (access === 'read') {
        // Its report is spent, so now a session starts.
        const live = reporting(['B']);
        const done = await runs.run(plan({ options: isolated }), { ...loose, harness: live });
        expect([done.output, done.steps['call']?.attempts]).toEqual([{ id: 'B' }, 3]);
      }
    },
  );

  it('a call that must not have refused tools needs to know the number', async ({
    stateDir,
    runs,
  }) => {
    const guarded = { onPermissionDenied: 'fail' } as const;
    const first = { ...strict, options: guarded };
    const known = await again(
      { stateDir: join(stateDir, 'known'), runs },
      first,
      reporting(['A']),
      { options: guarded },
    );
    expect(known.done.steps['call']?.attempts).toBe(1);
    const unknown = await again(
      { stateDir: join(stateDir, 'unknown'), runs },
      first,
      reporting(['A'], failure('timeout')),
      { options: guarded },
      reporting(['B']),
    );
    expect(unknown.done.output).toEqual({ id: 'B' });
  });

  it('needs no session, so no limit on sessions stops it', async ({ stateDir, runs }) => {
    const caps = { maxStepAgentAttempts: 1, maxRunAgentAttempts: 1, maxRunCostUsd: 1 };
    const { before, done } = await again(
      { stateDir, runs },
      strict,
      reporting(['A']),
      {},
      nobody,
      caps,
    );
    expect(done.output).toEqual({ id: 'A' });
    expect(before.recoveryHint).toContain(
      ' If only its schema changes and accepts the last report, the step finishes without a new session. Completed steps are reused.',
    );
    // Without the change, the same limits refuse a second session.
    const same = runs.run(plan(strict), {
      input: null,
      runId: 'same',
      stateDir,
      cwd: stateDir,
      harness: reporting(['A']),
      ...caps,
    });
    await expect(same).rejects.toThrow('id: not T');
    await expect(
      runs.run(plan(strict), {
        input: null,
        runId: 'same',
        stateDir,
        cwd: stateDir,
        harness: nobody,
        resume: true,
      }),
    ).rejects.toThrow('Not starting another.');
  });

  it('leaves a failure alone that onError has saved, and is not for a fork', async ({
    stateDir,
    runs,
  }) => {
    const options = { input: null, stateDir, cwd: stateDir, fingerprint: 'x' } as const;
    const settled = { options: { onError: 'return' } } as const;
    const first = await runs.run(plan({ ...strict, ...settled }), {
      ...options,
      runId: 'settled',
      harness: reporting(['A']),
    });
    expect(first.output).toMatchObject({ ok: false, error: { kind: 'schema' } });
    const replayed = await runs.run(plan({ ...settled }), {
      ...options,
      fingerprint: 'y',
      runId: 'settled',
      harness: nobody,
      resume: true,
      acceptCodeChange: true,
    });
    expect(replayed.output).toEqual(first.output);

    const source = { ...options, runId: 'source', harness: reporting(['A']) };
    await expect(runs.run(plan(strict), source)).rejects.toThrow('id: not T');
    const check = await checkResume(plan(), {
      ...options,
      fingerprint: 'y',
      runId: 'source',
      acceptCodeChange: true,
    });
    expect(check).toMatchObject({
      compatible: true,
      savedReports: [{ stepId: 'call', accepted: false }],
      message: expect.stringContaining(
        ' The last report of step call was refused: if only the schema of such a step changes and accepts it, a resume with --accept-code-change finishes the step without a new session.',
      ) as string,
    });
    expect(await checkResume(plan(settled), { ...options, runId: 'settled' })).not.toHaveProperty(
      'savedReports',
    );
    const live = reporting(['B']);
    const forked = await runs.run(plan(), {
      ...options,
      runId: 'fork',
      forkFrom: { runId: 'source' },
      harness: live,
    });
    expect(forked.output).toEqual({ id: 'B' });
    expect(live.invoke).toHaveBeenCalledTimes(1);
  });

  it('captures the checkout that the failed session left, unless it is gone', async ({
    cwd,
    runs,
  }) => {
    const repo = await repository(cwd);
    const isolated: Definition = { options: { worktree: true } };
    const writing: Harness = {
      invoke: async (request, { report }) => {
        await writeFile(join(request.cwd, 'answer.txt'), 'x');
        await report?.submit({ id: 'A' });
        return ended();
      },
    };
    for (const kept of [true, false]) {
      const options = {
        input: null,
        runId: 'plan',
        stateDir: join(cwd, String(kept)),
        cwd: repo,
        processRunner: new NodeProcessRunner(),
        worktrees: { root: join(cwd, 'worktrees') },
      };
      const failed = { ...options, fingerprint: 'first', harness: writing };
      await expect(runs.run(plan({ ...strict, ...isolated }), failed)).rejects.toThrow('id: not T');
      const path = attempts(await readRun(options))[0]?.worktree?.path ?? '';
      expect(existsSync(join(path, 'answer.txt'))).toBe(true);
      if (!kept) await rm(path, { recursive: true });
      const live = reporting(['B']);
      const done = await runs.run(plan(isolated), {
        ...options,
        fingerprint: 'second',
        harness: live,
        resume: true,
        acceptCodeChange: true,
      });
      expect(done.output).toEqual({ id: kept ? 'A' : 'B' });
      expect(live.invoke).toHaveBeenCalledTimes(kept ? 0 : 1);
      expect(done.steps['call']?.worktree?.files).toEqual(
        kept ? [{ path: 'answer.txt', status: 'added' }] : [],
      );
    }
  });

  it('never skips the check of a read-only call whose record is too old for it', async ({
    cwd,
    runs,
  }) => {
    const isolated: Definition = { options: { worktree: { access: 'read' } } };
    const options = {
      input: null,
      runId: 'plan',
      stateDir: join(cwd, 'state'),
      cwd: await repository(cwd),
      processRunner: new NodeProcessRunner(),
      worktrees: { root: join(cwd, 'worktrees') },
    };
    const writing: Harness = {
      invoke: async (request, { report }) => {
        await writeFile(join(request.cwd, 'tracked.txt'), 'agent');
        await report?.submit({ id: 'A' });
        return ended();
      },
    };
    const failed = { ...options, fingerprint: 'first', harness: writing };
    await expect(runs.run(plan({ ...strict, ...isolated }), failed)).rejects.toThrow('id: not T');
    const record = await readRun(options);
    for (const cache of Object.values(record.worktrees?.caches ?? {})) {
      expect(cache).toHaveProperty('readTree');
      delete cache.readTree;
    }
    await writeRun(options.stateDir, record);
    const live = reporting(['B']);
    const done = await runs.run(plan(isolated), {
      ...options,
      fingerprint: 'second',
      harness: live,
      resume: true,
      acceptCodeChange: true,
    });
    expect([done.output, live.invoke.mock.calls.length]).toEqual([{ id: 'B' }, 1]);
    expect(done.steps['call']?.worktree?.files).toEqual([]);
  });
});

describe('an accepted report', () => {
  /** What a crash after the acceptance leaves of a run, resumed as `second`. */
  const crashed = async (
    { stateDir, runs }: { readonly stateDir: string; readonly runs: RunScope },
    first: Definition,
    second: Definition,
    more: Partial<RunOptions> = {},
  ) => {
    const options = { input: null, runId: 'plan', cwd: stateDir } as const;
    let left: RunRecord | undefined;
    const harness = reporting(['T1'], async () => {
      left = await readRun({ stateDir: join(stateDir, 'whole'), runId: 'plan' });
      return ended();
    });
    await runs.run(plan(first), {
      ...options,
      stateDir: join(stateDir, 'whole'),
      fingerprint: 'first',
      harness,
    });
    if (!left) throw new Error('The run was not read.');
    const directory = join(stateDir, 'crashed');
    await mkdir(join(directory, 'plan'), { recursive: true });
    await writeRun(directory, left);
    const live = reporting(['T2']);
    const done = await runs.run(plan(second), {
      ...options,
      stateDir: directory,
      fingerprint: 'second',
      harness: live,
      resume: true,
      acceptCodeChange: true,
      ...more,
    });
    return { done, sessions: live.invoke.mock.calls.length };
  };

  it('needs no session, so no limit on sessions stops it', async ({ stateDir, runs }) => {
    const caps = { maxStepAgentAttempts: 1, maxRunAgentAttempts: 1, maxRunCostUsd: 0 };
    const { done, sessions } = await crashed({ stateDir, runs }, {}, { rule: 'T' }, caps);
    expect([done.output, sessions]).toEqual([{ id: 'T1' }, 0]);
    // Its cost is unknown, and a cap counts it as such.
    expect(summarizeUsage(done)).toMatchObject({ attempts: 1, unknownCostAttempts: 1 });
  });

  it('survives a transcript that could not be written', async ({ stateDir, runs }) => {
    const options = { input: null, runId: 'plan', stateDir, cwd: stateDir, fingerprint: 'x' };
    const write = vi
      .spyOn(AttemptTranscript.prototype, 'write')
      .mockRejectedValue(new Error('ENOSPC: no space left on device'));
    const invoke = vi.fn(async (_request: unknown, invocation: HarnessInvocation) => {
      await invocation.report?.submit({ id: 'T1' });
      await invocation.onOutput?.('stdout', Buffer.from('Bye.'));
      return ended();
    });
    try {
      await expect(runs.run(plan(), { ...options, harness: { invoke } })).rejects.toThrow(
        'no space left on device',
      );
    } finally {
      write.mockRestore();
    }
    const { run, summary } = await inspectRun(options);
    expect(attempts(run)).toMatchObject([
      { status: 'failed', report: { accepted: { value: { id: 'T1' } } } },
    ]);
    expect(summary.savedReports).toEqual([{ stepId: 'call', accepted: true }]);
    expect(run.recoveryHint).toContain(' An accepted report is saved for step call: ');
    const done = await runs.run(plan(), { ...options, harness: nobody, resume: true });
    expect(done.output).toEqual({ id: 'T1' });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(done.steps['call']).toMatchObject({ attempts: 1, status: 'completed' });
    // The attempt keeps the time when its session ended, and the step has the time of its own end.
    const sessionEnd = attempts(run)[0]?.finishedAt ?? '';
    expect(attempts(done)[0]?.finishedAt).toBe(sessionEnd);
    expect(Date.parse(done.steps['call']?.finishedAt ?? '')).toBeGreaterThan(
      Date.parse(sessionEnd),
    );
  });

  it('counts whatever answerBy says now', async ({ stateDir, runs }) => {
    const native = { options: { answerBy: 'native' } } as const;
    const { done, sessions } = await crashed({ stateDir, runs }, {}, native);
    expect([done.output, sessions]).toEqual([{ id: 'T1' }, 0]);
  });

  it.for<[string, Definition, Definition]>([
    ['the current schema refuses it', {}, { rule: 'T2' }],
    ['its definition has changed', {}, { prompt: 'Plan again.' }],
    ['its definition has changed', {}, { options: { model: 'opus' } }],
    [
      "onPermissionDenied is 'fail', and its program had not said that it refused no tool",
      { options: { onPermissionDenied: 'fail' } },
      { options: { onPermissionDenied: 'fail' } },
    ],
  ])('is not used when %s', async ([why, first, second], { stateDir, runs }) => {
    const { done, sessions } = await crashed({ stateDir, runs }, first, second);
    expect([done.output, sessions]).toEqual([{ id: 'T2' }, 1]);
    expect(done.warnings).toContain(
      `Step call: the accepted report of attempt 1 is not used, because ${why}.`,
    );
    // No attempt of a finished step keeps an answer.
    for (const { report } of attempts(done)) expect(report?.accepted).not.toHaveProperty('value');
  });
});
