// Decision fixtures (#652, ADR 0066 section 5): the internal RunOptions.decisionFixture hook answers
// ctx.decide in place of the provider transport, from FixtureHarness `decisions` entries or by
// synthesis, with the same validation, usage, retry and settled behavior as a live response.
import { describe, expect, vi } from 'vitest';
import {
  ConfigurationError,
  defineWorkflow,
  FixtureHarness,
  parseHarnessFixtures,
  readRun,
  summarizeUsage,
  z,
  type HarnessFixtures,
  type JsonValue,
  type RunOptions,
  type WorkflowContext,
} from '../src/index.js';
import {
  choice,
  defineDecisionProvider,
  DecisionError,
  noul,
  score,
  type DecisionCapabilities,
  type DecisionProviderDeclaration,
  type DecisionTransportFactory,
} from '../src/integrations/decision.js';
import { fixturesFromRun } from '../src/workflow/loader/fixtures.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import { GrantRequiredError } from '../src/workflow/runtime/configuration-error.js';
import { fixtureDecisionBody } from '../src/workflow/runtime/decision-protocol.js';
import { errorKind } from '../src/workflow/runtime/step-error.js';
import { it } from './setup/state-dir.js';

const allCapabilities: DecisionCapabilities = {
  kinds: ['noul', 'choice', 'score'],
  maxOptions: 255,
  levels: [2, 10],
  idempotencyKey: false,
};
const refund = noul({ instructions: 'Refund?' });
const team = choice({ instructions: 'Which team?', options: { a: null, b: 'B', c: null } });
const urgency = score({ instructions: 'How urgent?', levels: ['low', 'mid', 'high'] });
const questions = { refund, team, urgency };
const answers = {
  refund: { noul: 0.25 },
  team: { choice: 'b', probabilities: { a: 0.1, b: 0.7, c: 0.2 }, confidence: 0.8 },
  urgency: {
    score: 1.5,
    probabilities: [0.1, 0.3, 0.6],
    legend: ['low', 'mid', 'high'],
    confidence: 0.9,
  },
};

/** A provider whose transport factory throws: a fixture-answered decision must never build it. */
function guarded(name = 'acme', transport?: DecisionTransportFactory) {
  const factory = vi.fn<DecisionTransportFactory>(
    transport ??
      (() => {
        throw new Error('the transport factory must not be called');
      }),
  );
  return {
    factory,
    provider: defineDecisionProvider({
      name,
      revision: 1,
      capabilities: allCapabilities,
      defaultModel: 'acme-1',
      transport: factory,
    }),
  };
}
function workflow(
  decisions: readonly DecisionProviderDeclaration[],
  run: (ctx: WorkflowContext) => Promise<unknown>,
) {
  return defineWorkflow({
    name: 'decision-fixtures',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    decisions,
    run: async (ctx) => (await run(ctx)) ?? null,
  });
}
function fixtureOptions(
  stateDir: string,
  fixtures: Omit<HarnessFixtures, 'version' | 'calls'>,
  overrides: Partial<Omit<RunOptions, 'harness' | 'decisionFixture'>> = {},
): RunOptions {
  const harness = new FixtureHarness({ version: 1, calls: [], ...fixtures });
  return {
    runId: 'decide',
    stateDir,
    input: null,
    ...overrides,
    harness,
    decisionFixture: (request) => harness.decide(request),
  };
}

describe('fixtureDecisionBody', () => {
  it('infers each answer type from its one headline field and keeps live usage key names', () => {
    expect(
      fixtureDecisionBody({
        answers: { ...answers, odd: { noul: 1, choice: 'a' }, none: { confidence: 1 }, raw: 3 },
        model: 'served',
        usage: { inputTokens: 7, outputTokens: null },
      }),
    ).toEqual({
      model: 'served',
      answers: {
        refund: { type: 'noul', noul: 0.25 },
        team: { type: 'choice', ...answers.team },
        urgency: { type: 'score', ...answers.urgency },
        odd: { noul: 1, choice: 'a' },
        none: { confidence: 1 },
        raw: 3,
      },
      usage: { input_tokens: 7 },
    });
    expect(fixtureDecisionBody({ answers: {}, model: null })).toEqual({ answers: {} });
  });
});

