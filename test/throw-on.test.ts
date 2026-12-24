// `throwOn` beside `onError: 'return'` (#799): a failure of a listed kind is thrown and not saved, so
// the run fails and a resume tries again. One rule for calls, steps, decisions, maps and children.
import { describe, expect, expectTypeOf, vi } from 'vitest';

import {
  defineHarness,
  defineWorkflow,
  FanOutError,
  HarnessError,
  readRun,
  WorkflowRunError,
  z,
  type ErrorKind,
  type ErrorKindFilter,
  type MapOptions,
  type Settled,
  type WorkflowContext,
} from '../src/index.js';
import { defineDecisionProvider, DecisionError, noul } from '../src/integrations/decision.js';
import { it } from './setup/state-dir.js';

const notNow = ['rate-limit', 'overloaded'] as const;
const reply = {
  text: 'ok',
  sessionId: null,
  usage: { inputTokens: null, outputTokens: null, costUsd: null },
};
const failure = (kind: ErrorKind) =>
  new HarnessError({
    harness: 'claude',
    kind,
    exit: { code: 1, signal: null },
    failure: null,
    reason: kind,
    stderr: '',
    stdout: '',
  });
const run = (stateDir: string) => ({ stateDir, runId: 'throw-on', input: null });
const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({
    name: 'throw-on',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: body,
  });

/** An adapter that fails the prompts in `broken` with their kind, and lists every prompt it got. */
function provider(broken: Record<string, ErrorKind>) {
  const calls: string[] = [];
  const requests: { readonly options: object }[] = [];
  const harness = {
    invoke(request: { readonly options: { readonly prompt: string } }) {
      const { prompt } = request.options;
      calls.push(prompt);
      requests.push(request);
      const kind = broken[prompt];
      return kind === undefined
        ? Promise.resolve({ ...reply, text: `did ${prompt}` })
        : Promise.reject(failure(kind));
    },
  };
  return { harness, calls, requests };
}

/** The error a run ended with; its cause is what the workflow body threw. */
async function ended(work: Promise<unknown>): Promise<WorkflowRunError> {
  const error: unknown = await work.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  if (!(error instanceof WorkflowRunError)) throw new Error('Expected a failed run.');
  return error;
}

