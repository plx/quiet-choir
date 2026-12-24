import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, vi } from 'vitest';
import {
  CancelledError,
  defineWorkflow,
  FileRunStore,
  readRun,
  RunInterruptedError,
  WorkflowRunError,
  z,
  type WorkflowClock,
  type WorkflowContext,
} from '../src/index.js';
import { it, type RunScope } from './setup/state-dir.js';

// Issue #199: a marked external interruption saves a resumable suspension; other aborts do not.
const options = (stateDir: string) => ({ stateDir, runId: 'interrupted', input: null });
const NOW = Date.UTC(2031, 4, 6, 7, 8, 9);
const fixedClock: WorkflowClock = {
  now: () => NOW,
  sleep: (milliseconds, signal) => delay(milliseconds, undefined, { signal }),
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A completed `before` step, then a `slow` step that honours its abort signal until released. */
function interruptible() {
  const before = vi.fn(() => 'before');
  const entered = deferred();
  const state = { blocked: true, fail: false };
  const definition = defineWorkflow({
    name: 'interruptible',
    version: '1',
    input: z.null(),
    output: z.string(),
    async run(ctx) {
      await ctx.step('before', { input: null, schema: z.string(), run: before });
      return ctx.step('slow', {
        input: null,
        schema: z.string(),
        run: async ({ signal }) => {
          if (state.fail) throw new Error('explicit slow failure');
          if (state.blocked) {
            entered.resolve();
            await delay(60_000, undefined, { signal });
          }
          return 'slow';
        },
      });
    },
  });
  return { before, entered, state, definition };
}

/** Start the workflow, abort it with `reason` once `slow` runs, and return the rejection. */
async function interrupt(
  stateDir: string,
  runs: RunScope,
  workflow: ReturnType<typeof interruptible>,
  reason: unknown,
  extra: { readonly clock?: WorkflowClock } = {},
): Promise<unknown> {
  const controller = new AbortController();
  const pending = runs
    .run(workflow.definition, {
      ...options(stateDir),
      ...extra,
      signal: controller.signal,
    })
    .catch((error: unknown) => error);
  await workflow.entered.promise;
  controller.abort(reason);
  return pending;
}

describe('marked run interruptions', () => {
  it('save a resumable suspension that is due now and still reject', async ({ stateDir, runs }) => {
    const workflow = interruptible();
    const error = await interrupt(
      stateDir,
      runs,
      workflow,
      new RunInterruptedError('Worker shutting down.'),
      {
        clock: fixedClock,
      },
    );
    expect(error).toBeInstanceOf(WorkflowRunError);
    if (!(error instanceof WorkflowRunError)) throw error;
    expect(error.message).toBe('Worker shutting down.');
    expect(error.stepId).toBeNull();
    expect(error.run.status).toBe('suspended');
    const saved = await readRun(options(stateDir));
    expect(error.run).toEqual(saved);
    expect(saved).toMatchObject({
      status: 'suspended',
      nextWakeAt: NOW,
      interruptedBy: { reason: 'Worker shutting down.', at: expect.any(String) as unknown },
      error: null,
      rootCause: null,
      output: null,
      steps: {
        before: { status: 'completed', output: 'before' },
        slow: { status: 'cancelled' },
      },
    });
    expect(Number.isNaN(Date.parse(saved.interruptedBy?.at ?? ''))).toBe(false);
    expect(saved.recoveryHint).toBeUndefined();
    expect(saved.executions?.at(-1)).toMatchObject({ outcome: 'suspended', error: null });
    expect(saved.events?.at(-1)).toMatchObject({ type: 'run.suspended', message: null });
  });

  it('clear interruptedBy when the next execution starts and never repeat completed steps', async ({
    stateDir,
    runs,
  }) => {
    const workflow = interruptible();
    await interrupt(stateDir, runs, workflow, new RunInterruptedError());
    expect((await readRun(options(stateDir))).interruptedBy).toEqual({
      reason: 'Workflow interrupted.',
      at: expect.any(String) as unknown,
    });
    // A failing resume proves the clear happens at start, not only on completion.
    workflow.state.fail = true;
    await expect(
      runs.run(workflow.definition, { ...options(stateDir), resume: true }),
    ).rejects.toThrow('explicit slow failure');
    const failed = await readRun(options(stateDir));
    expect(failed.status).toBe('failed');
    expect(failed.interruptedBy).toBeUndefined();
    workflow.state.fail = false;
    workflow.state.blocked = false;
    const result = await runs.run(workflow.definition, { ...options(stateDir), resume: true });
    expect(result).toMatchObject({ status: 'completed', output: 'slow' });
    expect((await readRun(options(stateDir))).interruptedBy).toBeUndefined();
    expect(workflow.before).toHaveBeenCalledTimes(1);
  });

  it('keep the crash-loop counter, since an interruption shows no progress', async ({
    stateDir,
    runs,
  }) => {
    const workflow = interruptible();
    workflow.state.blocked = false;
    workflow.state.fail = true;
    await expect(runs.run(workflow.definition, options(stateDir))).rejects.toThrow(
      'explicit slow failure',
    );
    const staleRecovery = { count: 2, completedSteps: 1, at: new Date().toISOString() };
    const owned = await new FileRunStore(stateDir).open('interrupted');
    try {
      const run = await owned.read();
      if (!run) throw new Error('missing run');
      run.staleRecovery = staleRecovery;
      await owned.append(run, { durable: true });
    } finally {
      await owned.release();
    }
    workflow.state.fail = false;
    workflow.state.blocked = true;
    const controller = new AbortController();
    const pending = runs
      .run(workflow.definition, {
        ...options(stateDir),
        resume: true,
        signal: controller.signal,
      })
      .catch((error: unknown) => error);
    await workflow.entered.promise;
    controller.abort(new RunInterruptedError('Tick timeout reached.'));
    expect(await pending).toBeInstanceOf(WorkflowRunError);
    expect(await readRun(options(stateDir))).toMatchObject({
      status: 'suspended',
      interruptedBy: { reason: 'Tick timeout reached.' },
      staleRecovery,
    });
  });
});

describe('unmarked aborts', () => {
  it('save cancelled for an abort whose reason is a plain Error', async ({ stateDir, runs }) => {
    const error = await interrupt(stateDir, runs, interruptible(), new Error('Embedder stop.'));
    expect(error).toBeInstanceOf(WorkflowRunError);
    const saved = await readRun(options(stateDir));
    expect(saved).toMatchObject({
      status: 'cancelled',
      error: 'Embedder stop.',
      rootCause: { stepId: null, error: 'Embedder stop.' },
    });
    expect(saved.interruptedBy).toBeUndefined();
    expect(saved.executions?.at(-1)?.outcome).toBe('cancelled');
  });

  it('save cancelled for a CancelledError thrown by the body without any signal', async ({
    stateDir,
    runs,
  }) => {
    const definition = defineWorkflow({
      name: 'scoped-cancel',
      version: '1',
      input: z.null(),
      output: z.null(),
      run: (): Promise<null> => Promise.reject(new CancelledError(null, new Error('stop'))),
    });
    await expect(runs.run(definition, options(stateDir))).rejects.toBeInstanceOf(WorkflowRunError);
    const saved = await readRun(options(stateDir));
    expect(saved.status).toBe('cancelled');
    expect(saved.interruptedBy).toBeUndefined();
  });
});

// Issue #956: the body may hide the stop behind an error of its own.
describe('a body that replaces the stop by its own error', () => {
  /** What the body does while the signal comes, and how it learns of the stop. */
  const hides = {
    'the refusal of its next step': async (ctx: WorkflowContext, stop: () => void) => {
      await ctx.step('first', { input: null, schema: z.null(), run: () => (stop(), null) });
      await ctx.step('second', { input: null, schema: z.null(), run: () => null });
    },
    'a step that the signal stopped': async (ctx: WorkflowContext, stop: () => void) => {
      await ctx.step('first', {
        input: null,
        schema: z.null(),
        run: async ({ signal }) => {
          stop();
          signal.throwIfAborted();
          await Promise.resolve();
          return null;
        },
      });
    },
    'the abort of ctx.signal': async (ctx: WorkflowContext, stop: () => void) => {
      const { signal } = ctx;
      stop();
      await Promise.resolve();
      signal.throwIfAborted();
    },
  };
  const cases = Object.entries(hides).flatMap(([what, body]) =>
    (
      [
        ['suspended', new RunInterruptedError('Shutting down.')],
        ['cancelled', new Error('Cancelled by the operator.')],
      ] as const
    ).flatMap(([status, reason]) =>
      [true, false].map((withCause) => ({ what, body, status, reason, withCause })),
    ),
  );
  it.for(cases)(
    'saves $status after $what (cause: $withCause)',
    async ({ body, status, reason, withCause }, { stateDir, runs }) => {
      let controller: AbortController | undefined = new AbortController();
      const definition = defineWorkflow({
        name: 'hides',
        version: '1',
        input: z.null(),
        output: z.string(),
        async run(ctx) {
          try {
            await body(ctx, () => controller?.abort(reason));
          } catch (cause) {
            throw new Error('it went wrong', withCause ? { cause } : undefined);
          }
          return 'done';
        },
      });
      const { signal } = controller;
      await expect(runs.run(definition, { ...options(stateDir), signal })).rejects.toMatchObject({
        name: 'WorkflowRunError',
        message: reason.message,
      });
      const saved = await readRun(options(stateDir));
      expect(saved.status).toBe(status);
      if (status === 'suspended') {
        expect(saved).toMatchObject({
          error: null,
          rootCause: null,
          interruptedBy: { reason: 'Shutting down.' },
        });
        expect(saved.nextWakeAt).toBeLessThanOrEqual(Date.now());
      } else
        expect(saved).toMatchObject({
          error: reason.message,
          rootCause: { stepId: null, error: reason.message },
        });
      controller = undefined;
      expect(await runs.run(definition, { ...options(stateDir), resume: true })).toMatchObject({
        status: 'completed',
        output: 'done',
      });
    },
  );

  it.for(cases.filter(({ withCause }) => !withCause))(
    'cancels an onError return child in a $status run after $what',
    async ({ body, status, reason }, { stateDir, runs }) => {
      const controller = new AbortController();
      const child = defineWorkflow({
        name: 'child',
        version: '1',
        input: z.null(),
        output: z.string(),
        run: async (ctx) => {
          await body(ctx, () => {
            controller.abort(reason);
          }).catch(() => {
            throw new Error('it went wrong');
          });
          return 'done';
        },
      });
      const root = defineWorkflow({
        name: 'root',
        version: '1',
        input: z.null(),
        output: z.json(),
        children: [child],
        run: (ctx) => ctx.workflow('child', child, null, { onError: 'return' }) as never,
      });
      const { signal } = controller;
      await expect(runs.run(root, { ...options(stateDir), signal })).rejects.toThrow(
        reason.message,
      );
      const saved = await readRun(options(stateDir));
      expect(saved.status).toBe(status);
      expect(saved.children?.['child']).toMatchObject({
        status: 'cancelled',
        error: 'Workflow cancelled.',
      });
      expect(saved.children?.['child']).not.toHaveProperty('settled');
    },
  );

  it.for([
    [
      'a step had failed by itself, although the signal then stopped another one',
      async (ctx: WorkflowContext, stop: () => void) => {
        const failure: unknown = await ctx
          .step('own', {
            input: null,
            schema: z.null(),
            run: () => Promise.reject(new Error('own failure')),
          })
          .catch((error: unknown) => error);
        await hides['a step that the signal stopped'](ctx, stop).catch(() => undefined);
        throw failure;
      },
      { error: 'own failure', rootCause: { stepId: 'own' } },
    ],
    [
      'its own error came when nothing was left out',
      async (ctx: WorkflowContext, stop: () => void) => {
        await ctx.step('last', { input: null, schema: z.null(), run: () => (stop(), null) });
        throw new Error('bad plan');
      },
      { error: 'bad plan', rootCause: { stepId: null } },
    ],
  ] as const)('saves failed when %s', async ([, body, expected], { stateDir, runs }) => {
    const controller = new AbortController();
    const definition = defineWorkflow({
      name: 'fails',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        await body(ctx, () => {
          controller.abort(new RunInterruptedError());
        });
        return null;
      },
    });
    await expect(
      runs.run(definition, { ...options(stateDir), signal: controller.signal }),
    ).rejects.toBeInstanceOf(WorkflowRunError);
    const saved = await readRun(options(stateDir));
    expect(saved).toMatchObject({ status: 'failed', ...expected });
    expect(saved.interruptedBy).toBeUndefined();
  });
});