describe('decision fixtures', () => {
  it('return fixture answers verbatim and record the served model and usage', async ({
    stateDir,
    runs,
  }) => {
    const { provider, factory } = guarded();
    const result = await runs.run(
      workflow([provider], (ctx) => ctx.within('w').decide('ask', { state: 1, questions })),
      fixtureOptions(stateDir, {
        decisions: {
          'w/ask': { answers, model: 'served-1', usage: { inputTokens: 7, outputTokens: 3 } },
        },
      }),
    );
    expect(factory).not.toHaveBeenCalled();
    expect(result.output).toEqual(answers);
    const step = result.steps['w/ask'];
    expect(step?.output).toEqual({ model: 'served-1', answers });
    expect(step?.attemptHistory?.at(-1)?.usage).toEqual({
      inputTokens: 7,
      outputTokens: 3,
      costUsd: null,
      model: { requested: 'acme-1', effective: ['served-1'] },
      provider: 'acme',
      reported: { input_tokens: 7, output_tokens: 3 },
      completeness: 'reported',
    });
    const usage = summarizeUsage(result);
    expect(usage.byProvider['acme']?.byModel['served-1']).toMatchObject({
      attempts: 1,
      inputTokens: 7,
      outputTokens: 3,
    });
  });

  it('record no served model or reported usage for an entry without them', async ({
    stateDir,
    runs,
  }) => {
    const { provider } = guarded();
    const result = await runs.run(
      workflow([provider], (ctx) => ctx.decide('ask', { state: 1, questions: { refund } })),
      fixtureOptions(stateDir, { decisions: { ask: { answers: { refund: { noul: 1 } } } } }),
    );
    expect(result.steps['ask']?.output).toEqual({ model: null, answers: { refund: { noul: 1 } } });
    expect(result.steps['ask']?.attemptHistory?.at(-1)?.usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      model: { requested: 'acme-1', effective: null },
      provider: 'acme',
      completeness: 'unavailable',
    });
  });

  it.for([
    [
      'a choice outside the options',
      { ...answers, team: { ...answers.team, choice: 'z' } },
      /answers\.team\.choice/u,
    ],
    [
      'probabilities summing to 0.9',
      { ...answers, team: { ...answers.team, probabilities: { a: 0.1, b: 0.6, c: 0.2 } } },
      /answers\.team\.probabilities: Probabilities must sum to 1/u,
    ],
    [
      'a legend that differs from the levels',
      { ...answers, urgency: { ...answers.urgency, legend: ['low', 'high', 'mid'] } },
      /answers\.urgency\.legend/u,
    ],
    [
      'a noul-shaped answer for a choice question',
      { ...answers, team: { noul: 0.5 } },
      /answers\.team\.type: Answer type is required and must be choice/u,
    ],
  ] as const)(
    'fail a stale entry with kind schema: %s',
    async ([, stale, message], { stateDir, runs }) => {
      const { provider, factory } = guarded();
      const definition = (onError?: 'return') =>
        workflow([provider], (ctx) =>
          ctx.decide('ask', { state: 1, questions, ...(onError ? { onError } : {}) }),
        );
      const fixtures = {
        decisions: {
          ask: { answers: JSON.parse(JSON.stringify(stale)) as Record<string, JsonValue> },
        },
      };
      const thrown: unknown = await runs
        .run(definition(), fixtureOptions(stateDir, fixtures, { runId: 'thrown' }))
        .catch((caught: unknown) => caught);
      const cause = (thrown as Error).cause;
      expect(cause).toBeInstanceOf(DecisionError);
      expect(cause).toMatchObject({ kind: 'schema', provider: 'acme' });
      expect((cause as Error).message).toMatch(message);
      const settled = await runs.run(definition('return'), fixtureOptions(stateDir, fixtures));
      expect(settled.output).toMatchObject({ ok: false, error: { kind: 'schema', attempts: 1 } });
      const attempt = settled.steps['ask']?.attemptHistory?.at(-1);
      expect(attempt?.validationIssues?.length).toBeGreaterThan(0);
      expect(JSON.parse(attempt?.response ?? 'null')).toEqual(
        fixtureDecisionBody(fixtures.decisions.ask),
      );
      expect(factory).not.toHaveBeenCalled();
    },
  );

  it('drive retry.on and onError from an error entry, counting each attempt', async ({
    stateDir,
    runs,
  }) => {
    const { provider, factory } = guarded();
    const definition = (on: 'rate-limit' | 'overloaded') =>
      workflow([provider], (ctx) =>
        ctx.decide('ask', {
          state: null,
          questions: { refund },
          onError: 'return',
          retry: { maxAttempts: 3, delayMs: 0, on: [on] },
        }),
      );
    const fixtures = { decisions: { ask: { error: 'busy', kind: 'rate-limit' as const } } };
    const retried = await runs.run(
      definition('rate-limit'),
      fixtureOptions(stateDir, fixtures, { runId: 'retried' }),
    );
    expect(retried.output).toMatchObject({
      ok: false,
      error: { kind: 'rate-limit', attempts: 3, message: 'Decision provider acme: busy' },
    });
    const usage = summarizeUsage(retried);
    expect(usage.byProvider['acme']).toMatchObject({ attempts: 3, inputTokens: null });
    expect(usage.byProvider['acme']?.byModel['(unknown)']).toMatchObject({
      attempts: 3,
      outcomes: { failed: 3 },
    });
    const once = await runs.run(
      definition('overloaded'),
      fixtureOptions(stateDir, fixtures, { runId: 'once' }),
    );
    expect(once.output).toMatchObject({ ok: false, error: { kind: 'rate-limit', attempts: 1 } });
    const caught = await runs.run(
      workflow([provider], async (ctx) => {
        try {
          await ctx.decide('ask', { state: null, questions: { refund } });
          return 'answered';
        } catch (error) {
          return errorKind(error);
        }
      }),
      fixtureOptions(stateDir, fixtures, { runId: 'caught' }),
    );
    expect(caught.output).toBe('rate-limit');
    const kindless = await runs.run(
      workflow([provider], (ctx) =>
        ctx.decide('ask', { state: null, questions: { refund }, onError: 'return' }),
      ),
      fixtureOptions(stateDir, { decisions: { ask: { error: 'nope' } } }, { runId: 'kindless' }),
    );
    expect(kindless.output).toMatchObject({ ok: false, error: { kind: 'unknown' } });
    expect(factory).not.toHaveBeenCalled();
  });

  it('fail an unmatched decision as fatal configuration, unless unmatched is synthesize', async ({
    stateDir,
    runs,
  }) => {
    const { provider, factory } = guarded();
    const definition = workflow([provider], (ctx) =>
      ctx.decide('ask', {
        state: null,
        questions,
        onError: 'return',
        retry: { maxAttempts: 3, delayMs: 0 },
      }),
    );
    const refused: unknown = await runs
      .run(definition, fixtureOptions(stateDir, { decisions: { other: { answers } } }))
      .catch((caught: unknown) => caught);
    const cause = (refused as Error).cause ?? refused;
    expect(cause).toBeInstanceOf(ConfigurationError);
    expect((cause as Error).message).toBe(
      'No decision fixture matches step ask (provider acme, attempt 1).',
    );
    const step = (await readRun({ stateDir, runId: 'decide' })).steps['ask'];
    expect(step?.status).not.toBe('settled-failed');
    expect(step?.settledError).toBeUndefined();
    expect(step?.attemptHistory).toHaveLength(1);
    const synthesized = await runs.run(
      definition,
      fixtureOptions(stateDir, { unmatched: 'synthesize' }, { runId: 'synthesized' }),
    );
    expect(synthesized.output).toEqual({
      ok: true,
      value: {
        refund: { noul: 0 },
        team: { choice: 'a', probabilities: { a: 1, b: 0, c: 0 }, confidence: 1 },
        urgency: {
          score: 0,
          probabilities: [1, 0, 0],
          legend: ['low', 'mid', 'high'],
          confidence: 1,
        },
      },
    });
    expect(synthesized.steps['ask']?.output).toMatchObject({ model: null });
    expect(factory).not.toHaveBeenCalled();
  });

  it('export no entry for a caught configuration failure, so its replay is fatal too', async ({
    stateDir,
    runs,
  }) => {
    const broken = guarded('broken', () => {
      throw new Error('missing token');
    });
    const live = guarded(
      'live',
      () => () =>
        Promise.resolve({
          body: fixtureDecisionBody({ answers: { refund: { noul: 0.25 } }, model: 'served-1' }),
        }),
    );
    // The fallback branch runs only if the failure settles, as an ordinary error entry would.
    const definition = (answer: boolean) =>
      workflow([broken.provider, live.provider], async (ctx) => {
        const answered = answer
          ? await ctx.decide('answered', { provider: 'live', state: 1, questions: { refund } })
          : null;
        try {
          const result = await ctx.decide('broken', {
            provider: 'broken',
            state: 2,
            questions: { refund },
            onError: 'return',
          });
          return { answered, broken: result.ok ? 'answered' : 'fallback' };
        } catch (error) {
          return { answered, broken: error instanceof ConfigurationError ? 'caught' : 'other' };
        }
      });
    for (const answer of [true, false]) {
      const runId = answer ? 'mixed' : 'only';
      const original = await runs.run(definition(answer), { runId, stateDir, input: null });
      expect(original.status).toBe('completed');
      expect(original.output).toEqual({
        answered: answer ? { refund: { noul: 0.25 } } : null,
        broken: 'caught',
      });
      expect(original.steps['broken']?.status).toBe('failed');
      expect(original.steps['broken']?.errorStack).toMatch(/^ConfigurationError: /u);
      const exported = fixturesFromRun(original);
      if (answer) {
        expect(Object.keys(exported.decisions ?? {})).toEqual(['answered']);
      } else {
        expect(exported).not.toHaveProperty('decisions');
      }
      expect(exported.unmatched).toBe('error');
      const replay = await runs.run(
        definition(answer),
        fixtureOptions(stateDir, exported, { runId: `${runId}-replay` }),
      );
      expect(replay.output).toEqual(original.output);
      expect(fixturesFromRun(replay)).toEqual(exported);
    }
    expect(broken.factory).toHaveBeenCalledTimes(2);
    expect(live.factory).toHaveBeenCalledTimes(1);
  });

  it('export by the recorded failure origin, not by class names in the stack or message (#831)', async ({
    stateDir,
    runs,
  }) => {
    /** Another library's error that only shares the name, so its stack starts with the same text. */
    class SdkError extends Error {
      public constructor(message: string) {
        super(message);
        this.name = 'ConfigurationError';
        Error.captureStackTrace(this, SdkError);
      }
    }
    /** A quiet-choir configuration error under a name of its own. */
    class TenantError extends ConfigurationError {
      public constructor(message: string) {
        super(message);
        this.name = 'TenantError';
        Error.captureStackTrace(this, TenantError);
      }
    }
    const failures: Record<string, () => Error> = {
      configuration: () => new ConfigurationError('missing token'),
      grant: () => new GrantRequiredError('Decider', 'read'),
      tenant: () => new TenantError('no tenant'),
      sdk: () => new SdkError('socket closed'),
      ordinary: () => new Error('ConfigurationError: socket hang up'),
    };
    const fatal = ['configuration', 'grant', 'tenant'];
    const names = Object.keys(failures);
    const providers = names.map(
      (name) =>
        guarded(name, () => () => Promise.reject(failures[name]?.() ?? expect.fail())).provider,
    );
    const definition = workflow(providers, async (ctx) => {
      const branches: Record<string, string> = {};
      for (const provider of names)
        branches[provider] = await ctx
          .decide(provider, { provider, state: null, questions: { refund } })
          .then(
            () => 'answered',
            (error: unknown) => (error instanceof ConfigurationError ? 'fatal' : 'caught'),
          );
      return branches;
    });
    const original = await runs.run(definition, { runId: 'origins', stateDir, input: null });
    expect(original.output).toEqual(
      Object.fromEntries(names.map((name) => [name, fatal.includes(name) ? 'fatal' : 'caught'])),
    );
    for (const name of names) {
      const step = original.steps[name];
      expect(step?.status).toBe('failed');
      expect(step?.attemptHistory).toHaveLength(1);
      expect(step?.attemptHistory?.[0]).toMatchObject({
        errorKind: fatal.includes(name) ? 'configuration' : 'unknown',
        failureOrigin: fatal.includes(name) ? 'configuration' : 'other',
      });
    }
    // The class name heading the stack would misread both of these.
    expect(original.steps['sdk']?.errorStack).toMatch(/^ConfigurationError: /u);
    expect(original.steps['tenant']?.errorStack).toMatch(/^TenantError: /u);
    const exported = fixturesFromRun(original);
    expect(exported.decisions).toEqual({
      sdk: { error: 'socket closed' },
      ordinary: { error: 'ConfigurationError: socket hang up' },
    });
    const replay = await runs.run(
      definition,
      fixtureOptions(stateDir, exported, { runId: 'origins-replay' }),
    );
    expect(replay.output).toEqual(original.output);
    expect(fixturesFromRun(replay)).toEqual(exported);
    // Rewording changes at most the exported text, never which failures have an entry.
    const reworded = structuredClone(original);
    for (const [name, step] of Object.entries(reworded.steps)) {
      step.error = 'reworded';
      step.errorStack = fatal.includes(name) ? 'Error: reworded' : 'GrantRequiredError: reworded';
      for (const attempt of step.attemptHistory ?? [])
        Object.assign(attempt, { error: step.error, errorStack: step.errorStack });
    }
    expect(fixturesFromRun(reworded).decisions).toEqual({
      sdk: { error: 'reworded' },
      ordinary: { error: 'reworded' },
    });
    // Attempts saved before the origin still go by the class name heading the stack, the step's or
    // else its last attempt's, and so misread the same two failures as before.
    expect(original.steps['grant']?.errorStack).toMatch(/^GrantRequiredError: /u);
    const old = structuredClone(original);
    const steps = Object.values(old.steps);
    for (const step of steps)
      for (const attempt of step.attemptHistory ?? []) {
        delete attempt.failureOrigin;
        // Those builds recorded a configuration failure as unknown (#514).
        attempt.errorKind = 'unknown';
      }
    const byStack = {
      tenant: { error: 'no tenant' },
      ordinary: { error: 'ConfigurationError: socket hang up' },
    };
    expect(fixturesFromRun(old).decisions).toEqual(byStack);
    for (const step of steps) delete step.errorStack;
    expect(fixturesFromRun(old).decisions).toEqual(byStack);
  });

  it('export a decision by its latest attempt across retries and resumes (#831)', async ({
    stateDir,
    runs,
  }) => {
    const failures = [
      new ConfigurationError('missing token'),
      new Error('socket hang up'),
      new Error('socket hang up'),
      new ConfigurationError('revoked token'),
    ];
    const { provider } = guarded(
      'flaky',
      () => () => Promise.reject(failures.shift() ?? expect.fail()),
    );
    const definition = (caught: boolean) =>
      workflow([provider], async (ctx) => {
        const call = ctx.decide('ask', {
          state: null,
          questions: { refund },
          retry: { maxAttempts: 2, delayMs: 0 },
        });
        return caught ? call.catch(() => 'caught') : call;
      });
    const origins = async (runId: string) =>
      (await readRun({ stateDir, runId })).steps['ask']?.attemptHistory?.map(
        (attempt) => attempt.failureOrigin,
      );
    const run = { runId: 'flaky', stateDir, input: null, fingerprint: 'flaky' };
    // Fatal, so the run ends on its first attempt; the resume then fails twice as an ordinary error.
    await expect(runs.run(definition(false), run)).rejects.toThrow('missing token');
    const resumed = await runs.run(definition(true), { ...run, resume: true });
    expect(await origins('flaky')).toEqual(['configuration', 'other', 'other']);
    expect(fixturesFromRun(resumed).decisions).toEqual({ ask: { error: 'socket hang up' } });
    // The other order: an ordinary failure is retried, and the retry is refused as configuration.
    failures.unshift(new Error('socket hang up'));
    const refused = await runs.run(definition(true), { ...run, runId: 'refused' });
    expect(await origins('refused')).toEqual(['other', 'configuration']);
    expect(fixturesFromRun(refused)).not.toHaveProperty('decisions');
  });

  it('export a caught cancellation as kind cancelled, so its replay is fatal and unretried', async ({
    stateDir,
    runs,
  }) => {
    const aborting = guarded('aborting', () => () => {
      throw new DecisionError({ provider: 'aborting', kind: 'cancelled', message: 'aborted' });
    });
    const definition = workflow([aborting.provider], async (ctx) => {
      try {
        await ctx.decide('ask', {
          state: null,
          questions: { refund },
          onError: 'return',
          retry: { maxAttempts: 3, delayMs: 0 },
        });
        return 'answered';
      } catch (error) {
        return errorKind(error);
      }
    });
    const original = await runs.run(definition, { runId: 'cancel', stateDir, input: null });
    expect(original.output).toBe('cancelled');
    expect(original.steps['ask']?.attemptHistory).toHaveLength(1);
    const exported = fixturesFromRun(original);
    expect(exported.decisions).toEqual({
      ask: { error: 'aborted', kind: 'cancelled' },
    });
    const replay = await runs.run(
      definition,
      fixtureOptions(stateDir, exported, { runId: 'cancel-replay' }),
    );
    expect(replay.output).toBe('cancelled');
    expect(replay.steps['ask']?.attemptHistory).toHaveLength(1);
    expect(fixturesFromRun(replay)).toEqual(exported);
    expect(aborting.factory).toHaveBeenCalledTimes(1);
  });

  it('keep the identity of the same call answered live', async ({ stateDir, runs }) => {
    const fixtureProvider = guarded().provider;
    const live = guarded(
      'acme',
      () => () => Promise.resolve({ body: fixtureDecisionBody({ answers, model: 'served-1' }) }),
    );
    const run = (provider: DecisionProviderDeclaration) =>
      workflow([provider], (ctx) => ctx.decide('ask', { state: { n: 1 }, questions }));
    const fixture = await runs.run(
      run(fixtureProvider),
      fixtureOptions(stateDir, { decisions: { ask: { answers, model: 'served-1' } } }),
    );
    const real = await runs.run(run(live.provider), {
      runId: 'live',
      stateDir,
      input: null,
    });
    expect(live.factory).toHaveBeenCalledTimes(1);
    expect(fixture.steps['ask']?.identity).toEqual(real.steps['ask']?.identity);
    expect(fixture.steps['ask']?.fingerprint).toBe(real.steps['ask']?.fingerprint);
    expect(fixture.steps['ask']?.output).toEqual(real.steps['ask']?.output);
  });
});

