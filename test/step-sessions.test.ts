// The limit on the sessions of one agent step (#23), as a pure table over saved attempts.
import { describe, expect, it } from 'vitest';
import type {
  AttemptRecord,
  CodeChange,
  ErrorKind,
  RunRecord,
  StepRecord,
  WorkflowIdentity,
} from '../src/index.js';
import {
  DEFAULT_STEP_AGENT_ATTEMPTS,
  describeStepSessions,
  failedStepAdvice,
  refusalAdvice,
  resumeAdvice,
  stepAgentAttemptLimit,
  stepSessionRefusal,
  stepSessions,
  type SessionDefinition,
} from '../src/workflow/runtime/step-sessions.js';

const definition: SessionDefinition = {
  fingerprint: 'a',
  requestedModel: null,
  effort: null,
  policy: {
    retry: { maxAttempts: 1, delayMs: 100 },
    maxTurns: 10,
    maxBudgetUsd: 0.5,
    timeoutMs: 300_000,
    maxRetainedBytes: 1000,
  },
};

function usage(costUsd: number | null, outputTokens: number | null = null) {
  return { inputTokens: null, outputTokens, costUsd };
}

let number = 0;
/** A failed attempt whose message no other attempt repeats, unless `changes` says otherwise. */
function attempt(changes: Partial<AttemptRecord> = {}): AttemptRecord {
  number++;
  return {
    ...definition,
    sources: {},
    attempt: number,
    startedAt: '2026-12-24T00:00:00.000Z',
    finishedAt: '2026-12-24T00:01:00.000Z',
    status: 'failed',
    errorKind: 'process',
    error: `failure ${'x'.repeat(number)}`,
    usage: usage(1),
    ...changes,
  };
}

const refusal = (
  history: readonly AttemptRecord[],
  next: Partial<SessionDefinition> = {},
  limit: number | null = DEFAULT_STEP_AGENT_ATTEMPTS,
  codeChanges?: CodeChange[],
) => stepSessionRefusal(history, { ...definition, ...next }, limit, codeChanges);

/** The workflow of a run, and one whose application passed neither `source` nor `fingerprint`. */
const [workflow, unnamed] = ['code', null].map((code): RunRecord['workflow'] => ({
  name: 'w',
  version: '1',
  fingerprint: 'w',
  identity: { code } as WorkflowIdentity,
})) as [RunRecord['workflow'], RunRecord['workflow']];

const policy = (changes: Partial<SessionDefinition['policy']>): SessionDefinition['policy'] => ({
  ...definition.policy,
  ...changes,
});

