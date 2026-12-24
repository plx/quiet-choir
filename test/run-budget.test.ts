import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  defineRoster,
  defineWorkflow,
  readRun,
  runWorkflow,
  summarizeUsage,
  FixtureHarness,
  RunBudgetExceededError,
  z,
  type Harness,
  type WorkflowEvent,
} from '../src/index.js';
import { parseRunBudget } from '../src/cli/run-budget.js';
import { RehearsalHarness } from '../src/workflow/loader/rehearsal.js';
import { codexCostNotice } from '../src/workflow/runtime/run-budget.js';
import { it as isolated } from './setup/state-dir.js';

const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'choir-budget-'));
  directories.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const base = { name: 'budget', version: '1', input: z.null(), output: z.null() };

it.each(['cost', 'attempts'] as const)(
  'refuses queued %s calls without a record, drains abort-mode maps, and resumes with a higher cap',
  async (metric) => {
    const stateDir = await directory();
    const started = deferred();
    const firstDone = deferred();
    const secondDone = deferred();
    let calls = 0;
    const signals: AbortSignal[] = [];
    const harness: Harness = {
      async invoke(_request, context) {
        const n = ++calls;
        signals.push(context.signal);
        if (calls === 2) started.resolve();
        if (n === 1) await firstDone.promise;
        if (n === 2) await secondDone.promise;
        expect(context.signal.aborted).toBe(false);
        return {
          text: 'done',
          sessionId: null,
          usage: { costUsd: metric === 'cost' ? 0.1 : null },
        };
      },
    };
    const definition = defineWorkflow({
      ...base,
      async run(ctx) {
        await ctx.map(
          'agents',
          [0, 1, 2, 3],
          { concurrency: 4, cancelSiblings: true },
          async () => {
            await ctx.claude.text('call', { prompt: 'x', onError: 'return' });
          },
        );
        return null;
      },
    });
    const caps = metric === 'cost' ? { maxRunCostUsd: 0.1 } : { maxRunAgentAttempts: 2 };
    let settled = false;
    const running = runWorkflow(definition, {
      runId: 'cap',
      stateDir,
      input: null,
      agentLimit: 2,
      harness,
      ...caps,
    })
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await started.promise;
    firstDone.resolve();
    // Wait for the first durable completion, leaving another paid call active.
    for (let i = 0; i < 200; i++) {
      const saved = await readRun({ stateDir, runId: 'cap' });
      if (Object.values(saved.steps).some((step) => step.status === 'completed')) break;
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    expect(settled).toBe(false);
    expect(calls).toBe(2);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    secondDone.resolve();
    const failure = await running;
    expect(failure).toBeInstanceOf(Error);
    const saved = await readRun({ stateDir, runId: 'cap' });
    expect(saved.status).toBe('failed');
    expect(Object.keys(saved.steps)).toHaveLength(2);
    expect(Object.values(saved.steps).every((step) => step.status === 'completed')).toBe(true);
    expect(saved.budgetStop?.metric).toBe(
      metric === 'cost' ? 'maxRunCostUsd' : 'maxRunAgentAttempts',
    );
    // Every recorded step is completed, yet the hint names the cap's flag, not the re-finalize text.
    const flag = metric === 'cost' ? '--max-run-cost-usd' : '--max-run-agent-attempts';
    expect(saved.recoveryHint).toContain(flag);
    expect(saved.recoveryHint).toContain('--resume');
    expect(saved.recoveryHint).not.toContain('re-finalize');
    expect(saved.recoveryHint).not.toContain('accept-code-change');
    // The saved cause selects the failed run's next entry: resume with a higher cap (#284).
    expect(saved.recoveryCause).toEqual({ kind: 'budget', flag });
    const resumed = await runWorkflow(definition, {
      runId: 'cap',
      stateDir,
      resume: true,
      harness,
      agentLimit: 2,
      ...(metric === 'cost' ? { maxRunCostUsd: 1 } : { maxRunAgentAttempts: 4 }),
    });
    expect(resumed.status).toBe('completed');
    expect(resumed.recoveryHint).toBeUndefined();
    expect(resumed.recoveryCause).toBeUndefined();
    expect(calls).toBe(4);
    expect(summarizeUsage(resumed).attempts).toBe(4);
  },
);

it('latches even when caught, refuses later attempts and persists caps across resume', async () => {
  const stateDir = await directory();
  let calls = 0;
  const definition = defineWorkflow({
    ...base,
    async run(ctx) {
      await ctx.codex.text('one', { prompt: 'one' });
      for (const id of ['two', 'three']) {
        try {
          await ctx.codex.text(id, { prompt: id, onError: 'return' });
        } catch (error) {
          expect(error).toBeInstanceOf(RunBudgetExceededError);
        }
      }
      return null;
    },
  });
  const harness: Harness = {
    invoke: () => {
      calls++;
      return Promise.resolve({ text: 'ok', sessionId: null });
    },
  };
  const options = { stateDir, runId: 'latch', harness };
  await expect(
    runWorkflow(definition, { ...options, input: null, maxRunAgentAttempts: 1 }),
  ).rejects.toThrow('maxRunAgentAttempts');
  await expect(runWorkflow(definition, { ...options, resume: true })).rejects.toThrow(
    'maxRunAgentAttempts',
  );
  expect(calls).toBe(1);
  const record = await readRun(options);
  expect(Object.keys(record.steps)).toEqual(['one']);
  expect(record.status).toBe('failed');
  // The refusal was caught and every step is terminal, but the budget hint still applies.
  expect(record.recoveryHint).toContain('--max-run-agent-attempts');
  expect(record.recoveryHint).toContain('--resume');
  expect(record.recoveryHint).not.toContain('re-finalize');
  const done = await runWorkflow(definition, {
    ...options,
    resume: true,
    maxRunAgentAttempts: null,
  });
  expect(done.status).toBe('completed');
  expect(calls).toBe(3);
});

it('counts retries and refuses the next retry without altering failed-attempt evidence', async () => {
  const stateDir = await directory();
  let calls = 0;
  const definition = defineWorkflow({
    ...base,
    async run(ctx) {
      await ctx.claude.text('retry', {
        prompt: 'x',
        retry: { maxAttempts: 5, delayMs: 0 },
        onError: 'return',
      });
      return null;
    },
  });
  await expect(
    runWorkflow(definition, {
      stateDir,
      runId: 'retry',
      input: null,
      maxRunAgentAttempts: 2,
      harness: {
        invoke() {
          calls++;
          // Different failures: two equal ones would end the retries before the run's cap does.
          throw new Error(calls === 1 ? 'native failed' : 'native failed again');
        },
      },
    }),
  ).rejects.toThrow('maxRunAgentAttempts');
  const saved = await readRun({ stateDir, runId: 'retry' });
  expect(calls).toBe(2);
  expect(saved.status).toBe('failed');
  expect(saved.budgetStop).toMatchObject({
    stepId: 'retry',
    metric: 'maxRunAgentAttempts',
    limit: 2,
    observed: 2,
  });
  expect(saved.steps['retry']).toMatchObject({ attempts: 2, status: 'failed' });
  // A failed root step would otherwise get the plain effect resume.
  expect(saved.recoveryHint).toContain('--max-run-agent-attempts');
  expect(saved.recoveryHint).toContain('higher');
  expect(saved.steps['retry']?.attemptHistory?.map((attempt) => attempt.status)).toEqual([
    'failed',
    'failed',
  ]);
});

it('keeps the authoring hint for an unrelated error when a budget cap is set but not reached', async () => {
  const stateDir = await directory();
  const definition = defineWorkflow({
    ...base,
    async run(ctx) {
      await ctx.claude.text('one', { prompt: 'one' });
      throw new Error('body bug');
    },
  });
  await expect(
    runWorkflow(definition, {
      stateDir,
      runId: 'plain',
      input: null,
      maxRunAgentAttempts: 5,
      harness: { invoke: () => Promise.resolve({ text: 'ok', sessionId: null }) },
    }),
  ).rejects.toThrow('body bug');
  const saved = await readRun({ stateDir, runId: 'plain' });
  expect(saved.status).toBe('failed');
  expect(saved.budgetStop).toBeUndefined();
  expect(saved.recoveryHint).toContain('re-finalize');
  expect(saved.recoveryHint).not.toContain('--max-run-agent-attempts');
});

it.each(['cost', 'attempts'] as const)(
  'gives the budget hint when the %s cap refuses a queued call while a sibling failure drains',
  async (metric) => {
    const stateDir = await directory();
    const queued = deferred();
    const failed = deferred();
    const prompts: string[] = [];
    const definition = defineWorkflow({
      ...base,
      async run(ctx) {
        await Promise.all([
          ctx.claude.text('first', { prompt: 'first' }),
          ctx.claude.text('second', { prompt: 'second' }),
          ctx.step('boom', {
            input: null,
            schema: z.null(),
            async run() {
              // Fail only once `second` waits behind `first` for the sole permit.
              await queued.promise;
              throw new Error('sibling failure');
            },
          }),
        ]);
        return null;
      },
    });
    const running = runWorkflow(definition, {
      stateDir,
      runId: 'drain',
      input: null,
      agentLimit: 1,
      ...(metric === 'cost' ? { maxRunCostUsd: 0.1 } : { maxRunAgentAttempts: 1 }),
      harness: {
        async invoke(request) {
          prompts.push(request.options.prompt);
          // Hold the permit until the sibling failure rejected the body, so `second` is refused
          // while the run drains and its refusal never reaches the thrown error.
          await failed.promise;
          return { text: 'ok', sessionId: null, usage: { costUsd: 0.1 } };
        },
      },
      onEvent(event) {
        if (event.type === 'agent.queued' && event.stepId === 'second') queued.resolve();
        if (event.type === 'step.failed' && event.stepId === 'boom') failed.resolve();
      },
    });
    await expect(running).rejects.toThrow('sibling failure');
    const saved = await readRun({ stateDir, runId: 'drain' });
    expect(prompts).toEqual(['first']);
    expect(saved.status).toBe('failed');
    expect(saved.steps['second']).toBeUndefined();
    expect(saved.budgetStop?.metric).toBe(
      metric === 'cost' ? 'maxRunCostUsd' : 'maxRunAgentAttempts',
    );
    // The thrown error names only the sibling failure, yet the latched stop chooses the hint.
    const flag = metric === 'cost' ? '--max-run-cost-usd' : '--max-run-agent-attempts';
    expect(saved.recoveryHint).toContain(flag);
    expect(saved.recoveryHint).toContain('--resume');
    expect(saved.recoveryHint).not.toContain('Fix the workflow');
    expect(saved.recoveryHint).not.toContain('failed step runs again');
  },
);

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(signal.reason as Error);
    });
  });
}

