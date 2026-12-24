// When a saved report may finish an agent step (#23, ADR 0071), as a pure table over saved attempts,
// and what the readers of a run say about it. `test/saved-report.test.ts` runs whole resumes.
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, RunRecord, StepRecord } from '../src/index.js';
import { recordEventLines } from '../src/workflow/loader/event-follow.js';
import { runNextCommands } from '../src/workflow/loader/next-commands.js';
import { chooseRecoveryHint, type RecoveryCause } from '../src/workflow/runtime/recovery-hint.js';
import {
  describeSavedReports,
  sameButForSchema,
  savedReport,
  savedReports,
  takeUpReport,
  usableReport,
} from '../src/workflow/runtime/saved-report.js';
import { failedStepAdvice, resumeAdvice } from '../src/workflow/runtime/step-sessions.js';

const at = '2026-12-24T00:00:00.000Z';
const accepted = { rejected: 0, accepted: { at, value: { id: 'T1' } } };
const refused = { rejected: 1 };

function attempt(changes: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    attempt: 1,
    fingerprint: 'a',
    execution: 1,
    policy: { retry: { maxAttempts: 1, delayMs: 100 } },
    sources: {},
    requestedModel: null,
    effort: null,
    request: { harness: 'claude' } as NonNullable<AttemptRecord['request']>,
    startedAt: at,
    finishedAt: at,
    status: 'interrupted',
    error: null,
    ...changes,
  };
}
function step(history: AttemptRecord[], changes: Partial<StepRecord> = {}): StepRecord {
  return {
    kind: 'agent',
    harness: 'claude',
    revision: 1,
    fingerprint: 'a',
    identity: { prompt: 'p', schema: 's' },
    status: 'running',
    attempts: history.length,
    attemptHistory: history,
    output: null,
    error: null,
    wakeAt: null,
    seq: 1,
    ...changes,
  };
}
const run = (call: StepRecord, changes: Partial<RunRecord> = {}): RunRecord =>
  ({
    formatVersion: 7,
    id: 'r1',
    status: 'running',
    steps: { call },
    launch: { entrypoint: '/w.ts', tsconfig: null },
    ...changes,
  }) as unknown as RunRecord;
const answerOf = (changes: Partial<AttemptRecord>, call: Partial<StepRecord> = {}) =>
  savedReports(run(step([attempt(changes)], call)))[0]?.accepted;

const response = '{"id":"A"}';

