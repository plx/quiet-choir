// When an attempt goes on with the last session of its step, and what the agent is told (#23, ADR
// 0074), as pure tables over saved attempts. test/continued-sessions.test.ts runs them.
import { describe, expect, it } from 'vitest';
import type { AttemptRecord, RunRecord, StepRecord } from '../src/index.js';
import { runNextCommands } from '../src/workflow/loader/next-commands.js';
import { chooseRecoveryHint } from '../src/workflow/runtime/recovery-hint.js';
import {
  continueMessage,
  describeKeptSessions,
  keptSessions,
  lastSession,
  whyNotKept,
  type ContinuingCall,
} from '../src/workflow/runtime/continue-session.js';

const identity = { prompt: 'p', schema: 's', model: 'm' };
const call: ContinuingCall = {
  policy: { retry: { maxAttempts: 1, delayMs: 100 }, transcripts: 'on' },
  isolated: false,
  able: true,
  identity,
  requestedModel: null,
  effort: null,
};
const conversation = { directory: '/home/u/.claude', patterns: ['projects/*/{session}.jsonl'] };

function attempt(number: number, changes: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    policy: call.policy,
    sources: {},
    requestedModel: null,
    effort: null,
    attempt: number,
    fingerprint: 'f',
    startedAt: '2026-12-24T00:00:00.000Z',
    finishedAt: '2026-12-24T00:01:00.000Z',
    status: 'failed',
    errorKind: 'timeout',
    error: 'too late',
    sessionId: `session-${String(number)}`,
    conversation,
    diagnostics: { binary: 'claude', cliVersion: '2.1.300' },
    ...changes,
  };
}

const step = (attemptHistory: AttemptRecord[], changes: Partial<StepRecord> = {}): StepRecord => ({
  kind: 'agent',
  harness: 'claude',
  revision: 1,
  fingerprint: 'f',
  identity,
  status: 'running',
  attempts: attemptHistory.length,
  output: null,
  error: null,
  wakeAt: null,
  attemptHistory,
  ...changes,
});

/** What attempt 9 finds after `history`. */
const next = (
  history: AttemptRecord[],
  now: Partial<ContinuingCall> = {},
  current: Partial<AttemptRecord> = {},
) => {
  const own = attempt(9, { status: 'running', endedBy: 'no-session', ...current });
  return lastSession(step([...history, own]), own, { ...call, ...now });
};

describe('the session to go on with', () => {
  it('is the last one, and there is none before the first', () => {
    expect(next([])).toBeUndefined();
    expect(next([attempt(1, { endedBy: 'no-session' })])).toBeUndefined();
    const [one, two] = [attempt(1), attempt(2)];
    expect(next([one, two])).toEqual({ last: two, candidates: [two] });
    // An attempt that never got to its program says nothing about the session before it.
    expect(next([one, attempt(2, { endedBy: 'no-session' })])?.last).toBe(one);
  });

  it('is the one before when a stop from outside left nothing of the last', () => {
    const one = attempt(1);
    const continues = { attempt: 1, message: 'm' };
    for (const stopped of [
      { endedBy: 'interruption', status: 'cancelled' },
      { status: 'interrupted' },
    ] as const) {
      const two = attempt(2, { ...stopped, continues });
      expect(next([one, two])).toEqual({ last: two, candidates: [two, one] });
    }
    // This one had its chance: what it met there, it would meet again.
    const failed = attempt(2, { continues });
    expect(next([one, failed])?.candidates).toEqual([failed]);
    // A new session is no part of the one before it.
    const fresh = attempt(2, { status: 'interrupted' });
    expect(next([one, fresh])?.candidates).toEqual([fresh]);
  });

  it.each<[string, Partial<ContinuingCall>, Partial<AttemptRecord>, string | undefined]>([
    ['the prompt changed', { identity: { ...identity, prompt: 'q' } }, {}, 'its definition has'],
    ['the model changed', { requestedModel: 'opus' }, {}, 'its definition has changed'],
    ['the effort changed', { effort: 'high' }, {}, 'its definition has changed'],
    ['only the schema changed', { identity: { ...identity, schema: 't' } }, {}, undefined],
    [
      'the provider refused it',
      {},
      { errorKind: 'invalid-request' },
      'the provider refused the conversation of attempt 1',
    ],
    [
      'the program was updated',
      {},
      { diagnostics: { binary: 'claude', cliVersion: '2.1.299' } },
      'the program has changed from claude 2.1.299 to claude 2.1.300',
    ],
    ['its version is not known', {}, { diagnostics: { cliVersion: null } }, undefined],
    [
      'it left nothing on disk',
      {},
      { conversation: undefined } as never,
      'attempt 1 left no conversation',
    ],
    [
      'its harness cannot continue',
      { able: false },
      {},
      'its harness cannot continue a session of this call',
    ],
  ])('says why not when %s', (_name, now, last, reason) => {
    const found = next([attempt(1, last)], now);
    if (reason === undefined) expect(found).not.toHaveProperty('obstacle');
    else expect(found?.obstacle).toContain(reason);
  });
});