describe('a call', () => {
  it('fails the run on a used-up window, and a resume makes the call again', async ({
    stateDir,
    runs,
  }) => {
    const broken: Record<string, ErrorKind> = { plan: 'rate-limit', scout: 'schema' };
    const { harness, calls, requests } = provider(broken);
    const definition = workflow(async (ctx) => {
      // Any other kind still settles, in the same workflow and before the thrown one.
      const scout = await ctx.codex.value('scout', {
        prompt: 'scout',
        onError: 'return',
        throwOn: notNow,
      });
      expectTypeOf(scout).toEqualTypeOf<Settled<string>>();
      const plan = await ctx.claude.value('plan', {
        prompt: 'plan',
        onError: 'return',
        throwOn: notNow,
        retry: { maxAttempts: 2, delayMs: 0, on: ['transient'] },
      });
      return [scout.ok ? 'scouted' : scout.error.kind, plan.ok ? plan.value : 'blocked'];
    });
    const error = await ended(runs.run(definition, { ...run(stateDir), harness }));
    expect(error.run).toMatchObject({
      status: 'failed',
      rootCause: { stepId: 'plan', errorKind: 'rate-limit', effect: 'claude' },
      steps: {
        scout: { status: 'settled-failed', settledError: { kind: 'schema' } },
        // The retries come first.
        plan: { status: 'failed', attempts: 2 },
      },
    });
    expect(error.run.steps['plan']).not.toHaveProperty('settledError');
    expect(calls).toEqual(['scout', 'plan', 'plan']);
    // It is the runtime's option; no adapter sees it.
    for (const request of requests) expect(request.options).not.toHaveProperty('throwOn');

    delete broken['plan'];
    const resumed = await runs.run(definition, { ...run(stateDir), harness, resume: true });
    expect(resumed.output).toEqual(['schema', 'did plan']);
    expect(calls).toEqual(['scout', 'plan', 'plan', 'plan']);
  });

  it('is policy: a changed throwOn keeps saved steps, and a saved failure still replays', async ({
    stateDir,
    runs,
  }) => {
    const third = defineHarness({
      name: 'third',
      revision: 1,
      options: z.object({ prompt: z.string() }),
      capabilities: { structuredOutput: 'none' },
    });
    const { harness, calls } = provider({ claude: 'rate-limit', third: 'rate-limit' });
    const registered = {
      ...third,
      createAdapter: () => harness,
      access: () => 'none' as const,
    };
    let throwOn: readonly ErrorKindFilter[] | undefined = undefined;
    let tail = true;
    const step = vi.fn(() => {
      throw failure('overloaded');
    });
    const definition = defineWorkflow({
      name: 'throw-on',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      harnesses: [registered],
      async run(ctx) {
        const settled = [
          await ctx.claude.text('claude', { prompt: 'claude', onError: 'return', throwOn }),
          await ctx.codex.text('codex', { prompt: 'codex', onError: 'return', throwOn }),
          await ctx.agent('third').text('third', { prompt: 'third', onError: 'return', throwOn }),
          await ctx.step('step', {
            input: null,
            schema: z.null(),
            onError: 'return',
            throwOn,
            run: step,
          }),
        ];
        if (tail) throw new Error('tail');
        return settled.map((result) => (result.ok ? 'ok' : result.error.kind));
      },
    });
    await expect(runs.run(definition, { ...run(stateDir), harness })).rejects.toThrow('tail');
    const before = (await readRun(run(stateDir))).steps;
    tail = false;
    throwOn = ['transient'];
    const resumed = await runs.run(definition, { ...run(stateDir), harness, resume: true });
    expect(resumed.output).toEqual(['rate-limit', 'ok', 'rate-limit', 'overloaded']);
    expect(resumed.steps).toEqual(before);
    expect(calls).toEqual(['claude', 'codex', 'third']);
    expect(step).toHaveBeenCalledTimes(1);
  });

  it('applies to ctx.decide', async ({ stateDir, runs }) => {
    let limited = true;
    const definition = defineWorkflow({
      name: 'throw-on',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      decisions: [
        defineDecisionProvider({
          name: 'acme',
          revision: 1,
          capabilities: { kinds: ['noul'], maxOptions: 2, levels: [2, 3], idempotencyKey: false },
          transport: () => () => {
            if (limited)
              throw new DecisionError({
                provider: 'acme',
                kind: 'rate-limit',
                message: 'HTTP 429',
              });
            return Promise.resolve({
              body: {
                model: 'm',
                answers: { refund: { type: 'noul', noul: 0.4 } },
                usage: { input_tokens: 1, output_tokens: 1 },
              },
            });
          },
        }),
      ],
      async run(ctx) {
        const answer = await ctx.decide('refund', {
          state: null,
          questions: { refund: noul({ instructions: 'Refund?' }) },
          onError: 'return',
          throwOn: notNow,
        });
        return answer.ok ? answer.value.refund.noul : 'fallback';
      },
    });
    const error = await ended(runs.run(definition, run(stateDir)));
    expect(error.run.rootCause).toMatchObject({ stepId: 'refund', errorKind: 'rate-limit' });
    limited = false;
    const resumed = await runs.run(definition, { ...run(stateDir), resume: true });
    expect(resumed.output).toBe(0.4);
  });
});