describe('a report counts', () => {
  it.each<[string, Partial<AttemptRecord>, boolean | undefined]>([
    ['accepted, then the engine died', { report: accepted }, true],
    ['accepted, then cut off again', { report: accepted, status: 'cancelled' }, true],
    ['accepted, then a write of the run failed', { report: accepted, status: 'failed' }, true],
    ['accepted and used', { report: { rejected: 0, accepted: { at } } }, undefined],
    [
      'accepted, but its files were refused',
      { report: { rejected: 0, accepted: { ...accepted.accepted, spent: true } } },
      undefined,
    ],
    ['refused, and the session failed', { report: refused, response, status: 'failed' }, false],
    ['refused, then the engine died', { report: refused, response }, false],
    [
      'refused, and cut to its first 256 KiB',
      { report: refused, response, responseTruncated: true },
      undefined,
    ],
    ['refused, and kept as something else', { report: refused, response: 'Bye.' }, undefined],
    ['refused without a result', { report: refused, response: '' }, undefined],
    [
      'refused, then the agent declined',
      { report: { ...refused, declined: { at, reason: 'No.' } }, response },
      undefined,
    ],
    ['a last message only', { report: { rejected: 0 }, response }, undefined],
    ['no report at all', { response }, undefined],
  ])('%s: %s', (_name, changes, expected) => {
    expect(answerOf(changes)).toBe(expected);
  });

  it.each<[string, Partial<StepRecord>]>([
    ['completed', { status: 'completed' }],
    ['settled', { status: 'settled-failed' }],
    ['no longer reached', { status: 'superseded' }],
  ])('not of a step that is %s', (_name, call) => {
    expect(answerOf({ report: accepted }, call)).toBeUndefined();
  });

  it.each<[string, Partial<AttemptRecord>[], number | undefined]>([
    ['a session', [{}], undefined],
    ['a session that Ctrl-C stopped', [{ endedBy: 'interruption' }], undefined],
    ['an attempt that started none', [{ endedBy: 'no-session' }], 1],
    ['two such attempts', [{ endedBy: 'no-session' }, { endedBy: 'no-session' }], 1],
    ['one of each', [{}, { endedBy: 'no-session' }], undefined],
  ])('only from the last session: before %s', (_name, later, expected) => {
    for (const report of [accepted, refused]) {
      const history = [{ report, response }, ...later].map((changes, index) =>
        attempt({ attempt: index + 1, ...changes }),
      );
      expect(usableReport(run(step(history)), 'call')?.attempt.attempt).toBe(expected);
    }
  });

  it('and its attempt becomes the last one, without what it recorded about its end', () => {
    const call = step([
      attempt({
        report: refused,
        response,
        status: 'failed',
        error: 'no',
        errorStack: 'no',
        errorKind: 'schema',
        failureOrigin: 'other',
        validationIssues: [{ message: 'no' }],
        endedBy: 'cancellation',
      }),
      attempt({ attempt: 2, endedBy: 'no-session' }),
    ]);
    const report = savedReport(call);
    if (!report) throw new Error('There is no report.');
    takeUpReport(call, report);
    expect(call.attemptHistory?.map((one) => one.attempt)).toEqual([2, 1]);
    const [, taken] = call.attemptHistory ?? [];
    expect(taken).toEqual({
      ...attempt({ response, status: 'running', errorStack: null }),
      report: {
        rejected: 1,
        accepted: { at: expect.any(String) as string, value: { id: 'A' } },
      },
    });
  });

  it('with onPermissionDenied fail only when no tool was refused', () => {
    const strict = { identity: { prompt: 'p', schema: 's', onPermissionDenied: 'fail' } };
    const told = (permissionDenials: number) => ({ diagnostics: { permissionDenials } });
    expect(answerOf({ report: accepted }, strict)).toBeUndefined();
    expect(answerOf({ report: accepted, ...told(1) }, strict)).toBeUndefined();
    expect(answerOf({ report: accepted, ...told(0) }, strict)).toBe(true);
    expect(answerOf({ report: accepted, ...told(1) })).toBe(true);
  });

  it('with its checkout only while nothing used or removed that', () => {
    const path = '/worktrees/x';
    const call = step([
      attempt({
        report: accepted,
        worktree: { base: 'b', commit: null, ref: null, files: [], path, handleId: null },
      }),
    ]);
    const cache = { path, stepId: 'call', attempt: 1, state: 'ready', outcome: 'running' } as const;
    const reports = (changes: object) =>
      savedReports(
        run(call, {
          worktrees: {
            namespace: 'n',
            repo: '/',
            root: '/worktrees',
            caches: { key: { ...cache, ...changes } },
            handles: {},
            refs: {},
          },
        }),
      ).length;
    expect(reports({})).toBe(1);
    for (const gone of [
      { state: 'removed' },
      { stepId: 'other' },
      { attempt: 2 },
      { preparing: true },
      { path: '/worktrees/y' },
    ])
      expect(reports(gone), JSON.stringify(gone)).toBe(0);
    expect(savedReports(run(call))).toEqual([]);
    // Attempts 3 and 2 went on with 1, in the checkout that was prepared for 1.
    const [first] = call.attemptHistory ?? [];
    if (!first) throw new Error('There is no attempt.');
    const later = (number: number, from: number) => ({
      ...first,
      attempt: number,
      continues: { attempt: from, message: 'm' },
    });
    call.attemptHistory = [first, later(2, 1), later(3, 2)];
    expect(reports({})).toBe(1);
    expect(reports({ attempt: 3 })).toBe(0);
    expect(reports({ attempt: 4 })).toBe(0);
  });

  it('while the step is defined as it was, apart from its schema', () => {
    const now = { identity: { prompt: 'p', schema: 's' }, requestedModel: null, effort: null };
    const ran = attempt();
    const same = (changes: Partial<typeof now>, call = step([ran])) =>
      sameButForSchema(call, ran, { ...now, ...changes });
    expect(same({})).toBe(true);
    expect(same({ identity: { prompt: 'p', schema: 'wider' } })).toBe(true);
    expect(same({ identity: { prompt: 'other', schema: 's' } })).toBe(false);
    expect(same({ identity: { prompt: 'p', schema: 's', cwd: 'c' } as never })).toBe(false);
    expect(same({ requestedModel: 'other' as never })).toBe(false);
    expect(same({ effort: 'high' as never })).toBe(false);
    // Redefined by an execution that ended before it was finished: the attempt ran under the old one.
    const redefined = step([ran], {
      fingerprint: 'b',
      identity: { prompt: 'p', schema: 'wider' },
      redefinitions: [{ fingerprint: 'a', identity: now.identity, redefinedAt: at }],
    });
    expect(same({ identity: { prompt: 'p', schema: 'wider' } }, redefined)).toBe(true);
    expect(same({}, step([ran], { fingerprint: 'b' }))).toBe(false);
  });
});

