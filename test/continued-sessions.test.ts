// An attempt goes on with the last session of its step (#23, ADR 0074): after a retry, a resume and a
// crash of the engine, with a fake Claude Code or Codex (`test/bin/session-agent.mjs`) that keeps its
// conversation on disk as the real one does. The rules are in test/continue-session.test.ts.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, vi } from 'vitest';

import {
  defineWorkflow,
  NodeProcessRunner,
  readRun,
  RunInterruptedError,
  z,
  type AttemptRecord,
  type Harness,
  type HarnessInvocation,
  type JsonValue,
  type RunRecord,
  type WorkflowEvent,
} from '../src/index.js';
import { inspectRun } from '../src/workflow/loader/inspection.js';
import { formatRunSummary } from '../src/cli/inspection-view.js';
import { disposableRunCopy } from '../src/workflow/runtime/accepted-replay-preflight.js';
import { removeRun } from '../src/workflow/runtime/run-removal.js';
import {
  continuedOptions,
  continuedWorkflow,
  home,
  log,
  runId,
  type Scenario,
} from './continued-session-workflow.js';
import { it, type RunScope } from './setup/state-dir.js';

const report = (id: string): JsonValue => ({ report: { id } });
const hang: JsonValue = { hang: true };
const attempts = ({ steps }: Pick<RunRecord, 'steps'>): AttemptRecord[] =>
  steps['call']?.attemptHistory ?? [];
const todo =
  'Files may have changed since then. Check what is already done, do only what is missing, then call report.';