it('cancels a budgeted first attempt queued for admission without creating its record', async () => {
  const stateDir = await directory();
  const controller = new AbortController();
  const queued = deferred();
  const invoked = deferred();
  const prompts: string[] = [];
  const definition = defineWorkflow({
    ...base,
    async run(ctx) {
      await Promise.all(['first', 'second'].map((id) => ctx.claude.text(id, { prompt: id })));
      return null;
    },
  });
  const running = runWorkflow(definition, {
    stateDir,
    runId: 'queued',
    input: null,
    agentLimit: 1,
    maxRunAgentAttempts: 10,
    signal: controller.signal,
    harness: {
      invoke(request, context) {
        prompts.push(request.options.prompt);
        invoked.resolve();
        return untilAborted(context.signal);
      },
    },
    onEvent(event) {
      if (event.type === 'agent.queued' && event.stepId === 'second') queued.resolve();
    },
  });
  const rejected = expect(running).rejects.toThrow('operator stop');
  await Promise.all([queued.promise, invoked.promise]);
  controller.abort(new Error('operator stop'));
  await rejected;
  const saved = await readRun({ stateDir, runId: 'queued' });
  expect(prompts).toEqual(['first']);
  expect(saved.status).toBe('cancelled');
  expect(saved.steps['first']).toMatchObject({ status: 'cancelled', attempts: 1 });
  expect(saved.steps['second']).toBeUndefined();
  expect(saved.budgetStop).toBeUndefined();
});