describe('the readers of a run', () => {
  const finishes =
    ' An accepted report is saved for step call: a resume finishes such a step with it, without a new session, unless its definition changed.';
  const loosen =
    ' The last report of step call was refused: if only the schema of such a step changes and accepts it, a resume with --accept-code-change finishes the step without a new session.';
  const failed = (count = 1) =>
    step(
      Array.from({ length: count }, (_, index) =>
        attempt({
          attempt: index + 1,
          status: 'failed',
          errorKind: 'schema',
          error: `refused ${'x'.repeat(index)}`,
          report: refused,
          response,
        }),
      ),
      { status: 'failed' },
    );
  const next = (record: RunRecord, status: Parameters<typeof runNextCommands>[1]) =>
    runNextCommands(record, status, '/state', ['choir']).map(({ why }) => why);

  it('say that a resume finishes the step, also when no session is left', () => {
    const three = [1, 2, 3].map((n) =>
      attempt({ attempt: n, status: n === 3 ? 'interrupted' : 'failed', error: 'same' }),
    );
    const spent = run(step(three));
    expect(resumeAdvice(spent)?.nextLimit).toBe(4);
    const saved = run(step([...three.slice(0, 2), { ...three[2], report: accepted } as never]));
    expect(resumeAdvice(saved)).toBeUndefined();
    expect(next(saved, 'stale')).toEqual([
      `The run is marked running but its owner is gone; resume recovers it.${finishes}`,
    ]);
    const interruptedBy = { reason: 'SIGTERM', at };
    expect(next({ ...saved, interruptedBy }, 'suspended')).toEqual([
      `The run was interrupted into a resumable suspension; resume it.${finishes}`,
    ]);
    const cause = { recoveryCause: { kind: 'cancelled' } } as const;
    expect(next({ ...saved, ...cause }, 'failed')).toEqual([
      `Resume the failed run; completed steps are reused and failed ones run again.${finishes}`,
    ]);
  });

  const hintFor = (record: RunRecord, cause: RecoveryCause) => {
    const advice = failedStepAdvice(record, cause);
    return chooseRecoveryHint({
      cause,
      rehearsal: false,
      recordedWork: true,
      allTerminal: false,
      sourceChanged: false,
      runId: 'r1',
      launchable: true,
      reports: savedReports(record),
      ...(advice ? { step: advice } : {}),
    });
  };

  it('say what a looser schema does for a refused report', () => {
    const note =
      ' If only its schema changes and accepts the last report, the step finishes without a new session.';
    const cause = { kind: 'effect' } as const;
    for (const count of [1, 3]) {
      const record = run(failed(count), {
        status: 'failed',
        rootCause: { stepId: 'call' } as never,
        recoveryCause: cause,
      });
      const [change, ...more] = next(record, 'failed');
      expect(change).toContain(`${note} Completed steps are reused.`);
      expect(more.join('')).not.toContain(note);
      const hint = hintFor(record, cause);
      expect(hint).toContain(`${note} Completed steps are reused.`);
      expect(hint).not.toContain(loosen);
    }
  });

  it('say it also where nothing has to change first', () => {
    const late = attempt({ status: 'failed', errorKind: 'timeout', report: refused, response });
    for (const kind of ['effect', 'cancelled', 'configuration', 'authoring'] as const) {
      const cause = { kind };
      const record = run(step([late], { status: 'failed' }), {
        status: 'failed',
        rootCause: { stepId: 'call' } as never,
        recoveryCause: cause,
      });
      expect(next(record, 'failed')).toEqual([
        `Resume the failed run; completed steps are reused and failed ones run again.${loosen}`,
      ]);
      expect(hintFor(record, cause)?.endsWith(loosen), kind).toBe(true);
    }
    const unfinished = run(step([late]));
    expect(next(unfinished, 'stale')[0]?.endsWith(loosen)).toBe(true);
    expect(next(unfinished, 'suspended')[0]?.endsWith(loosen)).toBe(true);
  });

  it('name at most five steps', () => {
    const reports = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((stepId) => ({
      stepId,
      accepted: false,
    }));
    expect(describeSavedReports(reports)).toBe(
      ' The last report of steps a, b, c, d, e and 2 more was refused: if only the schema of such a step changes and accepts it, a resume with --accept-code-change finishes the step without a new session.',
    );
    expect(describeSavedReports([])).toBe('');
  });

  it('follow a step into the execution that finished it', () => {
    const later = '2026-12-24T01:00:01.000Z';
    const executions = [
      { n: 1, startedAt: at, endedAt: null },
      { n: 2, startedAt: '2026-12-24T01:00:00.000Z', endedAt: later },
    ] as unknown as NonNullable<RunRecord['executions']>;
    const report = { rejected: 0, accepted: { at } };
    const lines = (finishedAt: string, changes: Partial<AttemptRecord> = {}) => {
      const ended = attempt({ status: 'completed', report, ...changes });
      // An attempt that started no session comes before the one that finished the step.
      const empty = attempt({ attempt: 2, status: 'failed', endedBy: 'no-session' });
      const call = step([empty, ended], { status: 'completed', finishedAt, warnings: ['How.'] });
      const record = run(call, { status: 'completed', executions });
      return recordEventLines(record, null, { afterExecution: 1 }).lines.map((line) => {
        const { t, ev, msg } = JSON.parse(line) as Record<string, string>;
        return [t, ev, msg];
      });
    };
    const finished = [later, 'step.completed', 'How.'];
    // The engine had died, so the attempt ended when its report was used.
    expect(lines(later, { finishedAt: later })).toEqual([finished]);
    // The session had ended, and the attempt keeps that time.
    expect(lines(later)).toEqual([finished]);
    expect(lines(at)).toEqual([]);
    expect(lines(at, { report: { rejected: 0 } })).toEqual([]);
  });
});
