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
  able: true,
  stillRunning: false,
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
  const run = { steps: { plan: step([...history, own]) } };
  return lastSession(run, 'plan', own, { ...call, ...now });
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

  it('is the one before when the last left nothing, and the conversation was not the cause', () => {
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
    // Nobody asked the conversation of the first yet: the login had expired, the provider was not
    // ready, or the program ended before a session began, such as over its own configuration.
    for (const early of [
      { sessionId: null, errorKind: 'authentication' },
      { sessionId: null, errorKind: 'protocol' },
      { errorKind: 'authentication' },
      { errorKind: 'rate-limit' },
      { errorKind: 'overloaded' },
      { errorKind: 'network' },
    ] as const) {
      const two = attempt(2, { ...early, continues });
      const found = next([one, two, attempt(3, { ...early, continues })]);
      // One without a session ID has no conversation to look for.
      expect(found?.candidates.map((each) => each.attempt)).toEqual(
        'sessionId' in early ? [1] : [3, 1],
      );
      expect(found).not.toHaveProperty('obstacle');
    }
    // The ID that Claude Code was told to use may have a file, although it never said it.
    const asked = attempt(2, { sessionId: null, requestedSessionId: 'asked-for', continues });
    expect(next([one, asked])?.candidates).toEqual([asked, one]);
    // A program that could not open the conversation cannot do it the next time.
    const unread = attempt(2, { sessionId: null, errorKind: 'invalid-request', continues });
    expect(next([one, unread])?.obstacle).toBe('the conversation of attempt 2 was refused');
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
      'the conversation of attempt 1 was refused',
    ],
    [
      'the program was given another home',
      {},
      { conversation: { ...conversation, directory: '/home/u/other' } },
      'the program keeps its conversations in another folder now',
    ],
    [
      'it ended before it began a session',
      {},
      { sessionId: null, errorKind: 'authentication' },
      'attempt 1 left no conversation',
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
    [
      'nobody saw its program end',
      { stillRunning: true },
      {},
      'the program of attempt 1 may still be running',
    ],
  ])('says why not when %s', (_name, now, last, reason) => {
    const found = next([attempt(1, last)], now);
    if (reason === undefined) expect(found).not.toHaveProperty('obstacle');
    else expect(found?.obstacle).toContain(reason);
  });
});

describe('a session in a checkout', () => {
  const path = '/worktrees/x';
  const worktree = { base: 'b', commit: null, ref: null, files: [], path, handleId: null };
  const kept = { path, stepId: 'plan', attempt: 1, state: 'ready', outcome: 'failed' } as const;
  const asked = (cache: object, last: Partial<AttemptRecord> = {}) => {
    const run = {
      steps: { plan: step([attempt(1, { worktree, ...last })]) },
      worktrees: {
        namespace: 'n',
        repo: '/',
        root: '/worktrees',
        caches: { key: { ...kept, ...cache } },
        handles: {},
        refs: {},
      },
    };
    const goesOn = keptSessions(run).length === 1;
    // Before the attempt has a checkout, nobody knows its program or where its conversation will be.
    const own = attempt(2, { endedBy: 'no-session' });
    delete own.conversation;
    delete own.diagnostics;
    run.steps.plan.attemptHistory?.push(own);
    const obstacle = lastSession(run, 'plan', own, call)?.obstacle;
    expect(goesOn).toBe(obstacle === undefined);
    return obstacle;
  };

  it('goes on while nothing else has used or removed it', () => {
    expect(asked({})).toBeUndefined();
    const lost = 'its checkout is gone or was used again';
    expect(asked({ state: 'removed' })).toBe(lost);
    expect(asked({ stepId: 'other' })).toBe(lost);
    expect(asked({ attempt: 2 })).toBe(lost);
  });

  it('starts again after a read-only call that changed it', () => {
    const readTree = 'a'.repeat(40);
    expect(asked({ readTree })).toBeUndefined();
    const diagnostics = { binary: 'claude', cliVersion: '2.1.300', captureFailed: true };
    expect(asked({ readTree }, { errorKind: 'permission', diagnostics })).toBe(
      'its read-only checkout was changed',
    );
    // The checkout itself is asked about any other failure, such as over a tool that was refused.
    expect(asked({ readTree }, { errorKind: 'permission' })).toBeUndefined();
    expect(asked({ readTree }, { errorKind: 'process', diagnostics })).toBeUndefined();
  });
});