describe('parseHarnessFixtures decisions', () => {
  const parse = (decisions: unknown) => parseHarnessFixtures({ version: 1, calls: [], decisions });
  it('accepts answer and error entries keyed by exact step IDs', () => {
    expect(
      parse({
        'w/ask': { answers, model: null, usage: { inputTokens: 1, outputTokens: null } },
        'map:item/x': { answers: {}, model: 'm' },
        fail: { error: 'busy', kind: 'rate-limit' },
        plain: { error: 'boom' },
      }).decisions,
    ).toEqual({
      'w/ask': { answers, model: null, usage: { inputTokens: 1, outputTokens: null } },
      'map:item/x': { answers: {}, model: 'm' },
      fail: { error: 'busy', kind: 'rate-limit' },
      plain: { error: 'boom' },
    });
  });

  it.for([
    ['a glob key', { 'w/*': { answers: {} } }],
    ['a __proto__ key', JSON.parse('{"__proto__":{"answers":{}}}') as unknown],
    ['a leading underscore', { _ask: { answers: {} } }],
    ['model on an error entry', { ask: { error: 'x', model: 'm' } }],
    ['usage on an error entry', { ask: { error: 'x', usage: {} } }],
    ['kind without error', { ask: { answers: {}, kind: 'schema' } }],
    ['an empty error', { ask: { error: '' } }],
    ['an unknown kind', { ask: { error: 'x', kind: 'nope' } }],
    ['the reserved kind configuration', { ask: { error: 'x', kind: 'configuration' } }],
    ['an unknown field', { ask: { answers: {}, extra: true } }],
    ['an unknown usage field', { ask: { answers: {}, usage: { costUsd: 1 } } }],
    ['negative tokens', { ask: { answers: {}, usage: { inputTokens: -1 } } }],
    ['both answers and error', { ask: { answers: {}, error: 'x' } }],
    ['a __proto__ answer', { ask: { answers: JSON.parse('{"__proto__":{"noul":1}}') as unknown } }],
    ['an array', []],
  ] as const)('rejects %s', ([, decisions]) => {
    expect(() => parse(decisions)).toThrow();
  });
});

