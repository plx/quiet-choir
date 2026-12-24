// ctx.budget (#17, ADR 0025): a saved reading of the run's and the current ID scope's spend. It
// replays unchanged, separates concurrent scopes, and never shows an unreported cost as zero.
import { describe, expect } from 'vitest';
import {
  defineWorkflow,
  readRun,
  z,
  type AgentUsage,
  type BudgetObservation,
  type BudgetSpend,
  type Harness,
  type RunOptions,
  type WorkflowContext,
} from '../src/index.js';
import { FixtureHarness } from '../src/harnesses/fixture.js';
import { it } from './setup/state-dir.js';

const workflow = (run: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({
    name: 'spend',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: async (ctx) => (await run(ctx)) ?? null,
  });
const options = (stateDir: string, overrides: Partial<RunOptions> = {}): RunOptions => ({
  runId: 'spend',
  stateDir,
  input: null,
  fingerprint: 'same',
  ...overrides,
});
const spent = (usage: Partial<BudgetSpend>): BudgetSpend => ({
  agentAttempts: 0,
  costUsd: 0,
  unknownCostAttempts: 0,
  inputTokens: 0,
  outputTokens: 0,
  unknownTokenAttempts: 0,
  ...usage,
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const uncapped = { maxRunCostUsd: null, maxRunAgentAttempts: null };
const claudeUsage: AgentUsage = { inputTokens: 10, outputTokens: 2, costUsd: 0.25 };
/** Claude calls report 0.25 dollars; Codex calls report tokens and, as the real CLI, no cost. */
const harness: Harness = {
  invoke: (request) =>
    Promise.resolve({
      text: 'done',
      sessionId: null,
      usage:
        request.harness === 'codex'
          ? { inputTokens: 100, outputTokens: 20, costUsd: null }
          : claudeUsage,
    }),
};

describe('ctx.budget', () => {
  it('reports no spend as zero, and unreported cost as unknown instead of zero', async ({
    stateDir,
    runs,
  }) => {
    const result = await runs.run(
      workflow(async (ctx) => {
        const none = await ctx.budget('none');
        await ctx.codex.value('codex', { prompt: 'x' });
        const unknown = await ctx.budget('unknown');
        await ctx.claude.value('claude', { prompt: 'x' });
        return { none, unknown, partial: await ctx.budget('partial') };
      }),
      options(stateDir, { harness, maxRunCostUsd: 5, maxRunAgentAttempts: 9 }),
    );
    const caps = { maxRunCostUsd: 5, maxRunAgentAttempts: 9 };
    const codex = spent({
      agentAttempts: 1,
      costUsd: null,
      unknownCostAttempts: 1,
      inputTokens: 100,
      outputTokens: 20,
    });
    const both = { ...codex, agentAttempts: 2, costUsd: 0.25, inputTokens: 110, outputTokens: 22 };
    expect(result.output).toEqual({
      none: { run: spent({}), scope: spent({}), caps },
      unknown: { run: codex, scope: codex, caps },
      partial: { run: both, scope: both, caps },
    });
  });

  it('counts failed attempts and helper cost, as the run cost cap does', async ({
    stateDir,
    runs,
  }) => {
    let calls = 0;
    const flaky: Harness = {
      invoke: () => {
        calls += 1;
        // The first reply fails its schema, so its cost is spent without a result.
        const text = calls === 1 ? 'not JSON' : '"ok"';
        return Promise.resolve({ text, sessionId: null, usage: claudeUsage });
      },
    };
    const definition = workflow(async (ctx) => {
      await ctx.claude.value('retried', {
        prompt: 'x',
        schema: z.string(),
        retry: { maxAttempts: 2, delayMs: 0, on: ['schema'] },
      });
      await ctx.step('paid', {
        input: null,
        schema: z.null(),
        meta: { integration: 'tracker' },
        run({ reportUsage }) {
          reportUsage({ inputTokens: 1, outputTokens: 1, costUsd: 0.1 });
          return null;
        },
      });
      const budget = await ctx.budget('budget');
      await ctx.claude.value('refused', { prompt: 'x' });
      return budget;
    });
    await expect(
      runs.run(definition, options(stateDir, { harness: flaky, maxRunCostUsd: 0.6 })),
    ).rejects.toThrow('maxRunCostUsd limit 0.6 reached');
    const run = await readRun({ stateDir, runId: 'spend' });
    const saved = run.steps['budget']?.output as unknown as BudgetObservation;
    expect(saved.run).toEqual(
      spent({ agentAttempts: 2, costUsd: 0.6, inputTokens: 21, outputTokens: 5 }),
    );
    expect(run.budgetStop?.observed).toBe(saved.run.costUsd);
  });

  it('replays the saved numbers after more spend and a raised cap; a new ID reads again', async ({
    stateDir,
    runs,
  }) => {
    let failing = true;
    const definition = workflow(async (ctx) => {
      await ctx.claude.value('one', { prompt: 'x' });
      const before = await ctx.budget('before');
      await ctx.claude.value('two', { prompt: 'x' });
      if (failing) throw new Error('stop here');
      return { before, after: await ctx.budget('after') };
    });
    await expect(
      runs.run(definition, options(stateDir, { harness, maxRunCostUsd: 1 })),
    ).rejects.toThrow('stop here');
    failing = false;
    const resumed = await runs.run(definition, {
      ...options(stateDir, { harness, maxRunCostUsd: 2 }),
      resume: true,
    });
    expect(resumed.output).toMatchObject({
      before: { run: { agentAttempts: 1, costUsd: 0.25 }, caps: { maxRunCostUsd: 1 } },
      after: { run: { agentAttempts: 2, costUsd: 0.5 }, caps: { maxRunCostUsd: 2 } },
    });
  });

  it('gives each scope its own spend while siblings run', async ({ stateDir, runs }) => {
    const child = defineWorkflow({
      name: 'child',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      async run(ctx) {
        await ctx.claude.value('inner', { prompt: 'x' });
        return ctx.budget('budget');
      },
    });
    const started = deferred();
    const finish = deferred();
    const gated: Harness = {
      async invoke(request, invocation) {
        if (request.stepId === 'files/slow/call') {
          started.resolve();
          await finish.promise;
        }
        if (request.stepId === 'files/fast/call') await started.promise;
        return harness.invoke(request, invocation);
      },
    };
    const definition = defineWorkflow({
      name: 'scopes',
      version: '1',
      children: [child],
      input: z.null(),
      output: z.unknown(),
      run: async (ctx) => {
        const items = await ctx.map(
          'files',
          ['slow', 'fast'],
          { concurrency: 2, key: (item) => item },
          async (item) => {
            await ctx.claude.value('call', { prompt: item });
            if (item === 'slow') return null;
            // The slow item's call is still running.
            const own = await ctx.budget('budget');
            const nested = await ctx.workflow('review', child, null);
            const after = await ctx.budget('after');
            finish.resolve();
            return { own, nested, after };
          },
        );
        const view = await ctx.within('files/fast').budget('late');
        // `files/fas` is no scope of its own: a prefix ends at a segment boundary.
        const other = await ctx.scope('files/fas', () => ctx.budget('budget'));
        return { fast: items[1], view, other };
      },
    });
    const result = await runs.run(definition, options(stateDir, { harness: gated, agentLimit: 4 }));
    const one = spent({ agentAttempts: 1, costUsd: 0.25, inputTokens: 10, outputTokens: 2 });
    const two = spent({ agentAttempts: 2, costUsd: 0.5, inputTokens: 20, outputTokens: 4 });
    const running = { unknownCostAttempts: 1, unknownTokenAttempts: 1 };
    expect(result.output).toEqual({
      fast: {
        own: { run: { ...one, agentAttempts: 2, ...running }, scope: one, caps: uncapped },
        nested: { run: { ...two, agentAttempts: 3, ...running }, scope: one, caps: uncapped },
        after: { run: { ...two, agentAttempts: 3, ...running }, scope: two, caps: uncapped },
      },
      view: {
        run: spent({ agentAttempts: 3, costUsd: 0.75, inputTokens: 30, outputTokens: 6 }),
        scope: two,
        caps: uncapped,
      },
      other: {
        run: spent({ agentAttempts: 3, costUsd: 0.75, inputTokens: 30, outputTokens: 6 }),
        scope: spent({}),
        caps: uncapped,
      },
    });
  });

  // A child whose full ID is over 96 characters records under `child:<sha256>`, outside its scope's
  // prefix; the reading must still find it there.
  const file = `src/${'deeply/'.repeat(12)}file.ts`;
  const callOnce = defineWorkflow({
    name: 'call-once',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: async (ctx) => (await ctx.claude.value('call', { prompt: 'x' }), ctx.budget('budget')),
  });
  const costs = (budgets: unknown) =>
    (budgets as BudgetObservation[]).map(({ run, scope }) => [scope.costUsd, run.costUsd]);

  it('counts inline children with long IDs in the scopes around them, also after a resume', async ({
    stateDir,
    runs,
  }) => {
    let failing = true;
    const definition = defineWorkflow({
      name: 'long',
      version: '1',
      children: [callOnce],
      input: z.null(),
      output: z.unknown(),
      run: (ctx) =>
        ctx.map('files', [file], { concurrency: 1, key: (item) => item }, async () => {
          const readings: BudgetObservation[] = [];
          for (let round = 0; round < 5; round++) {
            await ctx.workflow(ctx.id('repair', round), callOnce, null);
            if (round === 1 && failing) throw new Error('stop here');
            const budget = await ctx.budget(ctx.id('budget', round));
            readings.push(budget);
            if ((budget.scope.costUsd ?? 0) >= 0.7) break;
          }
          return readings;
        }),
    });
    await expect(runs.run(definition, options(stateDir, { harness }))).rejects.toThrow('stop here');
    failing = false;
    const resumed = await runs.run(definition, { ...options(stateDir, { harness }), resume: true });
    expect(Object.keys(resumed.children ?? {}).every((id) => id.startsWith('child:'))).toBe(true);
    // The loop stops at its own allocation: the third reading is the first at or over 0.7 dollars.
    const [readings] = resumed.output as unknown[];
    expect(costs(readings)).toEqual([
      [0.25, 0.25],
      [0.5, 0.5],
      [0.75, 0.75],
    ]);
  });

  it('counts long children of a settled item and a settled frame that a resume skips', async ({
    stateDir,
    runs,
  }) => {
    const entered: string[] = [];
    // Its own ID stays short in the root and long in the map; its child's ID is long in both.
    const outer = defineWorkflow({
      name: 'outer',
      version: '1',
      children: [callOnce],
      input: z.string(),
      output: z.unknown(),
      async run(ctx, input) {
        entered.push(input);
        const inner = await ctx.workflow(`${'long-'.repeat(18)}name`, callOnce, null);
        await ctx.claude.value('own', { prompt: 'x' });
        return [inner, await ctx.budget('after')];
      },
    });
    let failing = true;
    const definition = defineWorkflow({
      name: 'settled',
      version: '1',
      children: [outer],
      input: z.null(),
      output: z.unknown(),
      run: (ctx) =>
        ctx.scope('audit', async () => {
          await ctx.claude.value('plan', { prompt: 'x' });
          const items = await ctx.map(
            'files',
            [file],
            { concurrency: 1, key: (item) => item, onError: 'return' },
            () => ctx.workflow('review', outer, 'item'),
          );
          const frame = await ctx.workflow('summary', outer, 'frame', { onError: 'return' });
          if (failing) throw new Error('stop here');
          const views = [
            await ctx.budget('all'),
            await ctx.scope('files', () => ctx.budget('budget')),
            await ctx.scope('summary', () => ctx.budget('late')),
            await ctx.scope('other', () => ctx.budget('budget')),
          ];
          return { items, frame, views };
        }),
    });
    await expect(runs.run(definition, options(stateDir, { harness }))).rejects.toThrow('stop here');
    expect(entered).toEqual(['item', 'frame']);
    failing = false;
    const resumed = await runs.run(definition, { ...options(stateDir, { harness }), resume: true });
    expect(entered).toEqual(['item', 'frame']);
    const output = resumed.output as {
      items: { value: unknown }[];
      frame: { value: unknown };
      views: unknown;
    };
    // Inside a child, the scope is the child's: `inner` made one call, and `outer` two with it.
    expect(costs(output.items[0]?.value)).toEqual([
      [0.25, 0.5],
      [0.5, 0.75],
    ]);
    expect(costs(output.frame.value)).toEqual([
      [0.25, 1],
      [0.5, 1.25],
    ]);
    expect(costs(output.views)).toEqual([
      [1.25, 1.25],
      [0.5, 1.25],
      [0.5, 1.25],
      [0, 1.25],
    ]);
  });

  it('keeps the numbers of the source run in a fork, whose own spend starts at zero', async ({
    stateDir,
    runs,
  }) => {
    let failing = true;
    const definition = workflow(async (ctx) => {
      await ctx.claude.value('one', { prompt: 'x' });
      const reused = await ctx.budget('reused');
      if (failing) throw new Error('stop here');
      return { reused, live: await ctx.budget('live') };
    });
    await expect(runs.run(definition, options(stateDir, { harness }))).rejects.toThrow('stop here');
    failing = false;
    const forked = await runs.run(
      definition,
      options(stateDir, { harness, runId: 'fork', forkFrom: { runId: 'spend' } }),
    );
    expect(forked.output).toMatchObject({
      reused: { run: { agentAttempts: 1, costUsd: 0.25 } },
      live: { run: spent({}) },
    });
  });

  it('ends a loop on its own allocation, and a rehearsal at the round limit', async ({
    stateDir,
    runs,
  }) => {
    // The guide's loop-local budget: the loop stops, and the workflow goes on.
    const definition = workflow(async (ctx) => {
      const rounds = await ctx.scope('polish', async () => {
        for (let round = 0; round < 6; round++) {
          await ctx.claude.value(ctx.id('revise', round), { prompt: 'x' });
          const { scope } = await ctx.budget(ctx.id('budget', round));
          if (scope.costUsd !== null && scope.costUsd >= 0.7) return round + 1;
        }
        return 6;
      });
      await ctx.claude.value('publish', { prompt: 'x' });
      return rounds;
    });
    const priced = await runs.run(
      definition,
      options(stateDir, {
        harness: new FixtureHarness({
          version: 1,
          calls: [{ step: '**', text: 'done', usage: { costUsd: 0.25 } }],
        }),
      }),
    );
    expect(priced.output).toBe(3);
    expect(priced.steps['publish']?.status).toBe('completed');
    const unpriced = await runs.run(
      definition,
      options(stateDir, {
        runId: 'unpriced',
        harness: new FixtureHarness({ version: 1, calls: [{ step: '**', text: 'done' }] }),
      }),
    );
    expect(unpriced.output).toBe(6);
  });
});