describe('a settled map', () => {
  const settled = (results: readonly Settled<unknown>[]) =>
    results.map((result) => (result.ok ? result.value : result.error.kind));

  it('stops at a throwOn failure, keeps every other outcome, and a resume runs the rest', async ({
    stateDir,
    runs,
  }) => {
    const broken: Record<string, ErrorKind> = { b: 'schema', c: 'overloaded' };
    const { harness, calls } = provider(broken);
    const definition = workflow(async (ctx) =>
      settled(
        await ctx.map(
          'read',
          ['a', 'b', 'c', 'd', 'e'],
          { concurrency: 1, onError: 'return', throwOn: notNow },
          (item) => ctx.claude.value('ask', { prompt: item }),
        ),
      ),
    );
    const error = await ended(runs.run(definition, { ...run(stateDir), harness }));
    expect(error.run.rootCause).toMatchObject({ stepId: 'read/2/ask', errorKind: 'overloaded' });
    // The map ends as a default one does: no new items, and the unstarted ones are named.
    expect(error.cause).toBeInstanceOf(FanOutError);
    expect(error.cause).toMatchObject({
      policy: 'drain',
      failures: [{ index: 2, stepId: 'read/2/ask' }],
      unscheduled: [3, 4],
    });
    const journal = error.run.maps?.['read'];
    expect(journal?.status).toBe('running');
    expect(journal?.items.map((item) => item.status)).toEqual([
      'completed',
      'completed',
      'running',
      'running',
      'running',
    ]);

    delete broken['c'];
    // The schema failure is the item's saved outcome, so healing it changes nothing.
    delete broken['b'];
    const resumed = await runs.run(definition, { ...run(stateDir), harness, resume: true });
    expect(resumed.output).toEqual(['did a', 'schema', 'did c', 'did d', 'did e']);
    expect(calls).toEqual(['a', 'b', 'c', 'c', 'd', 'e']);
  });

  describe('the healed-step warning of a resume (#922)', () => {
    type Settling = Pick<MapOptions<string>, 'throwOn'> & { readonly onError: 'return' };
    const settling: Settling = { onError: 'return', throwOn: notNow };

    /** A map whose second item launches its step `two` after the first item failed in `one`. */
    function overtaken(options: Settling | undefined, beside: boolean) {
      const state = { limited: true };
      let failed: () => void = () => undefined;
      const hasFailed = new Promise<void>((resolve) => {
        failed = resolve;
      });
      const step = (ctx: WorkflowContext, id: string, run: () => string | Promise<string>) =>
        ctx.step(id, { input: null, schema: z.string(), run });
      const definition = workflow(async (ctx) => {
        const mapper = async (item: string) => {
          if (item === 'limited')
            try {
              return await step(ctx, 'one', () => {
                if (state.limited) throw failure('rate-limit');
                return 'read';
              });
            } finally {
              failed();
            }
          await step(ctx, 'one', () => hasFailed.then(() => 'read'));
          return step(ctx, 'two', () => 'read twice');
        };
        const items = ['limited', 'slow'];
        await Promise.all([
          options
            ? ctx.map('read', items, { concurrency: 2, ...options }, mapper)
            : ctx.map('read', items, { concurrency: 2 }, mapper),
          beside ? hasFailed.then(() => step(ctx, 'beside', () => 'done')) : undefined,
        ]);
        return step(ctx, 'last', () => 'done');
      });
      return { state, definition };
    }

    it.for([
      ['a default map', undefined],
      ['a settled map', settling],
    ] as const)(
      'names a later step of another branch, but not one of a sibling item of %s',
      async ([, options], { stateDir, runs }) => {
        const { state, definition } = overtaken(options, true);
        const error = await ended(runs.run(definition, run(stateDir)));
        expect(error.run.steps['read/1/two']?.status).toBe('completed');
        state.limited = false;
        const resumed = await runs.run(definition, { ...run(stateDir), resume: true });
        expect(resumed.output).toBe('done');
        // The author may already use onError: 'return', so the advice must not stop there.
        expect(resumed.warnings).toEqual([
          "Healed step read/0/one now succeeded; later recorded steps (beside) may depend on its earlier failure. If one was a fallback for it, save such a failure with onError: 'return' and leave its kind out of throwOn; otherwise nothing is wrong.",
        ]);
      },
    );

    it('does not stop a strict resume of a settled map, also when an earlier resume failed again', async ({
      stateDir,
      runs,
    }) => {
      const { state, definition } = overtaken(settling, false);
      const strict = { ...run(stateDir), resume: true, strictReplay: true };
      const { steps } = (await ended(runs.run(definition, run(stateDir)))).run;
      // By the stamps alone the sibling's step may depend on the failure.
      expect(steps['read/1/two']?.launchStamp).toBeGreaterThanOrEqual(
        steps['read/0/one']?.failureStamp ?? NaN,
      );
      await ended(runs.run(definition, strict));
      state.limited = false;
      const resumed = await runs.run(definition, strict);
      expect(resumed.output).toBe('done');
      expect(resumed.warnings).toBeUndefined();
    });
  });

  it('lets started siblings finish and saves their outcomes', async ({ stateDir, runs }) => {
    let limited = true;
    const calls: string[] = [];
    const definition = workflow(async (ctx) =>
      settled(
        await ctx.map(
          'read',
          ['limited', 'slow', 'late'],
          { concurrency: 2, onError: 'return', throwOn: ['transient'] },
          (item) =>
            ctx.step('ask', {
              input: item,
              schema: z.string(),
              async run({ signal }) {
                calls.push(item);
                if (item === 'limited' && limited) throw failure('rate-limit');
                await new Promise((resolve) => setTimeout(resolve, 20));
                expect(signal.aborted).toBe(false);
                return `did ${item}`;
              },
            }),
        ),
      ),
    );
    const error = await ended(runs.run(definition, run(stateDir)));
    expect(error.cause).toMatchObject({ failures: [{ index: 0 }], unscheduled: [2] });
    expect(error.run.maps?.['read']?.items[1]).toMatchObject({
      status: 'completed',
      outcome: { ok: true, value: 'did slow' },
    });
    limited = false;
    const resumed = await runs.run(definition, { ...run(stateDir), resume: true });
    expect(resumed.output).toEqual(['did limited', 'did slow', 'did late']);
    expect(calls).toEqual(['limited', 'slow', 'limited', 'late']);
  });

  it.for(['rejects', 'wraps the cancellation', 'hides the cancellation'] as const)(
    'saves nothing for a sibling that cancelSiblings stopped after a throwOn failure (%s)',
    async (how, { stateDir, runs }) => {
      let limited = true;
      const definition = workflow(async (ctx) =>
        settled(
          await ctx.map(
            'read',
            ['limited', 'slow', 'late'],
            { concurrency: 2, onError: 'return', cancelSiblings: true, throwOn: notNow },
            async (item) => {
              try {
                return await ctx.step('ask', {
                  input: item,
                  schema: z.string(),
                  run({ signal }) {
                    if (item === 'limited' && limited) throw failure('rate-limit');
                    if (!limited) return `did ${item}`;
                    return new Promise<string>((_resolve, reject) => {
                      signal.addEventListener('abort', () => {
                        reject(signal.reason as Error);
                      });
                    });
                  },
                });
              } catch (cause) {
                if (how === 'rejects' || item === 'limited') throw cause;
                // eslint-disable-next-line preserve-caught-error -- The map cannot see the cause.
                if (how === 'hides the cancellation') throw new Error('could not read');
                throw new Error('could not read', { cause });
              }
            },
          ),
        ),
      );
      const error = await ended(runs.run(definition, run(stateDir)));
      expect(error.run.rootCause).toMatchObject({ stepId: 'read/0/ask', errorKind: 'rate-limit' });
      expect(error.cause).toMatchObject({ policy: 'abort', unscheduled: [2] });
      expect(error.run.maps?.['read']?.items.map((item) => item.outcome)).toEqual([
        null,
        null,
        null,
      ]);
      limited = false;
      const resumed = await runs.run(definition, { ...run(stateDir), resume: true });
      expect(resumed.output).toEqual(['did limited', 'did slow', 'did late']);
    },
  );

  it('saves a listed kind after another item failure has cancelled the map', async ({
    stateDir,
    runs,
  }) => {
    // The result of the map is decided then: a resume could only cancel the unsaved item.
    let limited: () => void = () => undefined;
    const wasLimited = new Promise<void>((resolve) => {
      limited = resolve;
    });
    const definition = workflow(async (ctx) =>
      settled(
        await ctx.map(
          'read',
          ['broken', 'limited'],
          { concurrency: 2, onError: 'return', cancelSiblings: true, throwOn: notNow },
          async (item) => {
            if (item === 'broken') {
              await wasLimited;
              throw new Error('broken');
            }
            try {
              return await ctx.step('ask', {
                input: item,
                schema: z.string(),
                run: () => Promise.reject(failure('rate-limit')),
              });
            } catch (error) {
              const cancelled = new Promise((resolve) => {
                ctx.signal.addEventListener('abort', resolve);
              });
              limited();
              await cancelled;
              throw error;
            }
          },
        ),
      ),
    );
    const result = await runs.run(definition, run(stateDir));
    expect(result.output).toEqual(['unknown', 'rate-limit']);
  });

  it('reads the kind of the effect behind a nested map or a wrapper, and each map has its own list', async ({
    stateDir,
    runs,
  }) => {
    const broken: Record<string, ErrorKind> = { nested: 'rate-limit' };
    const { harness } = provider(broken);
    const inner: MapOptions<string> & { readonly onError: 'return' } = {
      concurrency: 1,
      onError: 'return',
      throwOn: notNow,
    };
    const definition = (outer: readonly ErrorKindFilter[] | undefined) =>
      workflow(async (ctx) =>
        settled(
          await ctx.map(
            'outer',
            ['nested'],
            { concurrency: 1, onError: 'return', throwOn: outer },
            async (item) => {
              try {
                const [result] = await ctx.map('inner', [item], inner, (prompt) =>
                  ctx.claude.value('ask', { prompt }),
                );
                return result?.ok;
              } catch (cause) {
                throw new Error('the inner map stopped', { cause });
              }
            },
          ),
        ),
      );
    const error = await ended(runs.run(definition(notNow), { ...run(stateDir), harness }));
    expect(error.run.rootCause).toMatchObject({
      stepId: 'outer/0/inner/0/ask',
      errorKind: 'rate-limit',
    });
    expect(error.run.maps?.['outer']?.items[0]?.outcome).toBeNull();
    // Without its own list the outer map saves the failure that the inner one threw.
    const unlisted = await runs.run(definition(undefined), {
      ...run(stateDir),
      harness,
      resume: true,
    });
    expect(unlisted.output).toEqual(['rate-limit']);
  });
});