it('cancels a budgeted retry queued for admission instead of leaving the step failed', async () => {
  const stateDir = await directory();
  const controller = new AbortController();
  const flakyInvoked = deferred();
  const blockerQueued = deferred();
  const retryQueued = deferred();
  const blockerInvoked = deferred();
  let flakyQueues = 0;
  const prompts: string[] = [];
  const definition = defineWorkflow({
    ...base,
    async run(ctx) {
      const flaky = ctx.claude.text('flaky', {
        prompt: 'flaky',
        retry: { maxAttempts: 3, delayMs: 0 },
      });
      // Queue the blocker behind flaky's first attempt so its retry must wait for the slot.
      await flakyInvoked.promise;
      await Promise.all([flaky, ctx.claude.text('blocker', { prompt: 'blocker' })]);
      return null;
    },
  });
  const running = runWorkflow(definition, {
    stateDir,
    runId: 'queued-retry',
    input: null,
    agentLimit: 1,
    maxRunAgentAttempts: 10,
    signal: controller.signal,
    harness: {
      async invoke(request, context) {
        prompts.push(request.options.prompt);
        if (request.options.prompt === 'blocker') {
          blockerInvoked.resolve();
          return untilAborted(context.signal);
        }
        flakyInvoked.resolve();
        await blockerQueued.promise;
        throw new Error('flaky failed');
      },
    },
    onEvent(event) {
      if (event.type !== 'agent.queued') return;
      if (event.stepId === 'blocker') blockerQueued.resolve();
      if (event.stepId === 'flaky' && ++flakyQueues === 2) retryQueued.resolve();
    },
  });
  const rejected = expect(running).rejects.toThrow();
  await Promise.all([retryQueued.promise, blockerInvoked.promise]);
  controller.abort(new Error('operator stop'));
  await rejected;
  const saved = await readRun({ stateDir, runId: 'queued-retry' });
  expect(prompts).toEqual(['flaky', 'blocker']);
  expect(saved.status).toBe('cancelled');
  expect(saved.steps['flaky']).toMatchObject({
    status: 'cancelled',
    attempts: 1,
    error: 'Workflow cancelled.',
  });
  expect(saved.steps['flaky']?.attemptHistory?.map((attempt) => attempt.status)).toEqual([
    'failed',
  ]);
  expect(saved.steps['blocker']).toMatchObject({ status: 'cancelled', attempts: 1 });
});