describe('a call that keeps its conversation', () => {
  const policy = (changes: Partial<ContinuingCall['policy']>) => ({
    ...call,
    policy: { ...call.policy, ...changes },
  });
  it('needs transcripts, no wish for a fresh session, no checkout and an able harness', () => {
    expect(whyNotKept(call)).toBeUndefined();
    expect(whyNotKept(policy({ transcripts: 'on-failure' }))).toBeUndefined();
    expect(whyNotKept(policy({ transcripts: 'off' }))).toBe("transcripts is 'off'");
    const session = (value: 'continue' | 'fresh') =>
      policy({ retry: { maxAttempts: 1, delayMs: 1, session: value } });
    expect(whyNotKept(session('continue'))).toBeUndefined();
    expect(whyNotKept(session('fresh'))).toBe("retry.session is 'fresh'");
    expect(whyNotKept({ ...call, isolated: true })).toContain('worktree');
    expect(whyNotKept({ ...call, able: false })).toContain('harness');
  });

  it('is named while a resume can go on with it', () => {
    const run = (status: StepRecord['status'], last: Partial<AttemptRecord> = {}) => ({
      steps: { plan: step([attempt(1), attempt(2, last)], { status }) },
    });
    for (const status of ['running', 'failed', 'cancelled'] as const)
      expect(keptSessions(run(status))).toEqual(['plan']);
    for (const status of ['completed', 'settled-failed', 'superseded'] as const)
      expect(keptSessions(run(status))).toEqual([]);
    expect(keptSessions(run('failed', { conversation: undefined } as never))).toEqual([]);
    expect(keptSessions(run('failed', { endedBy: 'no-session' }))).toEqual(['plan']);
    // The report finishes the step without its session.
    const report = { rejected: 0, accepted: { at: '2026-12-24T00:00:00.000Z', value: 1 } };
    expect(keptSessions(run('failed', { report }))).toEqual([]);
    expect(describeKeptSessions([])).toBe('');
    expect(describeKeptSessions(['a'])).toBe(
      ' A resume goes on with the last session of step a, unless more than the schema changed.',
    );
    expect(describeKeptSessions(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toContain(
      'steps a, b, c, d, e and 2 more,',
    );
  });

  it('is named in the next command and in the recovery hint', () => {
    const note =
      ' A resume goes on with the last session of step plan, unless more than the schema changed.';
    const run = {
      formatVersion: 7,
      id: 'r1',
      launch: { entrypoint: '/w.ts', tsconfig: null },
      steps: { plan: step([attempt(1, { status: 'interrupted', errorKind: undefined } as never)]) },
    } as unknown as RunRecord;
    for (const status of ['suspended', 'stale'] as const)
      expect(
        runNextCommands({ ...run, status: 'running' }, status, '/s', ['qc'])[0]?.why,
      ).toContain(note);
    const hint = (sessions?: string[]) =>
      chooseRecoveryHint({
        cause: { kind: 'effect' },
        rehearsal: false,
        recordedWork: true,
        allTerminal: false,
        sourceChanged: false,
        runId: 'r1',
        launchable: true,
        ...(sessions ? { sessions } : {}),
      });
    expect(hint(keptSessions(run))).toContain(note);
    expect(hint()).not.toContain('last session');
  });
});

describe('what the agent is told', () => {
  const todo = (then: string) =>
    `Files may have changed since then. Check what is already done, do only what is missing, then ${then}.`;

  it('names why quiet-choir stopped it, and what to do', () => {
    expect(continueMessage({ last: attempt(1), answer: 'report' })).toBe(
      `quiet-choir stopped this session before a report was accepted (reason: time limit).\n${todo('call report')}`,
    );
    expect(continueMessage({ last: attempt(1), answer: 'text' })).toBe(
      `quiet-choir stopped this session before its final answer (reason: time limit).\n${todo('give your final answer')}`,
    );
  });

  it('has the broken rules, and the schema when it is another one', () => {
    expect(
      continueMessage({
        last: attempt(1, { errorKind: 'schema' }),
        answer: 'native',
        rules: '- id: not T1',
        schema: { type: 'object' },
      }),
    ).toBe(
      [
        'This session ended before its answer was accepted (reason: broken rules).',
        todo('give your final answer'),
        'Your last answer breaks these rules:\n- id: not T1',
        'The result must now match this JSON Schema, which replaces the earlier one:\n{"type":"object"}',
      ].join('\n'),
    );
  });

  it.each<[Partial<AttemptRecord>, string]>([
    [{ errorKind: 'turn-limit' }, 'This session ended before a report was accepted (reason: turn'],
    [{ errorKind: 'no-report' }, '(reason: no report)'],
    [{ errorKind: 'rate-limit' }, '(reason: usage limit of the model provider)'],
    [{ errorKind: 'process' }, '(reason: the program failed)'],
    [{ endedBy: 'interruption' }, 'quiet-choir stopped this session before a report was accepted'],
    [{ endedBy: 'interruption', errorKind: 'cancelled' }, '(reason: it was interrupted)'],
    [{ endedBy: 'cancellation', errorKind: 'cancelled' }, '(reason: the run was cancelled)'],
    [{ endedBy: 'other-failure' }, '(reason: something else in the run failed)'],
    [{ status: 'interrupted' }, '(reason: quiet-choir itself was stopped)'],
    [
      {
        errorKind: 'permission',
        report: { rejected: 0, accepted: { at: '2026-12-24T00:00:00.000Z' } },
      },
      'Your last report cannot be used (reason: a tool was refused).',
    ],
    [
      { errorKind: 'declined' },
      '(reason: you declined the task).\nYou are asked to try once more.\n',
    ],
  ])('says for %o: %s', (last, text) => {
    expect(continueMessage({ last: attempt(1, last), answer: 'report' })).toContain(text);
  });
});