/** How the program was started each time. */
async function starts(root: string): Promise<{ told: string; argv: string[] }[]> {
  return (await readFile(log(root), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { told: string; argv: string[] });
}

/** What the program's home holds now. */
async function onDisk(root: string): Promise<string[]> {
  if (!existsSync(home(root))) return [];
  return (await readdir(home(root), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Run until the agent hangs, then interrupt the run as a signal or a deadline does. */
async function interrupted(
  scenario: Scenario,
  runs: RunScope,
  options: { resume?: true } = {},
): Promise<RunRecord> {
  const stop = new AbortController();
  const number = await readRun({ stateDir: join(scenario.root, 'state'), runId }).then(
    (run) => attempts(run).length + 1,
    () => 1,
  );
  const running = runs.run(continuedWorkflow(scenario), {
    ...continuedOptions(scenario),
    ...options,
    signal: stop.signal,
  });
  running.catch(() => undefined);
  await vi.waitFor(async () => {
    expect((await starts(scenario.root)).length).toBe(number);
    expect((await onDisk(scenario.root)).length).toBeGreaterThan(0);
  });
  // Until the fake has done its turns before the hang.
  await vi.waitFor(async () => {
    const run = await readRun({ stateDir: join(scenario.root, 'state'), runId });
    expect(attempts(run).at(-1)?.sessionId).toEqual(expect.any(String));
    expect(attempts(run).at(-1)?.report?.rejected).toBe(
      scenario.sessions[number - 1]?.filter((turn) => JSON.stringify(turn).includes('report'))
        .length,
    );
  });
  stop.abort(new RunInterruptedError('test'));
  await expect(running).rejects.toThrow();
  return readRun({ stateDir: join(scenario.root, 'state'), runId });
}

describe('a retry', () => {
  it.for(['claude', 'codex'] as const)(
    'goes on with the session of %s, says what was wrong and counts only its own usage',
    async (program, { cwd: root, runs }) => {
      const scenario: Scenario = {
        program,
        root,
        sessions: [[report('T9'), { text: 'I am done.' }], [report('T1')]],
        retry: { maxAttempts: 2, delayMs: 0, on: ['schema'] },
      };
      const events: WorkflowEvent[] = [];
      const run = await runs.run(continuedWorkflow(scenario), {
        ...continuedOptions(scenario),
        onEvent: (event) => void events.push(event),
      });
      expect(run.output).toEqual({ id: 'T1' });

      const [first, second] = attempts(run);
      const message = `This session ended before a report was accepted (reason: broken rules).\n${todo}\nYour last report breaks these rules:\n- id: not T1`;
      const [one, two] = await starts(root);
      expect([one?.told, two?.told]).toEqual(['Do the task.', message]);
      expect(second?.continues).toEqual({ attempt: 1, message });
      expect(first).not.toHaveProperty('continues');
      expect(run.steps['call']?.attempts).toBe(2);
      expect(
        events.filter(({ type }) => type === 'agent.started').map(({ continues }) => continues),
      ).toEqual([undefined, 1]);

      if (program === 'claude') {
        const [from, to] = [first, second].map((attempt) => attempt?.sessionId ?? '');
        // A copy with an ID of its own, because Claude Code lets two processes write to one.
        expect(from).not.toBe(to);
        expect(two?.argv.join(' ')).toContain(`--resume ${String(from)} --fork-session`);
        expect(two?.argv.join(' ')).toContain(`--session-id ${String(to)}`);
        expect(one?.argv).not.toContain('--no-session-persistence');
      } else {
        expect(second?.sessionId).toBe(first?.sessionId);
        expect(two?.argv.slice(-3)).toEqual(['resume', first?.sessionId, '-']);
        expect(one?.argv).not.toContain('--ephemeral');
        for (const { argv } of [one, two].map((start) => ({ argv: start?.argv ?? [] }))) {
          expect(argv).toContain('features.memories=false');
          // Its databases repeat the conversation. Each process gets a folder that goes with it.
          const databases = argv.find((arg) => arg.startsWith('sqlite_home='))?.slice(12);
          const folder = String(JSON.parse(databases ?? '""'));
          expect(folder.startsWith(join(tmpdir(), 'quiet-choir-invoke-'))).toBe(true);
          expect(existsSync(folder)).toBe(false);
        }
      }
      // The fake counts one token per turn, and prints the total of the conversation as both do.
      expect([first, second].map((attempt) => attempt?.usage?.outputTokens)).toEqual([2, 1]);
      if (program === 'claude')
        expect([first, second].map((attempt) => attempt?.usage?.costUsd)).toEqual([2, 1]);
      // The step is over, and with it the need for the conversations.
      expect(await onDisk(root)).toEqual([]);
      for (const attempt of attempts(run)) expect(attempt).not.toHaveProperty('conversation');
    },
  );

  it.for([
    ['claude', 'native', 'report'],
    ['claude', 'report', 'native'],
    ['codex', 'native', 'report'],
    ['codex', 'report', 'native'],
  ] as const)(
    'goes on with a session of %s that answered by %s when the call now answers by %s',
    async ([program, before, now], { cwd: root, runs }) => {
      const text = (id: string): JsonValue => ({ text: JSON.stringify({ id }) });
      const base: Scenario = {
        program,
        root,
        sessions:
          before === 'native'
            ? [[text('T9')], [report('T1')]]
            : [[report('T9'), { text: 'I am done.' }], [text('T1')]],
      };
      const scenario: Scenario = { ...base, answer: before };
      await expect(
        runs.run(continuedWorkflow(scenario), continuedOptions(scenario)),
      ).rejects.toThrow('id: not T1');
      // The report tool is what a call gets that says nothing.
      const changed: Scenario = now === 'native' ? { ...base, answer: now } : base;
      const run = await runs.run(continuedWorkflow(changed), {
        ...continuedOptions(changed),
        resume: true,
      });
      expect(run.output).toEqual({ id: 'T1' });
      const [first, second] = attempts(run);
      expect(second?.continues?.attempt).toBe(1);
      expect([first, second].map((attempt) => attempt?.report !== undefined)).toEqual([
        before === 'report',
        now === 'report',
      ]);
      expect(second?.continues?.message.split('\n').slice(2)).toEqual([
        `Your last ${before === 'native' ? 'answer' : 'report'} breaks these rules:`,
        '- id: not T1',
      ]);
    },
  );

  it("goes on in another home of a Codex call with instructions 'none'", async ({
    cwd: root,
    runs,
  }) => {
    const scenario: Scenario = {
      program: 'codex',
      root,
      instructions: 'none',
      sessions: [[report('T9')], [report('T1')]],
      retry: { maxAttempts: 2, delayMs: 0, on: ['schema'] },
    };
    const kept: string[][] = [];
    const run = await runs.run(continuedWorkflow(scenario), {
      ...continuedOptions(scenario),
      onEvent: async ({ type }) => {
        if (type === 'step.failed') kept.push(await onDisk(root));
      },
    });
    expect(run.output).toEqual({ id: 'T1' });
    const [first, second] = attempts(run);
    expect(second?.continues?.attempt).toBe(1);
    // The conversation outlived the temporary home of the first session, in the user's own.
    expect(kept[0]).toEqual([
      expect.stringContaining(`-${String(first?.sessionId)}.jsonl`),
      expect.stringContaining('rollout-sub-1.jsonl'),
    ]);
    expect([first, second].map((attempt) => attempt?.usage?.outputTokens)).toEqual([1, 1]);
    expect(await onDisk(root)).toEqual([]);
  });

  it('tells a call without a schema to give its final answer, after a time limit too', async ({
    cwd: root,
    runs,
  }) => {
    const scenario: Scenario = {
      program: 'claude',
      root,
      answer: 'text',
      sessions: [[{ text: 'Working.' }, { limit: true }], [{ text: 'All done.' }]],
      retry: { maxAttempts: 2, delayMs: 0, on: ['turn-limit'] },
    };
    const run = await runs.run(continuedWorkflow(scenario), continuedOptions(scenario));
    expect(run.output).toBe('All done.');
    expect((await starts(root))[1]?.told).toBe(
      'This session ended before its final answer (reason: turn limit).\nFiles may have changed since then. Check what is already done, do only what is missing, then give your final answer.',
    );
  });

  it('starts again when the provider refuses the conversation', async ({ cwd: root, runs }) => {
    const scenario: Scenario = {
      program: 'codex',
      root,
      sessions: [[{ fail: 'too long' }], [report('T1')]],
      retry: { maxAttempts: 2, delayMs: 0, on: ['invalid-request'] },
    };
    const run = await runs.run(continuedWorkflow(scenario), continuedOptions(scenario));
    expect(attempts(run)[1]).toMatchObject({
      status: 'completed',
      newSession: 'the conversation of attempt 1 was refused',
    });
    expect(attempts(run)[1]).not.toHaveProperty('continues');
    expect((await starts(root)).map(({ told }) => told)).toEqual(['Do the task.', 'Do the task.']);
    expect(await onDisk(root)).toEqual([]);
  });

  it.for(['fresh', 'off'] as const)(
    'leaves nothing on disk and starts again with %s',
    async (how, { cwd: root, runs }) => {
      const scenario: Scenario = {
        program: 'codex',
        root,
        sessions: [[{ text: 'No report.' }], [report('T1')]],
        retry: {
          maxAttempts: 2,
          delayMs: 0,
          on: ['no-report'],
          ...(how === 'fresh' ? { session: 'fresh' } : {}),
        },
      };
      const kept: string[][] = [];
      const run = await runs.run(continuedWorkflow(scenario), {
        ...continuedOptions(scenario),
        ...(how === 'off' ? { policy: [{ transcripts: 'off' }] } : {}),
        onEvent: async ({ type }) => {
          if (type === 'step.failed') kept.push(await onDisk(root));
        },
      });
      expect(attempts(run)[1]?.newSession).toBe(
        how === 'fresh' ? "retry.session is 'fresh'" : "transcripts is 'off'",
      );
      for (const { argv } of await starts(root)) {
        expect(argv).toContain('--ephemeral');
        expect(argv.join(' ')).not.toContain('sqlite_home');
      }
      expect(kept).toEqual([[]]);
      expect(await onDisk(root)).toEqual([]);
    },
  );
});

describe('a resume', () => {
  it.for(['claude', 'codex'] as const)(
    'goes on with an interrupted session of %s, twice, and only the user can read it meanwhile',
    async (program, { cwd: root, runs }) => {
      const scenario: Scenario = {
        program,
        root,
        sessions: [[report('T9'), hang], [report('T8'), hang], [report('T1')]],
      };
      const stopped = await interrupted(scenario, runs);
      expect(stopped.status).toBe('suspended');
      // Codex says in its conversation what a stopped session used. Claude Code does not.
      const used = program === 'codex' ? 1 : null;
      expect(attempts(stopped)[0]?.usage?.outputTokens ?? null).toBe(used);
      const kept = await onDisk(root);
      expect(kept.length).toBe(2);
      if (program === 'codex')
        for (const path of kept) expect((await stat(path)).mode & 0o777).toBe(0o600);
      const { summary } = await inspectRun({ stateDir: join(root, 'state'), runId });
      expect(summary.keptSessions).toEqual(['call']);
      expect(formatRunSummary(summary)).toContain(
        'Sessions: A resume goes on with the last session of step call, unless more than the schema changed.',
      );

      const again = await interrupted(scenario, runs, { resume: true });
      expect(attempts(again)[1]?.continues?.attempt).toBe(1);
      const done = await runs.run(continuedWorkflow(scenario), {
        ...continuedOptions(scenario),
        resume: true,
      });
      expect(done.output).toEqual({ id: 'T1' });
      const reason = 'quiet-choir stopped this session before a report was accepted';
      expect((await starts(root)).map(({ told }) => told)).toEqual([
        'Do the task.',
        `${reason} (reason: it was interrupted).\n${todo}\nYour last report breaks these rules:\n- id: not T1`,
        `${reason} (reason: it was interrupted).\n${todo}\nYour last report breaks these rules:\n- id: not T1`,
      ]);
      expect(attempts(done)[2]?.continues?.attempt).toBe(2);
      expect(attempts(done).map(({ usage }) => usage?.outputTokens ?? null)).toEqual([
        used,
        used,
        1,
      ]);
      expect(await onDisk(root)).toEqual([]);
    },
  );

  // measured: 3-6 s alone on a loaded machine, not yet in a full coverage run (tsx compiles the engine
  // for the child process)
  it.for(['claude', 'codex'] as const)(
    'goes on with a session of %s after the engine was killed, once its program is dead',
    { timeout: 30_000 },
    async (program, { cwd: root, runs }) => {
      const scenario: Scenario = {
        program,
        root,
        sessions: [[{ text: 'Working.' }, hang], [report('T1')]],
      };
      const child = runs.child(
        fork(
          fileURLToPath(new URL('./continued-session-child.mjs', import.meta.url)),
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
      const stateDir = join(root, 'state');
      await vi.waitFor(
        async () => {
          expect(child.exitCode, stderr).toBeNull();
          expect(attempts(await readRun({ stateDir, runId }))[0]?.sessionId).toBeTruthy();
          expect(await onDisk(root)).toHaveLength(2);
        },
        { timeout: 20_000, interval: 50 },
      );
      child.kill('SIGKILL');
      await exited;

      const resume = { ...continuedOptions(scenario), resume: true };
      // Two programs must never write to one conversation.
      await expect(runs.run(continuedWorkflow(scenario), resume)).rejects.toMatchObject({
        code: 'run.orphans',
      });
      expect(await starts(root)).toHaveLength(1);
      const done = await runs.run(continuedWorkflow(scenario), { ...resume, killOrphans: true });
      const [first, second] = attempts(done);
      expect(second?.continues).toEqual({
        attempt: 1,
        message: `quiet-choir stopped this session before a report was accepted (reason: quiet-choir itself was stopped).\n${todo}`,
      });
      expect(first?.status).toBe('interrupted');
      expect(first?.usage?.outputTokens ?? null).toBe(program === 'codex' ? 1 : null);
      expect(await onDisk(root)).toEqual([]);
    },
  );

  it.for([
    ['codex', 'Error: Not logged in. Run `codex login`.', 'authentication'],
    ['claude', 'Error: The settings are broken.', 'protocol'],
  ] as const)(
    'keeps the session for the next attempt when %s ends before it goes on with it',
    async ([program, early, kind], { cwd: root, runs }) => {
      const scenario: Scenario = {
        program,
        root,
        sessions: [[report('T9'), hang], [{ early }], [{ early }], [report('T1')]],
      };
      await interrupted(scenario, runs);
      const kept = await onDisk(root);
      // Two equal failures would stop the step, and this is about what the next attempt does.
      const resume = { ...continuedOptions(scenario), resume: true, maxStepAgentAttempts: null };
      for (const number of [2, 3]) {
        await expect(runs.run(continuedWorkflow(scenario), resume)).rejects.toThrow(early);
        const failed = await readRun({ stateDir: join(root, 'state'), runId });
        expect(attempts(failed)).toHaveLength(number);
        expect(attempts(failed).at(-1)).toMatchObject({
          errorKind: kind,
          sessionId: null,
          continues: { attempt: 1 },
        });
        expect(await onDisk(root)).toEqual(kept);
        const { summary } = await inspectRun({ stateDir: join(root, 'state'), runId });
        expect(summary.keptSessions).toEqual(['call']);
      }

      const done = await runs.run(continuedWorkflow(scenario), resume);
      expect(done.output).toEqual({ id: 'T1' });
      expect(attempts(done)[3]).not.toHaveProperty('newSession');
      expect(attempts(done)[3]?.continues?.attempt).toBe(1);
      // The agent knows only of its own session, so it hears why that ended and what it broke.
      expect((await starts(root)).at(-1)?.told).toBe(
        `quiet-choir stopped this session before a report was accepted (reason: it was interrupted).\n${todo}\nYour last report breaks these rules:\n- id: not T1`,
      );
      expect(await onDisk(root)).toEqual([]);
    },
  );

  it.for([
    ['codex', 'invalid-request', 'the conversation of attempt 2 was refused'],
    ['claude', 'unknown', 'the conversation of attempt 2 is no longer on disk'],
  ] as const)(
    'starts again after %s could not read the conversation',
    async ([program, kind, reason], { cwd: root, runs }) => {
      const scenario: Scenario = {
        program,
        root,
        sessions: [[{ text: 'Working.' }, hang], [], [report('T1')]],
      };
      await interrupted(scenario, runs);
      for (const path of await onDisk(root)) await writeFile(path, '');
      const resume = { ...continuedOptions(scenario), resume: true };
      await expect(runs.run(continuedWorkflow(scenario), resume)).rejects.toThrow();
      const failed = await readRun({ stateDir: join(root, 'state'), runId });
      expect(attempts(failed)[1]).toMatchObject({ errorKind: kind, continues: { attempt: 1 } });

      const done = await runs.run(continuedWorkflow(scenario), resume);
      expect(attempts(done)[2]?.newSession).toBe(reason);
      expect((await starts(root)).at(-1)?.told).toBe('Do the task.');
    },
  );

  it.for(['claude', 'codex'] as const)(
    'starts again when %s has another home now, and does not look for the session there',
    async (program, { cwd: root, runs, onTestFinished }) => {
      onTestFinished(() => void vi.unstubAllEnvs());
      const live = (directory: string): void => {
        for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'])
          vi.stubEnv(name, join(home(root), directory));
      };
      const scenario: Scenario = {
        program,
        root,
        inheritHome: true,
        sessions: [[{ text: 'Working.' }, hang], [report('T1')]],
      };
      live('old');
      await interrupted(scenario, runs);
      live('new');
      const run = await runs.run(continuedWorkflow(scenario), {
        ...continuedOptions(scenario),
        resume: true,
      });
      expect(attempts(run)).toHaveLength(2);
      expect(attempts(run)[1]?.newSession).toBe(
        'the program keeps its conversations in another folder now',
      );
      expect((await starts(root))[1]?.told).toBe('Do the task.');
      expect(await onDisk(root)).toEqual([]);
    },
  );

  it('says which rules an accepted report breaks when the schema became stricter', async ({
    cwd: root,
    runs,
  }) => {
    const scenario: Scenario = {
      program: 'codex',
      root,
      sessions: [[report('T9'), hang], [report('T1')]],
    };
    await interrupted(scenario, runs);
    // As if quiet-choir had died just after an earlier, less strict schema accepted the report.
    const record = join(root, 'state', runId, 'run.json');
    const saved = JSON.parse(await readFile(record, 'utf8')) as RunRecord;
    const [attempt] = attempts(saved);
    if (attempt)
      attempt.report = { rejected: 0, accepted: { at: attempt.startedAt, value: { id: 'T9' } } };
    await writeFile(record, JSON.stringify(saved));

    const run = await runs.run(continuedWorkflow(scenario), {
      ...continuedOptions(scenario),
      resume: true,
    });
    expect(run.output).toEqual({ id: 'T1' });
    expect((await starts(root))[1]?.told).toBe(
      `Your last report cannot be used (reason: the rules have changed).\n${todo}\nYour last report breaks these rules:\n- id: not T1`,
    );
  });

  it('shows the new schema when only that changed, and starts again when the prompt did', async ({
    cwd: root,
    runs,
  }) => {
    const scenario: Scenario = {
      program: 'claude',
      root,
      sessions: [[report('T9')], [{ report: { id: 7 } }], [{ report: { id: 7, more: true } }]],
    };
    const options = continuedOptions(scenario);
    await expect(runs.run(continuedWorkflow(scenario), options)).rejects.toThrow('not T1');
    const resume = { ...options, resume: true, acceptCodeChange: true };
    // Its JSON Schema differs, so the step is defined anew, but the conversation is still of use.
    const Other = z.object({ id: z.literal(8).describe('MARKED') });
    await expect(runs.run(continuedWorkflow(scenario, Other), resume)).rejects.toThrow();
    const [, second] = await starts(root);
    expect(second?.told).toContain('Your last report breaks these rules:\n- id: ');
    expect(second?.told).toMatch(
      /The result must now match this JSON Schema, which replaces the earlier one:\n.*MARKED/u,
    );
    // Conversations of both sessions, because the second is a copy that refers to files of the first.
    expect((await onDisk(root)).filter((path) => path.endsWith('.jsonl'))).toHaveLength(2);

    const kept: string[][] = [];
    const run = await runs.run(
      continuedWorkflow({ ...scenario, prompt: 'Do another task.' }, z.json()),
      {
        ...resume,
        onEvent: async ({ type }) => {
          if (type === 'agent.started') kept.push(await onDisk(root));
        },
      },
    );
    expect((await starts(root))[2]?.told).toBe('Do another task.');
    expect(attempts(run)[2]?.newSession).toBe('its definition has changed');
    // Nothing goes on with the old ones, so they went before the new session began.
    const old = attempts(run).flatMap(({ attempt, sessionId }) => (attempt < 3 ? [sessionId] : []));
    expect(old).toEqual([expect.any(String), expect.any(String)]);
    expect(kept[0]?.filter((path) => old.some((id) => path.includes(String(id))))).toEqual([]);
    expect(attempts(run)).toMatchObject([{ attempt: 1 }, { attempt: 2 }, { attempt: 3 }]);
    expect(await onDisk(root)).toEqual([]);
  });

  it.for<[string, Partial<Scenario>, RegExp]>([
    [
      'the program was updated',
      { version: '2.1.301' },
      /^the program has changed from .*session-agent\.mjs 2\.1\.300 to .* 2\.1\.301$/u,
    ],
    ['the conversation is gone', {}, /^the conversation of attempt 1 is no longer on disk$/u],
  ])('starts again and says why when %s', async ([, change, reason], { cwd: root, runs }) => {
    const scenario: Scenario = {
      program: 'claude',
      root,
      sessions: [[report('T9')], [report('T1')]],
    };
    await expect(runs.run(continuedWorkflow(scenario), continuedOptions(scenario))).rejects.toThrow(
      'not T1',
    );
    if (change.version === undefined) await rm(home(root), { recursive: true });
    // The version is no part of the call, but it is in the environment of the fake.
    const definition = continuedWorkflow(scenario);
    const run = await runs.run(definition, {
      ...continuedOptions(scenario),
      resume: true,
      ...(change.version === undefined
        ? {}
        : { harness: updated(continuedOptions(scenario).harness, change.version) }),
    });
    expect(attempts(run)[1]?.newSession).toMatch(reason);
    expect((await starts(root))[1]?.told).toBe('Do the task.');
  });

  it('keeps the files while the step can go on, and rm takes them with the run', async ({
    cwd: root,
    runs,
  }) => {
    const scenario: Scenario = { program: 'codex', root, sessions: [[report('T9')]] };
    await expect(runs.run(continuedWorkflow(scenario), continuedOptions(scenario))).rejects.toThrow(
      'not T1',
    );
    const kept = await onDisk(root);
    expect(kept).toHaveLength(2);
    const own = join(home(root), 'sessions/2026/12/24/rollout-of-the-user.jsonl');
    await writeFile(own, '{"payload":{"session_id":"another"}}');
    const removal = { runId, stateDir: join(root, 'state') };
    const planned = await removeRun({ ...removal, dryRun: true }, new NodeProcessRunner());
    expect(planned).toMatchObject({ kind: 'removed', result: { dryRun: true } });
    if (planned.kind !== 'removed') return;
    expect(planned.result.conversations?.toSorted()).toEqual(kept.toSorted());
    expect(await onDisk(root)).toHaveLength(3);
    const removed = await removeRun(removal, new NodeProcessRunner());
    expect(removed).toMatchObject({ kind: 'removed', result: { removed: true, warnings: [] } });
    expect(await onDisk(root)).toEqual([own]);
  });
});

/** The same harness after its program was updated. */
function updated(harness: Harness | undefined, version: string): Harness {
  if (!harness) throw new Error('No harness.');
  return {
    kind: 'cli',
    invoke: (request, invocation) => harness.invoke(request, invocation),
    sessionFiles: (request) => harness.sessionFiles?.(request) ?? null,
    metadata: async (request, invocation) => ({
      ...(await harness.metadata?.(request, invocation)),
      binary: 'claude',
      version,
    }),
  };
}

describe('the end of a step', () => {
  it.for<[string, Partial<Scenario>, unknown]>([
    ['it completes', { sessions: [[report('T1')]] }, { id: 'T1' }],
    [
      'its failure is saved as data',
      { sessions: [[report('T9')]], onError: 'return' },
      { ok: false, error: { kind: 'schema' } },
    ],
  ])(
    'takes the conversations away when %s, before the workflow goes on',
    async ([, change, output], { cwd: root, runs }) => {
      const scenario: Scenario = { program: 'claude', root, sessions: [], ...change };
      const call = continuedWorkflow(scenario);
      const kept: string[][] = [];
      const run = await runs.run(
        defineWorkflow({
          ...call,
          run: async (ctx, input) => {
            const result = await call.run(ctx as never, input);
            kept.push(await onDisk(root));
            return result;
          },
        }),
        continuedOptions(scenario),
      );
      expect(run.output).toMatchObject(output as object);
      expect(kept).toEqual([[]]);
      expect(attempts(run)[0]).not.toHaveProperty('conversation');
    },
  );

  it('takes away what a completed run left unfinished', async ({ cwd: root, runs }) => {
    const scenario: Scenario = { program: 'claude', root, sessions: [[report('T9')]] };
    const call = continuedWorkflow(scenario);
    const kept: number[] = [];
    const run = await runs.run(
      defineWorkflow({
        ...call,
        run: async (ctx, input) => {
          // The body goes on without the step, so nothing ever goes on with its session.
          await call.run(ctx as never, input).catch(() => null);
          kept.push((await onDisk(root)).length);
          return null;
        },
      }),
      continuedOptions(scenario),
    );
    expect(kept).toEqual([2]);
    expect(run.steps['call']?.status).toBe('failed');
    expect(await onDisk(root)).toEqual([]);
  });

  it('leaves the files alone in a dry run of the resume, and in a fork', async ({
    cwd: root,
    runs,
  }) => {
    const scenario: Scenario = {
      program: 'claude',
      root,
      sessions: [[report('T9')], [report('T1')]],
    };
    const options = continuedOptions(scenario);
    await expect(runs.run(continuedWorkflow(scenario), options)).rejects.toThrow('not T1');
    const kept = await onDisk(root);
    expect(kept).toHaveLength(2);
    const copy = await disposableRunCopy(
      await readRun({ stateDir: join(root, 'state'), runId }),
      join(root, 'state'),
    );
    const answer = { text: '', sessionId: null };
    await runs.run(continuedWorkflow(scenario), {
      ...options,
      stateDir: copy.stateDir,
      resume: true,
      rehearsal: {},
      allowHarnessChange: true,
      harness: {
        kind: 'dry-run',
        invoke: async (_request, { report: port }) => {
          await port?.submit({ id: 'T1' });
          return answer;
        },
      },
    });
    await copy.dispose();
    expect(await onDisk(root)).toEqual(kept);

    // A fork copies finished steps only, so it starts this one again, and its files are its own.
    const forked = await runs.run(continuedWorkflow({ ...scenario, sessions: [[report('T1')]] }), {
      ...options,
      runId: 'fork',
      forkFrom: { runId },
    });
    expect(attempts(forked)).toMatchObject([{ attempt: 1, status: 'completed' }]);
    expect(await onDisk(root)).toEqual(kept);
  });
});

it('leaves the conversation of its source alone when a fork has copied the step', async ({
  cwd: root,
  runs,
}) => {
  const scenario: Scenario = { program: 'claude', root, sessions: [[report('T1')]] };
  const options = continuedOptions(scenario);
  const source = await runs.run(continuedWorkflow(scenario), options);
  // As after a deletion that failed: the source still says where the files are.
  const conversation = { directory: root, patterns: ['{session}.jsonl'] };
  const own = join(root, `${String(attempts(source)[0]?.sessionId)}.jsonl`);
  await writeFile(own, 'x');
  const record = join(root, 'state', runId, 'run.json');
  const saved = JSON.parse(await readFile(record, 'utf8')) as RunRecord;
  const [attempt] = attempts(saved);
  if (attempt) attempt.conversation = conversation;
  await writeFile(record, JSON.stringify(saved));

  const forked = await runs.run(continuedWorkflow(scenario), {
    ...options,
    runId: 'fork',
    forkFrom: { runId },
  });
  expect(forked.steps['call']?.reusedFrom).toBeDefined();
  expect(attempts(forked)[0]).not.toHaveProperty('conversation');
  expect(existsSync(own)).toBe(true);
});

describe('two programs', () => {
  it('never share a conversation: one that nobody saw end keeps a retry from it', async ({
    cwd: root,
    runs,
  }) => {
    const path = join(root, 'the-session.jsonl');
    const invocations: HarnessInvocation[] = [];
    const harness: Harness = {
      kind: 'custom',
      sessionFiles: () => ({ directory: root, patterns: ['{session}.jsonl'] }),
      invoke: async (_request, invocation) => {
        invocations.push(invocation);
        // This process stands for a program that is still alive when its call has ended.
        if (invocations.length === 1)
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
        if (invocations.length === 1) throw new Error('lost');
        return { text: '{"id":"T1"}', sessionId: 'the-session' };
      },
    };
    const scenario: Scenario = {
      program: 'claude',
      root,
      sessions: [],
      answer: 'native',
      retry: { maxAttempts: 2, delayMs: 0 },
    };
    const run = await runs
      .run(continuedWorkflow(scenario), { ...continuedOptions(scenario), harness })
      .catch((error: unknown) => error as { run: RunRecord });
    const record = 'run' in run ? run.run : run;
    expect(attempts(record)[1]?.newSession).toBe('the program of attempt 1 may still be running');
    expect(invocations.map(({ continueFrom }) => continueFrom)).toEqual([undefined, undefined]);
  });
});