it('times a budgeted attempt from the admission request, covering queue wait', async () => {
  const stateDir = await directory();
  const holdMs = 150;
  const prompts: string[] = [];
  const definition = defineWorkflow({
    ...base,
    async run(ctx) {
      await Promise.all(['first', 'second'].map((id) => ctx.claude.text(id, { prompt: id })));
      return null;
    },
  });
  const result = await runWorkflow(definition, {
    stateDir,
    runId: 'timed',
    input: null,
    agentLimit: 1,
    maxRunAgentAttempts: 10,
    harness: {
      async invoke(request) {
        prompts.push(request.options.prompt);
        // `first` holds the sole permit; `second` must queue behind it and only then run,
        // resolving almost instantly once admitted.
        if (request.options.prompt === 'first') {
          await new Promise((resolve) => setTimeout(resolve, holdMs));
        }
        return { text: 'ok', sessionId: null };
      },
    },
  });
  expect(result.status).toBe('completed');
  expect(prompts).toEqual(['first', 'second']);
  const saved = await readRun({ stateDir, runId: 'timed' });
  const secondAttempt = saved.steps['second']?.attemptHistory?.[0];
  // `second`'s own native call is instant; its recorded duration and startedAt must still cover
  // the time it spent queued for the limiter slot `first` held, since timing starts at the
  // admission request rather than once the permit is granted.
  expect(secondAttempt?.durationMs ?? 0).toBeGreaterThanOrEqual(holdMs - 20);
  expect(saved.steps['second']?.durationMs ?? 0).toBeGreaterThanOrEqual(holdMs - 20);
});

