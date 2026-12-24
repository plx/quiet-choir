// When a saved report may finish an agent step (#23, ADR 0071), as a pure table over saved attempts,
// and what the readers of a run say about it. `test/saved-report.test.ts` runs whole resumes.
import { describe, expect, it } from 'vitest';

import type { AttemptRecord, RunRecord, StepRecord } from '../src/index.js';
import { recordEventLines } from '../src/workflow/loader/event-follow.js';
import { runNextCommands } from '../src/workflow/loader/next-commands.js';
import { chooseRecoveryHint } from '../src/workflow/runtime/recovery-hint.js';
import {
  describeSavedReports,
  sameButForSchema,
  savedReports,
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

describe('a report counts', () => {
  const response = '{"id":"A"}';
  it.each<[string, Partial<AttemptRecord>, boolean | undefined]>([
    ['accepted, then the engine died', { report: accepted }, true],
    ['accepted, then cut off again', { report: accepted, status: 'cancelled' }, true],
    ['accepted, but its files were refused', { report: accepted, status: 'failed' }, undefined],
    ['accepted and used', { report: { rejected: 0, accepted: { at } } }, undefined],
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

  it('only from the last attempt', () => {
    const history = [attempt({ report: accepted }), attempt({ attempt: 2 })];
    expect(savedReports(run(step(history)))).toEqual([]);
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
  const failed = (count = 1) =>
    step(
      Array.from({ length: count }, (_, index) =>
        attempt({
          attempt: index + 1,
          status: 'failed',
          errorKind: 'schema',
          error: `refused ${'x'.repeat(index)}`,
          report: refused,
          response: '{"id":"A"}',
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
      const advice = failedStepAdvice(record, cause);
      const hint = chooseRecoveryHint({
        cause,
        rehearsal: false,
        recordedWork: true,
        allTerminal: false,
        sourceChanged: false,
        runId: 'r1',
        launchable: true,
        ...(advice ? { step: advice } : {}),
      });
      expect(hint).toContain(`${note} Completed steps are reused.`);
    }
  });

  it('name at most five steps', () => {
    const reports = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((stepId) => ({
      stepId,
      accepted: false,
    }));
    expect(describeSavedReports(reports)).toBe(
      ' The last report of steps a, b, c, d, e and 2 more was refused: if only the schema of such a step changes and accepts it, a resume finishes the step without a new session.',
    );
    expect(describeSavedReports([])).toBe('');
  });

  it('follow a step into the execution that finished it', () => {
    const later = '2026-12-24T01:00:01.000Z';
    const executions = [
      { n: 1, startedAt: at, endedAt: null },
      { n: 2, startedAt: '2026-12-24T01:00:00.000Z', endedAt: later },
    ] as unknown as NonNullable<RunRecord['executions']>;
    const lines = (changes: Partial<AttemptRecord>) => {
      const call = step([attempt({ status: 'completed', ...changes })], { status: 'completed' });
      const record = run(call, { status: 'completed', executions });
      return recordEventLines(record, null, { afterExecution: 1 }).lines.map(
        (line) => (JSON.parse(line) as { t: string }).t,
      );
    };
    const report = (accepted: string) => ({ rejected: 0, accepted: { at: accepted } });
    // The engine had died, so the attempt ended when its report was used.
    expect(lines({ report: report(at), finishedAt: later })).toEqual([later]);
    // The session had ended, and a later schema accepted its report.
    expect(lines({ report: report(later) })).toEqual([later]);
    expect(lines({ report: report(at) })).toEqual([]);
    expect(lines({})).toEqual([]);
  });
});