describe('a call that keeps its conversation', () => {
  const policy = (changes: Partial<ContinuingCall['policy']>) => ({
    ...call,
    policy: { ...call.policy, ...changes },
  });
  it('needs transcripts, no wish for a fresh session and an able harness', () => {
    expect(whyNotKept(call)).toBeUndefined();
    expect(whyNotKept(policy({ transcripts: 'on-failure' }))).toBeUndefined();
    expect(whyNotKept(policy({ transcripts: 'off' }))).toBe("transcripts is 'off'");
    const session = (value: 'continue' | 'fresh') =>
      policy({ retry: { maxAttempts: 1, delayMs: 1, session: value } });
    expect(whyNotKept(session('continue'))).toBeUndefined();
    expect(whyNotKept(session('fresh'))).toBe("retry.session is 'fresh'");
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
    // As for the next attempt: a refused conversation is not sent again, and a program that ended
    // before its session has none, unless it was to go on with another.
    expect(keptSessions(run('failed', { errorKind: 'invalid-request' }))).toEqual([]);
    const early = { sessionId: null, errorKind: 'authentication' } as const;
    expect(keptSessions(run('failed', early))).toEqual([]);
    const continues = { attempt: 1, message: 'm' };
    expect(keptSessions(run('failed', { ...early, continues }))).toEqual(['plan']);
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
    expect(continueMessage({ session: attempt(1), answer: 'report' })).toBe(
      `quiet-choir stopped this session before a report was accepted (reason: time limit).\n${todo('call report')}`,
    );
    expect(continueMessage({ session: attempt(1), answer: 'text' })).toBe(
      `quiet-choir stopped this session before its final answer (reason: time limit).\n${todo('give your final answer')}`,
    );
  });

  it('has the error of a capture that failed after the answer', () => {
    const session = attempt(1, {
      errorKind: 'process',
      error: 'Git add failed: x\n',
      diagnostics: { captureFailed: true },
    });
    const reason = '(reason: the files of its checkout could not be captured).';
    const rest = (then: string) =>
      `${todo(then)}\nThe capture failed with this error. If its cause is in the files, correct that first:\nGit add failed: x`;
    const accepted = { at: '2026-12-24T00:00:00.000Z', value: 1, spent: true } as const;
    expect(
      continueMessage({
        session: { ...session, report: { rejected: 0, accepted } },
        answer: 'report',
      }),
    ).toBe(`Your last report cannot be used ${reason}\n${rest('call report')}`);
    for (const answer of ['native', 'text'] as const)
      expect(continueMessage({ session, answer })).toBe(
        `This session ended before its answer was accepted ${reason}\n${rest('give your final answer')}`,
      );
  });

  it('has the broken rules, and the schema when it is another one', () => {
    expect(
      continueMessage({
        session: attempt(1, { errorKind: 'schema' }),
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

  it('names the last answer as the session gave it, whatever the call asks for now', () => {
    const session = attempt(1, { errorKind: 'schema' });
    const told = (report: AttemptRecord['report'], answer: 'report' | 'native') =>
      continueMessage({
        session: { ...session, ...(report === undefined ? {} : { report }) },
        answer,
        rules: '- id: not T1',
      }).split('\n');
    expect(told(undefined, 'report')).toEqual([
      'This session ended before a report was accepted (reason: broken rules).',
      todo('call report'),
      'Your last answer breaks these rules:',
      '- id: not T1',
    ]);
    expect(told({ rejected: 1 }, 'native')).toEqual([
      'This session ended before its answer was accepted (reason: broken rules).',
      todo('give your final answer'),
      'Your last report breaks these rules:',
      '- id: not T1',
    ]);
  });

  it.each<[Partial<AttemptRecord>, string]>([
    [{ errorKind: 'turn-limit' }, 'This session ended before a report was accepted (reason: turn'],
    [{ errorKind: 'no-report' }, '(reason: no report)'],
    [{ errorKind: 'rate-limit' }, '(reason: usage limit of the model provider)'],
    [{ errorKind: 'network' }, '(reason: the connection to the model provider was lost)'],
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
  ])('says for %o: %s', (ended, text) => {
    expect(continueMessage({ session: attempt(1, ended), answer: 'report' })).toContain(text);
  });

  it('says that an accepted report breaks the rules of now, and not why the session ended', () => {
    const report = { rejected: 0, accepted: { at: '2026-12-24T00:00:00.000Z', value: 'T9' } };
    const session = attempt(1, { status: 'interrupted', report });
    expect(continueMessage({ session, answer: 'report', rules: '- id: not T1' })).toBe(
      `Your last report cannot be used (reason: the rules have changed).\n${todo('call report')}\nYour last report breaks these rules:\n- id: not T1`,
    );
  });
});