describe('a settled child', () => {
  it('stays unfinished after a throwOn failure, so a resume runs its body again', async ({
    stateDir,
    runs,
  }) => {
    const broken: Record<string, ErrorKind> = { work: 'rate-limit' };
    const { harness, calls } = provider(broken);
    const child = defineWorkflow({
      name: 'child',
      version: '1',
      input: z.null(),
      output: z.string(),
      async run(ctx) {
        await ctx.claude.value('first', { prompt: 'first' });
        return ctx.claude.value('work', { prompt: 'work' });
      },
    });
    const definition = defineWorkflow({
      name: 'throw-on',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      children: [child],
      async run(ctx) {
        const result = await ctx.workflow('child', child, null, {
          onError: 'return',
          throwOn: notNow,
        });
        return result.ok ? result.value : result.error.kind;
      },
    });
    const error = await ended(runs.run(definition, { ...run(stateDir), harness }));
    expect(error.run.rootCause).toMatchObject({ stepId: 'child/work', errorKind: 'rate-limit' });
    expect(error.run.children?.['child']).toMatchObject({ status: 'failed', onError: 'return' });
    expect(error.run.children?.['child']).not.toHaveProperty('settled');
    // A kind it does not name settles the same frame.
    broken['work'] = 'turn-limit';
    const resumed = await runs.run(definition, { ...run(stateDir), harness, resume: true });
    expect(resumed.output).toBe('turn-limit');
    expect(calls).toEqual(['first', 'work', 'work']);
  });
});