describe('the number of sessions', () => {
  it('admits three and refuses the fourth', () => {
    expect(refusal([])).toBeUndefined();
    expect(refusal([attempt(), attempt()])).toBeUndefined();
    expect(refusal([attempt(), attempt(), attempt()])).toMatchObject({
      reason: 'limit',
      limit: 3,
      nextLimit: 4,
      sessions: { count: 3, costUsd: 3, unknownCosts: 0, repeated: null },
    });
  });

  it('uses 3 for a record without a limit, and null for off', () => {
    expect(stepAgentAttemptLimit(undefined)).toBe(3);
    expect(stepAgentAttemptLimit({})).toBe(3);
    expect(stepAgentAttemptLimit({ maxStepAgentAttempts: 7 })).toBe(7);
    expect(stepAgentAttemptLimit({ maxStepAgentAttempts: null })).toBeNull();
    const same = attempt({ error: 'same' });
    expect(refusal([same, same, same, same], {}, null)).toBeUndefined();
  });

  it('lets an explicit retry.maxAttempts above the limit win, and refuses after it', () => {
    const next = { policy: policy({ retry: { maxAttempts: 5, delayMs: 1 } }) };
    const four = [attempt(), attempt(), attempt(), attempt()];
    expect(refusal(four, next)).toBeUndefined();
    expect(refusal([...four, attempt()], next)).toMatchObject({ limit: 5, nextLimit: 6 });
  });

  const three = (changes: Partial<AttemptRecord>) => [1, 2, 3].map(() => attempt(changes));
  it.each<[string, Partial<AttemptRecord>]>([
    ['no agent ran', { endedBy: 'no-session' }],
    ['the run was cancelled', { endedBy: 'cancellation', status: 'cancelled' }],
    ['another step failed', { endedBy: 'other-failure', status: 'cancelled' }],
    ['an old record does not say why it was cancelled', { status: 'cancelled' }],
    ['a rate limit came before any cost', { errorKind: 'rate-limit', usage: usage(0, 0) }],
    ['a rate limit came without a report', { errorKind: 'rate-limit', usage: null }],
    ['the connection failed before any cost', { errorKind: 'network', usage: usage(0, 0) }],
    ['the login had expired', { errorKind: 'authentication', error: 'same', usage: null }],
    [
      'an overload came before the first item of a harness without prices',
      {
        errorKind: 'overloaded',
        usage: usage(null),
        diagnostics: { toolUses: 0, finishedItems: 0 },
      },
    ],
  ])('does not count an attempt when %s', (_name, changes) => {
    expect(refusal(three(changes))).toBeUndefined();
    expect(stepSessions(three(changes), definition, undefined).count).toBe(0);
  });

  it.each<[string, Partial<AttemptRecord>, string]>([
    ['a rate limit after some cost', { errorKind: 'rate-limit' }, 'rate-limit'],
    [
      'a rate limit after a finished item',
      { errorKind: 'rate-limit', usage: usage(null), diagnostics: { finishedItems: 1 } },
      'rate-limit',
    ],
    ['a connection lost after some cost', { errorKind: 'network' }, 'network'],
    [
      'a session that a deadline stopped',
      { endedBy: 'interruption', status: 'cancelled', errorKind: 'cancelled', usage: null },
      'interrupted',
    ],
    [
      'a session whose runner died',
      { status: 'interrupted', errorKind: undefined, usage: null } as never,
      'interrupted',
    ],
    ['a timeout of unknown cost', { errorKind: 'timeout', usage: null }, 'timeout'],
  ])('counts %s', (_name, changes, end) => {
    expect(refusal(three(changes))?.sessions).toMatchObject({ count: 3, ends: [end, end, end] });
  });

  it.each<[string, Partial<SessionDefinition>]>([
    ['prompt or schema', { fingerprint: 'b' }],
    ['model', { requestedModel: 'other' }],
    ['effort', { effort: 'high' }],
  ])('starts a new count for another %s', (_name, next) => {
    const spent = three({});
    expect(refusal(spent, next)).toBeUndefined();
    // Going back to the old definition does not make its sessions disappear.
    expect(refusal([...spent, attempt(next)])).toMatchObject({ sessions: { count: 3 } });
  });

  it.each([
    ['turn-limit', 'maxTurns', 20],
    ['budget-limit', 'maxBudgetUsd', 1],
    ['timeout', 'timeoutMs', 600_000],
    ['output-limit', 'maxRetainedBytes', 2000],
  ] as const)(
    'starts a new count when a %s failure is followed by a higher %s',
    (kind, field, to) => {
      const spent = three({ errorKind: kind });
      const raised = { policy: policy({ [field]: to }) };
      expect(refusal(spent)).toBeDefined();
      expect(refusal(spent, raised)).toBeUndefined();
      // The new count holds for the attempts that follow it.
      const next = attempt({ errorKind: kind, ...raised });
      expect(stepSessions([...spent, next], { ...definition, ...raised }, undefined).count).toBe(1);
    },
  );

  it('keeps the count when the raised limit is not the one that ended the last session', () => {
    expect(
      refusal(three({ errorKind: 'turn-limit' }), { policy: policy({ timeoutMs: 600_000 }) }),
    ).toBeDefined();
    expect(
      refusal(three({ errorKind: 'turn-limit' }), { policy: policy({ maxTurns: 5 }) }),
    ).toBeDefined();
  });
});