it('allows local work and replays with a zero cap and validates policy before creating a run', async () => {
  const stateDir = await directory();
  const definition = defineWorkflow({
    ...base,
    async run(ctx) {
      await ctx.step('local', { input: null, schema: z.null(), run: () => null });
      return null;
    },
  });
  expect(
    (
      await runWorkflow(definition, {
        stateDir,
        runId: 'local',
        input: null,
        maxRunAgentAttempts: 0,
        maxRunCostUsd: 0,
      })
    ).status,
  ).toBe('completed');
  await expect(
    runWorkflow(definition, { stateDir, runId: 'invalid', input: null, maxRunCostUsd: NaN }),
  ).rejects.toThrow();
  await expect(readRun({ stateDir, runId: 'invalid' })).rejects.toMatchObject({ code: 'ENOENT' });
  expect(parseRunBudget('0.25', '2')).toEqual({ maxRunCostUsd: 0.25, maxRunAgentAttempts: 2 });
  expect(parseRunBudget('off', 'off')).toEqual({ maxRunCostUsd: null, maxRunAgentAttempts: null });
  expect(parseRunBudget()).toEqual({});
  for (const value of ['-1', 'NaN', '1.5'])
    expect(() => parseRunBudget(undefined, value)).toThrow();
});

it.each<[string, number | null]>([
  ['0.5', 0.5],
  ['0', 0],
  ['1', 1],
  ['off', null],
])('parses --max-window-utilization %s', (value, expected) => {
  expect(parseRunBudget(undefined, undefined, value)).toEqual({ maxWindowUtilization: expected });
});

it.each(['-1', '1.5', 'abc'])('rejects --max-window-utilization %s with the flag name', (value) => {
  expect(() => parseRunBudget(undefined, undefined, value)).toThrow(
    '--max-window-utilization must be a number from 0 to 1 or off.',
  );
});

/** Ends Claude sessions as `end` says; Codex always answers, without a cost. */
function pricedHarness(end: () => unknown): Harness {
  return {
    invoke: async (request) => {
      const result = request.harness === 'codex' ? {} : await end();
      if (result instanceof Error) throw result;
      return { text: 'ok', sessionId: null };
    },
  };
}

isolated(
  'counts a session of unknown cost as its own cap, and still reports the cost as unknown',
  async ({ stateDir, runs }) => {
    const harness = pricedHarness(() => Object.assign(new Error('slow'), { code: 'ETIMEDOUT' }));
    const definition = defineWorkflow({
      ...base,
      async run(ctx) {
        for (const id of ['one', 'two', 'three', 'four'])
          await ctx.claude.text(id, { prompt: id, maxBudgetUsd: 2, onError: 'return' });
        return null;
      },
    });
    const error: unknown = await runs
      .run(definition, {
        stateDir,
        runId: 'unknown',
        input: null,
        harness,
        maxRunCostUsd: 5,
      })
      .catch((cause: unknown) => cause);
    expect(String(error)).toContain(
      'maxRunCostUsd limit 5 reached (6 recorded, 6 of it assumed for unreported costs)',
    );
    const saved = await readRun({ stateDir, runId: 'unknown' });
    expect(Object.keys(saved.steps).sort()).toEqual(['one', 'three', 'two']);
    expect(saved.budgetStop).toMatchObject({ stepId: 'four', observed: 6, assumedCostUsd: 6 });
    expect(summarizeUsage(saved)).toMatchObject({ costUsd: null, unknownCostAttempts: 3 });
  },
);