describe('an invalid throwOn', () => {
  const child = defineWorkflow({
    name: 'child',
    version: '1',
    input: z.null(),
    output: z.null(),
    run: () => Promise.resolve(null),
  });
  const step = { input: null, schema: z.null(), run: () => null };
  const map = { concurrency: 1 };
  type Use = (ctx: WorkflowContext, options: object) => Promise<unknown>;
  const startChild: Use = (ctx, options) => ctx.workflow('x', child, null, options);
  const uses: Record<string, Use> = {
    call: (ctx, options) => ctx.claude.text('x', { prompt: 'p', ...options }),
    'bound call': (ctx, options) => ctx.codex.bind({}).text('x', { prompt: 'p', ...options }),
    step: (ctx, options) => ctx.step('x', { ...step, ...options }),
    map: (ctx, options) => ctx.map('x', [1], { ...map, ...options }, () => Promise.resolve(1)),
    child: startChild,
  };
  it.for(Object.entries(uses))(
    'is refused before anything runs: %s',
    async ([, use], { stateDir, runs }) => {
      const { harness, calls } = provider({});
      const cases = [
        [{ throwOn: ['rate-limit'] }, "throwOn requires onError: 'return'"],
        [{ throwOn: ['rate-limit'], onError: 'throw' }, "throwOn requires onError: 'return'"],
        [{ throwOn: ['rate limit'], onError: 'return' }, 'throwOn'],
        [{ throwOn: 'rate-limit', onError: 'return' }, 'throwOn'],
      ] as const;
      for (const [index, [options, message]] of cases.entries()) {
        const error = await ended(
          runs.run(
            workflow((ctx) => use(ctx, options)),
            {
              ...run(stateDir),
              runId: `invalid-${String(index)}`,
              harness,
            },
          ),
        );
        expect(error.message).toContain(message);
      }
      expect(calls).toEqual([]);
    },
  );

  it.for([
    ...Object.entries(uses).map(
      ([name, use]) => [name, use, { throwOn: ['rate-limit'] }, 'throwOn requires'] as const,
    ),
    ['another child setting', startChild, { onError: 'ignore' }, 'onError'] as const,
  ])(
    'ends the run inside a settled map instead of becoming a saved outcome: %s',
    async ([, use, options, message], { stateDir, runs }) => {
      const { harness, calls } = provider({});
      const definition = defineWorkflow({
        name: 'throw-on',
        version: '1',
        input: z.null(),
        output: z.unknown(),
        children: [child],
        run: (ctx) =>
          ctx.map('items', ['a'], { concurrency: 1, onError: 'return' }, () => use(ctx, options)),
      });
      const error = await ended(runs.run(definition, { ...run(stateDir), harness }));
      expect(error.message).toContain(message);
      expect(error.run.maps?.['items']?.items[0]?.outcome).toBeNull();
      expect(calls).toEqual([]);
    },
  );
});