describe('two equal failures in a row', () => {
  const issues = (...list: [path: (string | number)[], message: string][]) => ({
    errorKind: 'schema' as const,
    error: 'does not matter',
    validationIssues: list.map(([path, message]) => ({ code: 'custom', path, message })),
  });

  it('refuses a third session, and names a limit that admits it', () => {
    const first = attempt(issues([['items', 0, 'id'], 'T9 should be numbered T1']));
    const second = attempt({
      ...issues([['items', 3, 'id'], 'T4 should be numbered T2']),
      usage: usage(8.4),
    });
    const refused = refusal([first, second]);
    expect(refused).toMatchObject({
      reason: 'repeated',
      nextLimit: 4,
      sessions: { count: 2, repeated: 'items.*.id: T# should be numbered T#' },
    });
    expect(refused && describeStepSessions('plan', refused)).toBe(
      'Step plan failed twice in the same way (items.*.id: T# should be numbered T#). 2 sessions, $9.40.',
    );
    expect(refusal([first, second], {}, 4)).toBeUndefined();
  });

  it('compares the broken rules as a set', () => {
    const one = issues([['a', 0], 'too short'], [['b'], 'missing']);
    const more = issues([['b'], 'missing'], [['a', 1], 'too short'], [['a', 2], 'too short']);
    expect(refusal([attempt(one), attempt(more)])?.sessions.repeated).toBe(
      'a.*: too short and 1 more',
    );
    expect(refusal([attempt(one), attempt(issues([['b'], 'missing']))])).toBeUndefined();
  });

  it('ignores numbers, IDs and paths in other messages', () => {
    const error = (id: string, ms: number) => ({
      errorKind: 'timeout' as const,
      error: `claude timed out after ${String(ms)}ms in /tmp/${id}/out (session ${id})`,
    });
    const refused = refusal([
      attempt(error('0b8d6b0a-3c5e-4f0e-9d3b-0d9b1c1f2a3b', 300_000)),
      attempt(error('9c1f2a3b-7d3b-4f0e-8d3b-1b8d6b0a3c5e', 299_998)),
    ]);
    expect(refused?.sessions.repeated).toBe(
      'timeout: claude timed out after #ms in <path> (session <id>)',
    );
    expect(
      refusal([attempt({ error: 'exit 1' }), attempt({ error: 'exit 1', errorKind: 'protocol' })]),
    ).toBeUndefined();
  });

  it('compares a missing and a declined report by kind alone', () => {
    for (const errorKind of ['no-report', 'declined'] as const) {
      const words = (error: string) => attempt({ errorKind, error });
      const refused = refusal([words('I had no access.'), words('The file is missing.')]);
      expect(refused?.sessions.repeated).toBe(errorKind);
      expect(refused && refusalAdvice({ workflow }, 'plan', refused)).toMatchObject({
        errorKind,
        newCount: true,
      });
    }
    expect(
      refusal([attempt({ errorKind: 'no-report' }), attempt({ errorKind: 'declined' })]),
    ).toBeUndefined();
  });

  it('reads a long message in linear time', () => {
    // A look-ahead for a digit, a letter and a digit took about 15 s on this text.
    const error = `cannot parse ${'1-'.repeat(2048)}`;
    expect(refusal([attempt({ error }), attempt({ error })])?.reason).toBe('repeated');
  });

  it('looks past attempts that say nothing about the step, and only within one count', () => {
    const failed = { error: 'same' };
    const between: Partial<AttemptRecord>[] = [
      { errorKind: 'rate-limit' },
      { errorKind: 'overloaded' },
      { errorKind: 'network' },
      { errorKind: 'authentication' },
      { endedBy: 'interruption', status: 'cancelled', errorKind: 'cancelled' },
      { endedBy: 'other-failure', status: 'cancelled', errorKind: 'cancelled' },
    ];
    for (const changes of between)
      expect(
        refusal([attempt(failed), attempt({ ...changes, error: 'busy' }), attempt(failed)])
          ?.sessions.repeated,
      ).toBe('process: same');
    // Two rate limits in a row are not a repeated failure of the step.
    const busy = { errorKind: 'rate-limit' as const, error: 'busy' };
    expect(refusal([attempt(busy), attempt(busy)])).toBeUndefined();
    expect(refusal([attempt(failed), attempt(), attempt({ ...failed, fingerprint: 'b' })])).toBe(
      undefined,
    );
    const turns = { errorKind: 'turn-limit' as const, error: 'out of turns' };
    expect(
      refusal([attempt(turns), attempt({ ...turns, policy: policy({ maxTurns: 20 }) })], {
        policy: policy({ maxTurns: 20 }),
      }),
    ).toBeUndefined();
  });

  describe('and an accepted code change', () => {
    const change = (at: string, map?: string): CodeChange => ({
      at: `2026-12-24T${at}.000Z`,
      from: null,
      to: 'x',
      files: [],
      components: ['code'],
      ...(map === undefined ? {} : { map }),
    });
    const at = (startedAt: string) =>
      attempt({ error: 'same', startedAt: `2026-12-24T${startedAt}.000Z` });
    const two = [at('01:00:00'), at('02:00:00')];

    it('admits the third session, and only that one', () => {
      expect(refusal(two, {}, 3, [change('00:30:00')])?.reason).toBe('repeated');
      expect(refusal(two, {}, 3, [change('01:30:00')])).toBeUndefined();
      expect(refusal(two, {}, 3, [change('02:30:00')])).toBeUndefined();
      const three = [...two, at('03:00:00')];
      expect(refusal(three, {}, 3, [change('02:30:00'), change('03:30:00')])).toMatchObject({
        reason: 'limit',
        nextLimit: 4,
        sessions: { count: 3, repeated: null },
      });
    });

    it('still finds two equal failures after it', () => {
      const retry = { policy: policy({ retry: { maxAttempts: 9, delayMs: 1 } }) };
      const after = [...two, at('03:00:00')];
      expect(refusal(after, retry, 3, [change('02:30:00')])).toBeUndefined();
      expect(refusal([...after, at('04:00:00')], retry, 3, [change('02:30:00')])?.reason).toBe(
        'repeated',
      );
    });

    it('looks at the last one of the run, not at the mapper that a map took up', () => {
      expect(refusal(two, {}, 3, [change('02:30:00'), change('02:40:00', 'work')])).toBeUndefined();
      expect(refusal(two, {}, 3, [change('02:30:00', 'work')])?.reason).toBe('repeated');
    });
  });

  it('does not take a limit that a continued session met for the same failure', () => {
    const continues = { attempt: 1, message: 'm' };
    for (const errorKind of ['timeout', 'turn-limit'] as const) {
      const met = { errorKind, error: 'limit' };
      expect(refusal([attempt(met), attempt(met)])?.reason).toBe('repeated');
      const further = attempt({ ...met, continues });
      // It went on from where the first one stopped. The number of sessions still ends this.
      expect(refusal([attempt(met), further])).toBeUndefined();
      expect(refusal([attempt(met), further, further])?.reason).toBe('limit');
    }
    for (const errorKind of ['idle-timeout', 'budget-limit', 'no-report'] as const) {
      const same = { errorKind, error: 'same' };
      expect(refusal([attempt(same), attempt({ ...same, continues })])?.reason).toBe('repeated');
    }
  });

  it('names a limit above the default when the count is spent too', () => {
    const same = { error: 'same' };
    expect(refusal([attempt(same), attempt(same)], {}, 2)).toMatchObject({
      reason: 'limit',
      nextLimit: 4,
    });
  });
});