isolated(
  'assumes no cost for a Claude session that never started, nor for Codex',
  async ({ stateDir, runs }) => {
    const harness = pricedHarness(() =>
      Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT', phase: 'spawn' }),
    );
    const definition = defineWorkflow({
      ...base,
      async run(ctx) {
        for (const id of ['one', 'two'])
          await ctx.claude.text(id, { prompt: id, maxBudgetUsd: 2, onError: 'return' });
        await ctx.codex.text('codex', { prompt: 'x' });
        await ctx.codex.text('again', { prompt: 'x' });
        return null;
      },
    });
    const run = await runs.run(definition, {
      stateDir,
      runId: 'free',
      input: null,
      harness,
      maxRunCostUsd: 1,
    });
    expect(run.status).toBe('completed');
    // The cap cannot see Codex, so the run says so once.
    expect(run.harnessWarnings).toEqual([codexCostNotice]);
  },
);

isolated(
  'assumes no cost when a fixture or a dry run answers, and counts what a fixture reports',
  async ({ stateDir, runs }) => {
    const definition = defineWorkflow({
      ...base,
      async run(ctx) {
        for (const id of ['one', 'two', 'three'])
          await ctx.claude.text(id, { prompt: id, maxBudgetUsd: 2, onError: 'return' });
        return null;
      },
    });
    const capped = { stateDir, input: null, maxRunCostUsd: 3 };
    const dry = new RehearsalHarness({ kind: 'cli', config: {} });
    const rehearsed = await runs.run(definition, {
      ...capped,
      runId: 'dry',
      harness: dry,
      rehearsal: dry.hooks,
      processRunner: dry.processRunner,
    });
    expect(rehearsed.status).toBe('completed');
    const fixture = (usage?: { readonly costUsd: number }) =>
      new FixtureHarness({
        version: 1,
        calls: [
          { step: 'two', error: 'failed' },
          { step: '*', text: 'ok', ...(usage ? { usage } : {}) },
        ],
      });
    const free = await runs.run(definition, { ...capped, runId: 'free', harness: fixture() });
    expect(free.status).toBe('completed');
    expect(summarizeUsage(free)).toMatchObject({ costUsd: null, unknownCostAttempts: 3 });
    await expect(
      runs.run(definition, { ...capped, runId: 'paid', harness: fixture({ costUsd: 3 }) }),
    ).rejects.toThrow('maxRunCostUsd limit 3 reached (3 recorded)');
  },
);

isolated(
  'says at the start that a cost cap does not count the Codex roles of the roster',
  async ({ stateDir, runs }) => {
    const definition = defineWorkflow({
      ...base,
      roster: defineRoster({
        Coder: { harness: 'codex', sandbox: 'read-only' },
      }),
      async run() {
        await Promise.resolve();
        return null;
      },
    });
    const started = async (runId: string, maxRunCostUsd?: number) => {
      const events: WorkflowEvent[] = [];
      await runs.run(definition, {
        stateDir,
        runId,
        input: null,
        ...(maxRunCostUsd === undefined ? {} : { maxRunCostUsd }),
        onEvent: (event) => {
          events.push(event);
        },
      });
      return events.find((event) => event.type === 'run.started')?.warnings;
    };
    expect(await started('capped', 5)).toEqual([codexCostNotice]);
    expect(await started('uncapped')).toBeUndefined();
  },
);