describe('RehearsalHarness decisions', () => {
  it('synthesize unmatched decisions regardless of the file and report every attempt', async ({
    stateDir,
    runs,
  }) => {
    const { provider, factory } = guarded();
    const harness = new RehearsalHarness(
      {
        kind: 'fixture',
        config: {},
        fixtures: parseHarnessFixtures({
          version: 1,
          calls: [],
          unmatched: 'error',
          decisions: {
            ask: { answers, model: 'served-1' },
            fail: { error: 'busy', kind: 'rate-limit' },
            never: { answers: {} },
            stubbed: { answers: {} },
          },
        }),
      },
      ['stubbed'],
    );
    const result = await runs.run(
      workflow([provider], async (ctx) => {
        const asked = await ctx.decide('ask', { state: null, questions, model: 'asked-model' });
        const failed = await ctx.decide('fail', {
          state: null,
          questions: { refund },
          onError: 'return',
          retry: { maxAttempts: 2, delayMs: 0, on: ['rate-limit'] },
        });
        const synthesized = await ctx.decide('synth', { state: null, questions: { team } });
        await ctx.decide('stubbed', { state: null, questions: { refund } });
        return { asked, failed: failed.ok, synthesized };
      }),
      {
        runId: 'rehearse',
        stateDir,
        input: null,
        harness,
        rehearsal: harness.hooks,
        decisionFixture: (request) => harness.decide(request),
      },
    );
    expect(factory).not.toHaveBeenCalled();
    expect(result.output).toEqual({
      asked: answers,
      failed: false,
      synthesized: { team: { choice: 'a', probabilities: { a: 1, b: 0, c: 0 }, confidence: 1 } },
    });
    const report = harness.report(await readRun({ stateDir, runId: 'rehearse' }));
    expect(report.decisions).toEqual([
      {
        stepId: 'ask',
        attempt: 1,
        provider: 'acme',
        model: 'asked-model',
        outputSource: 'fixture',
        error: null,
      },
      ...[1, 2].map((attempt) => ({
        stepId: 'fail',
        attempt,
        provider: 'acme',
        model: 'acme-1',
        outputSource: 'fixture',
        error: 'busy',
      })),
      {
        stepId: 'synth',
        attempt: 1,
        provider: 'acme',
        model: 'acme-1',
        outputSource: 'synthesized',
        error: null,
      },
    ]);
    expect(report.stubbedSteps).toEqual(['stubbed']);
    expect(report.staleDecisionFixtures).toEqual(['never', 'stubbed']);
    expect(report.warnings).toContainEqual(
      expect.stringContaining('Decision fixture entries never, stubbed answered no decision'),
    );
    expect(report.warnings).toContainEqual(
      expect.stringContaining('Decisions without a fixture entry are synthesized'),
    );
  });

  it('add no decision warnings or entries when no decision runs', async ({ stateDir, runs }) => {
    const harness = new RehearsalHarness({ kind: 'cli', config: {} });
    await runs.run(
      workflow([], () => Promise.resolve('done')),
      {
        runId: 'quiet',
        stateDir,
        input: null,
        harness,
        rehearsal: harness.hooks,
        decisionFixture: (request) => harness.decide(request),
      },
    );
    const report = harness.report(await readRun({ stateDir, runId: 'quiet' }));
    expect(report.decisions).toEqual([]);
    expect(report.staleDecisionFixtures).toEqual([]);
    expect(report.warnings.join('\n')).not.toMatch(/Decision/u);
  });
});