describe('the advice', () => {
  it('names the cause of the last session that counts', () => {
    const schema = { errorKind: 'schema' as const, error: 'same' };
    const stopped = { endedBy: 'other-failure', status: 'cancelled' } as const;
    const refused = refusal([attempt(schema), attempt(schema), attempt(stopped)]);
    expect(refused && refusalAdvice({ workflow }, 'plan', refused)).toEqual({
      stepId: 'plan',
      errorKind: 'schema',
      change: 'Change the prompt or schema of plan',
      newCount: true,
      nextLimit: 4,
      anyCodeChange: true,
    });
  });

  it('names only changes that admit a session', () => {
    const advice = (count: number, errorKind: ErrorKind, run = { workflow }) => {
      const error = (n: number) => (count === 2 ? 'same' : 'x'.repeat(n));
      const refused = refusal(
        Array.from({ length: count }, (_, n) => attempt({ errorKind, error: error(n + 1) })),
      );
      return refused && refusalAdvice(run, 'plan', refused);
    };
    // Any accepted code change admits a third session, but not a fourth.
    expect(advice(2, 'schema')).toMatchObject({
      change: 'Change the prompt or schema of plan',
      anyCodeChange: true,
    });
    const refinement =
      'Change the prompt or schema of plan (a changed refinement alone starts no new count)';
    expect(advice(3, 'schema')?.change).toBe(refinement);
    expect(advice(3, 'schema')).not.toHaveProperty('anyCodeChange');
    // This run cannot notice an edit that leaves the step's definition as it is.
    expect(advice(2, 'schema', { workflow: unnamed })?.change).toBe(refinement);
    expect(advice(2, 'schema', { workflow: unnamed })).not.toHaveProperty('anyCodeChange');
    // The limit can be one of the program's own (#962), which the run sees only in the call.
    for (const count of [2, 3])
      expect(advice(count, 'timeout')?.change).toBe(
        'Raise timeoutMs, set the limit that the error names in env.set of plan, or change its prompt',
      );
    // The run cannot see a file that the agent missed.
    expect(advice(2, 'declined')?.change).toBe(
      'Change the prompt or tools of plan, so that its agent has what it said it was missing',
    );
  });

  it('needs no change when the next session goes on with the last, or no longer does', () => {
    const conversation = { directory: '/h', patterns: ['{session}'] };
    const advice = (last: Partial<AttemptRecord>, before: AttemptRecord[] = []) =>
      failedStepAdvice(
        {
          workflow,
          steps: {
            plan: {
              status: 'failed',
              attemptHistory: [
                ...before,
                attempt({ request: {} as never, sessionId: 'session', ...last }),
              ],
            } as unknown as StepRecord,
          },
          rootCause: { stepId: 'plan', error: 'x', errorKind: null, effect: null },
        },
        { kind: 'effect' },
      );
    for (const errorKind of ['turn-limit', 'budget-limit'] as const) {
      expect(advice({ errorKind })?.change).toContain('Raise max');
      expect(advice({ errorKind, conversation })).toBeUndefined();
      expect(advice({ errorKind, conversation }, [attempt(), attempt()])?.nextLimit).toBe(4);
      // The conversation is there, but the checkout that it is about has gone.
      const worktree = { path: '/gone' } as never;
      expect(advice({ errorKind, conversation, worktree })?.change).toContain('Raise max');
    }
    expect(advice({ errorKind: 'schema', conversation })?.change).toContain('prompt or schema');
    // The next session starts from the prompt, and does not have the conversation that was refused.
    const refused = { errorKind: 'invalid-request', conversation } as const;
    expect(advice(refused)?.change).toContain('Change the model');
    expect(advice({ ...refused, continues: { attempt: 1, message: 'm' } })).toBeUndefined();
  });

  it('warns before a resume of a run in which an unfinished step has no session left', () => {
    const request = {} as NonNullable<AttemptRecord['request']>;
    const step = (status: StepRecord['status'], ...changes: Partial<AttemptRecord>[]) =>
      ({
        status,
        attemptHistory: changes.map((change) => attempt({ request, ...change })),
      }) as unknown as StepRecord;
    const died = { status: 'interrupted', errorKind: undefined } as never;
    const running = { status: 'running', errorKind: undefined } as never;
    const waiting = { status: 'running', endedBy: 'no-session' } as const;
    const advice = (steps: Readonly<Record<string, StepRecord>>) =>
      resumeAdvice({ workflow, steps });
    // The third session was open when the runner died.
    expect(advice({ plan: step('running', died, died, running) })).toMatchObject({
      stepId: 'plan',
      errorKind: null,
      nextLimit: 4,
    });
    expect(advice({ plan: step('running', died, died, waiting) })).toBeUndefined();
    // A failure that the workflow caught is repeated by the resume.
    expect(advice({ plan: step('failed', {}, {}, {}) })?.stepId).toBe('plan');
    // The other two steps are not run again, or have sessions left.
    const steps = {
      done: step('completed', {}, {}, { status: 'completed' }),
      saved: step('settled-failed', {}, {}, {}),
      open: step('failed', {}, {}),
    };
    expect(advice(steps)).toBeUndefined();
    const retry = policy({ retry: { maxAttempts: 4, delayMs: 1 } });
    const four = Array.from({ length: 4 }, () => ({ policy: retry }));
    expect(
      advice({ ...steps, plan: step('failed', {}, {}, {}), more: step('failed', ...four) }),
    ).toMatchObject({ stepId: 'more', nextLimit: 5 });
  });
});

it('says what the sessions cost, as far as it is known', () => {
  const text = (costs: (number | null)[]) => {
    const refused = refusal(costs.map((value) => attempt({ usage: usage(value) })));
    return refused && describeStepSessions('plan', refused);
  };
  expect(text([7.5, 7.5, 7.5])).toBe(
    'Step plan has had 3 sessions ($22.50): process, process, process. Not starting another.',
  );
  expect(text([null, null, null])).toContain('3 sessions (cost unknown)');
  expect(text([7.5, null, null])).toContain('3 sessions ($7.50 and 2 of unknown cost)');
});
