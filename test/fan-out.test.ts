import { ReplaySkippedError, RunInterruptedError, WorkflowRunError } from '../src/index.js';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';

import { describe, expect, expectTypeOf, vi } from 'vitest';
import {
  CancelledError,
  CheckpointError,
  FanOutError,
  defineWorkflow,
  checkResume,
  readRun,
  writeAnswer,
  z,
  type FanOutFailure,
  type MapStepError,
  type RunRecord,
  type Settled,
  type WorkflowContext,
  type WorkflowEvent,
} from '../src/index.js';
import { validateRunRecord } from '../src/workflow/runtime/record.js';
import { FailureOrigins } from '../src/workflow/runtime/fan-out.js';
import { ConfigurationError } from '../src/workflow/runtime/configuration-error.js';
import { errorKind, rootCauseKind } from '../src/workflow/runtime/step-error.js';
import { unclaimedItemWork } from '../src/workflow/runtime/settled-outcome.js';
import { EventLineMemory, formatEventLine } from '../src/workflow/loader/events.js';
import type { EventLine } from '../src/workflow/loader/event-line.js';
import { it } from './setup/state-dir.js';

const options = (stateDir: string) => ({ stateDir, runId: 'fanout', input: null });
const workflow = (run: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({ name: 'fanout', version: '1', input: z.null(), output: z.unknown(), run });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.for(['drain', 'cancelSiblings', 'return'] as const)(
  'recovers outside a %s map without aborting the run signal',
  async (policy, { stateDir, runs }) => {
    const result = await runs.run(
      workflow(async (ctx) => {
        const runSignal = ctx.signal;
        try {
          const mapper = async (index: number) => {
            expect(ctx.signal).not.toBe(runSignal);
            return ctx.step('item', {
              input: index,
              schema: z.number(),
              run() {
                throw new Error('item failed');
              },
            });
          };
          if (policy === 'return')
            await ctx.map('items', [0], { concurrency: 1, onError: 'return' }, mapper);
          else
            await ctx.map(
              'items',
              [0],
              { concurrency: 1, cancelSiblings: policy === 'cancelSiblings' },
              mapper,
            );
        } catch (error) {
          expect(error).toBeInstanceOf(FanOutError);
        }
        expect(ctx.signal).toBe(runSignal);
        expect(ctx.signal.aborted).toBe(false);
        return ctx.step('after', { input: null, schema: z.string(), run: () => 'continued' });
      }),
      options(stateDir),
    );
    expect(result.output).toBe('continued');
    expect(result.rootCause).toBeNull();
  },
);

it('drains by default, stops scheduling promptly, and replays finished siblings on resume', async ({
  stateDir,
  runs,
}) => {
  let broken = true;
  const started = deferred();
  const failed = deferred();
  const work = vi.fn(async (index: number, signal: AbortSignal) => {
    if (index === 0 && broken) {
      await started.promise;
      throw new Error('primary failed');
    }
    if (index === 1) {
      started.resolve();
      await failed.promise;
      await nextTurn();
    }
    expect(signal.aborted).toBe(false);
    return index;
  });
  const definition = workflow((ctx) =>
    ctx.map('item', [0, 1, 2, 3], { concurrency: 2 }, (index) =>
      ctx.step('run', {
        input: index,
        schema: z.number(),
        run: ({ signal }) => work(index, signal),
      }),
    ),
  );
  const error: unknown = await runs
    .run(definition, {
      ...options(stateDir),
      onEvent: (event) => {
        if (event.type === 'step.failed') failed.resolve();
      },
    })
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(WorkflowRunError);
  if (!(error instanceof WorkflowRunError)) throw error;
  expect(error.stepId).toBe('item/0/run');
  expect(error.cause).toBeInstanceOf(FanOutError);
  expect(error.cause).toMatchObject({
    policy: 'drain',
    failures: [{ index: 0, stepId: 'item/0/run' }],
    unscheduled: [2, 3],
  });
  const first = await readRun(options(stateDir));
  expect(first.steps['item/1/run']?.status).toBe('completed');
  expect(first.rootCause).toEqual({
    stepId: 'item/0/run',
    error: 'primary failed',
    errorKind: 'unknown',
    effect: 'step',
  });
  broken = false;
  expect((await runs.run(definition, { ...options(stateDir), resume: true })).output).toEqual([
    0, 1, 2, 3,
  ]);
  expect(work.mock.calls.map(([index]) => index)).toEqual([0, 1, 0, 2, 3]);
  expect((await readRun(options(stateDir))).rootCause).toBeNull();
});

it('limits cancelSiblings to its subtree and identifies cancelled siblings separately from the cause', async ({
  stateDir,
  runs,
}) => {
  const started = deferred();
  const rootFailure = new Error('A/0 failed');
  const result = await runs.run(
    workflow((ctx) =>
      ctx.map('branch', ['A', 'B'], { concurrency: 2, key: (branch) => branch }, async (branch) => {
        if (branch === 'B')
          return ctx.step('run', {
            input: null,
            schema: z.string(),
            run: async ({ signal }) => {
              await delay(20);
              expect(signal.aborted).toBe(false);
              return 'B survived';
            },
          });
        try {
          await ctx.map('inner', [0, 1], { concurrency: 2, cancelSiblings: true }, (index) =>
            ctx.step('run', {
              input: index,
              schema: z.string(),
              run: async ({ signal }) => {
                if (index === 0) {
                  await started.promise;
                  throw rootFailure;
                }
                started.resolve();
                await delay(5000, undefined, { signal });
                return 'unreachable';
              },
            }),
          );
        } catch (error) {
          expect(error).toBeInstanceOf(FanOutError);
          if (!(error instanceof FanOutError)) throw error;
          expect(error.policy).toBe('abort');
          expect(error.cause).toBe(rootFailure);
          expect(error.failures[1]?.error).toBeInstanceOf(CancelledError);
        }
        expect(ctx.signal.aborted).toBe(false);
        return 'A recovered';
      }),
    ),
    options(stateDir),
  );
  expect(result.output).toEqual(['A recovered', 'B survived']);
  expect(result.steps['branch/A/inner/0/run']).toMatchObject({
    status: 'failed',
    error: 'A/0 failed',
  });
  expect(result.steps['branch/A/inner/1/run']).toMatchObject({
    status: 'cancelled',
    cancelledBy: 'branch/A/inner/0/run',
    error: 'Map cancelled by step branch/A/inner/0/run.',
  });
  expect(result.steps['branch/B/run']?.status).toBe('completed');
});

it('keeps a validated result returned after scope abort and replays it on resume', async ({
  stateDir,
  runs,
}) => {
  let broken = true;
  const started = deferred();
  const late = vi.fn(async (signal: AbortSignal) => {
    started.resolve();
    if (broken && !signal.aborted)
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            resolve();
          },
          { once: true },
        );
      });
    if (broken) expect(signal.aborted).toBe(true);
    return 'saved despite abort';
  });
  const definition = workflow((ctx) =>
    ctx.map('items', [0, 1], { concurrency: 2, cancelSiblings: true }, async (index) => {
      if (index === 0)
        return ctx.step('failure', {
          input: null,
          schema: z.string(),
          run: async () => {
            await started.promise;
            if (broken) throw new Error('root failure');
            return 'healed';
          },
        });
      return ctx.step('late', {
        input: null,
        schema: z.string(),
        run: ({ signal }) => late(signal),
      });
    }),
  );
  await expect(runs.run(definition, options(stateDir))).rejects.toThrow('root failure');
  expect((await readRun(options(stateDir))).steps['items/1/late']).toMatchObject({
    status: 'completed',
    output: 'saved despite abort',
  });
  broken = false;
  expect((await runs.run(definition, { ...options(stateDir), resume: true })).output).toEqual([
    'healed',
    'saved despite abort',
  ]);
  expect(late).toHaveBeenCalledTimes(1);
});

it('drains Promise.all siblings without a signal and records the actual root cause', async ({
  stateDir,
  runs,
}) => {
  const started = deferred();
  const result = runs.run(
    workflow(async (ctx) => {
      await Promise.all([
        ctx.step('failure', {
          input: null,
          schema: z.null(),
          run: async () => {
            await started.promise;
            throw new Error('first cause');
          },
        }),
        ctx.step('writer', {
          input: null,
          schema: z.string(),
          run: async ({ signal }) => {
            started.resolve();
            await delay(20);
            expect(signal.aborted).toBe(false);
            return 'finished';
          },
        }),
      ]);
      return null;
    }),
    options(stateDir),
  );
  await expect(result).rejects.toThrow('first cause');
  expect(await readRun(options(stateDir))).toMatchObject({
    status: 'failed',
    rootCause: { stepId: 'failure', error: 'first cause', errorKind: 'unknown' },
    steps: { writer: { status: 'completed', output: 'finished' } },
  });
});

it('refuses new launches after a body rejection while started effects checkpoint', async ({
  stateDir,
  runs,
}) => {
  let broken = true;
  const started = deferred();
  const reported = deferred();
  const first = vi.fn(async () => {
    started.resolve();
    // Finish only after the failure has rejected the body and closed the workflow.
    await reported.promise;
    await nextTurn();
    return 'a';
  });
  const second = vi.fn(() => 'b');
  const definition = workflow(async (ctx) => {
    await Promise.all([
      ctx.map('items', [0], { concurrency: 1 }, async () => {
        await ctx.step('a', { input: null, schema: z.string(), run: first });
        return ctx.step('b', { input: null, schema: z.string(), run: second });
      }),
      ctx.step('failure', {
        input: null,
        schema: z.null(),
        run: async () => {
          await started.promise;
          if (broken) throw new Error('first cause');
          return null;
        },
      }),
    ]);
    return 'done';
  });
  await expect(
    runs.run(definition, {
      ...options(stateDir),
      onEvent(event) {
        if (event.type === 'step.failed' && event.stepId === 'failure') reported.resolve();
      },
    }),
  ).rejects.toThrow('first cause');
  const saved = await readRun(options(stateDir));
  expect(saved).toMatchObject({
    status: 'failed',
    rootCause: { stepId: 'failure', error: 'first cause', errorKind: 'unknown' },
    steps: { 'items/0/a': { status: 'completed', output: 'a' } },
  });
  // The closed workflow refused the active mapper's next launch, so it never started.
  expect(saved.steps['items/0/b']).toBeUndefined();
  expect(second).not.toHaveBeenCalled();
  broken = false;
  const resumed = await runs.run(definition, { ...options(stateDir), resume: true });
  expect(resumed.output).toBe('done');
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
});

it('journals all settled mapper outcomes, including body errors, and replays an identical array', async ({
  stateDir,
  runs,
}) => {
  let broken = true;
  const called: number[] = [];
  const tail = vi.fn(() => 'summary');
  const definition = workflow(async (ctx) => {
    const results = await ctx.map(
      'reviewers',
      [0, 1, 2],
      { concurrency: 2, onError: 'return' },
      async (index) => {
        called.push(index);
        if (index === 0 && broken) throw new Error('mapper body failed');
        return ctx.step('item', {
          input: index,
          schema: z.string(),
          run: () => {
            if (index === 1 && broken) throw new Error('effect failed');
            return 'success';
          },
        });
      },
    );
    expectTypeOf(results).toEqualTypeOf<Settled<string, MapStepError>[]>();
    const output = await ctx.step('summary', { input: results, schema: z.string(), run: tail });
    if (broken) throw new Error('tail failed');
    return output;
  });
  await expect(runs.run(definition, options(stateDir))).rejects.toThrow('tail failed');
  const before = (await readRun(options(stateDir))).maps?.['reviewers'];
  expect((await checkResume(definition, options(stateDir))).refinalizable).toBe(true);
  expect(before?.items.map((item) => item.outcome)).toEqual([
    {
      ok: false,
      error: { message: 'mapper body failed', kind: 'unknown', attempts: 1, stepId: null },
    },
    {
      ok: false,
      error: {
        message: 'effect failed',
        kind: 'unknown',
        attempts: 1,
        stepId: 'reviewers/1/item',
      },
    },
    { ok: true, value: 'success' },
  ]);
  broken = false;
  const result = await runs.run(definition, {
    ...options(stateDir),
    resume: true,
    policy: [{ match: 'reviewers/*/item', retry: { maxAttempts: 2 } }],
  });
  expect(result.output).toBe('summary');
  expect(result.maps?.['reviewers']).toEqual(before);
  expect(called).toEqual([0, 1, 2]);
  expect(tail).toHaveBeenCalledTimes(1);
  expect(result.policyWarnings).toEqual([]);
  expect(result.rootCause).toBeNull();
});

it('tracks and replays nested map journals and drains detached successful descendants before committing an item', async ({
  stateDir,
  runs,
}) => {
  let tail = true;
  const effect = vi.fn(async () => {
    await delay(10);
    return 'child';
  });
  const definition = workflow(async (ctx) => {
    const result = await ctx.map('outer', [0], { concurrency: 1, onError: 'return' }, () =>
      ctx.map('inner', [0], { concurrency: 1, onError: 'return' }, () => {
        void ctx.step('detached', { input: null, schema: z.string(), run: effect });
        return Promise.resolve('mapper');
      }),
    );
    if (tail) throw new Error('tail');
    return result;
  });
  await expect(runs.run(definition, options(stateDir))).rejects.toThrow('tail');
  const saved = await readRun(options(stateDir));
  expect(saved.maps?.['outer']?.items[0]).toMatchObject({
    status: 'completed',
    steps: ['outer/0/inner/0/detached'],
    maps: ['outer/0/inner'],
  });
  tail = false;
  await runs.run(definition, { ...options(stateDir), resume: true });
  expect(effect).toHaveBeenCalledTimes(1);
});

it.for([false, true])(
  'resumes an interrupted return map without rerunning committed items (cancelSiblings: %s)',
  async (cancelSiblings, { stateDir, runs }) => {
    const controller = new AbortController();
    const entered = deferred();
    let broken = true;
    const called: number[] = [];
    const definition = workflow((ctx) =>
      ctx.map(
        'items',
        [0, 1],
        { concurrency: 1, onError: 'return', cancelSiblings },
        async (index) => {
          called.push(index);
          return ctx.step('item', {
            input: index,
            schema: z.number(),
            run: async ({ signal }) => {
              if (index === 1 && broken) {
                entered.resolve();
                await delay(10_000, undefined, { signal });
              }
              return index;
            },
          });
        },
      ),
    );
    const pending = runs.run(definition, { ...options(stateDir), signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow('Workflow interrupted.');
    await Promise.race([entered.promise, rejected]);
    controller.abort(new Error('Workflow interrupted.'));
    await rejected;
    const first = await readRun(options(stateDir));
    expect(first).toMatchObject({
      status: 'cancelled',
      rootCause: { stepId: null, error: 'Workflow interrupted.', errorKind: null },
      steps: { 'items/1/item': { status: 'cancelled', cancelledBy: null } },
    });
    expect(first.maps?.['items']?.items.map((item) => item.status)).toEqual([
      'completed',
      'running',
    ]);
    broken = false;
    expect((await runs.run(definition, { ...options(stateDir), resume: true })).output).toEqual([
      { ok: true, value: 0 },
      { ok: true, value: 1 },
    ]);
    expect(called).toEqual([0, 1, 1]);
  },
);

it('retains completed work from a signal-ignoring callback after a run interrupt', async ({
  stateDir,
  runs,
}) => {
  const controller = new AbortController();
  const started = deferred();
  const callback = vi.fn(async () => {
    started.resolve();
    await delay(10);
    return 'committed';
  });
  const definition = workflow((ctx) =>
    ctx.step('late', { input: null, schema: z.string(), run: callback }),
  );
  const pending = runs.run(definition, { ...options(stateDir), signal: controller.signal });
  const rejected = expect(pending).rejects.toThrow('Workflow interrupted.');
  await Promise.race([started.promise, rejected]);
  controller.abort(new Error('Workflow interrupted.'));
  await rejected;
  expect(await readRun(options(stateDir))).toMatchObject({
    status: 'cancelled',
    rootCause: { stepId: null, error: 'Workflow interrupted.', errorKind: null },
    steps: { late: { status: 'completed', output: 'committed' } },
  });
  expect((await runs.run(definition, { ...options(stateDir), resume: true })).output).toBe(
    'committed',
  );
  expect(callback).toHaveBeenCalledTimes(1);
});

it('does not cache an item that ignored a failed operation', async ({ stateDir, runs }) => {
  const definition = workflow((ctx) =>
    ctx.map('items', [0], { concurrency: 1, onError: 'return' }, () => {
      void ctx.step('ignored', {
        input: null,
        schema: z.null(),
        run: () => {
          throw new Error('ignored failure');
        },
      });
      return Promise.resolve('apparently successful');
    }),
  );
  for (const resume of [false, true])
    await expect(runs.run(definition, { ...options(stateDir), resume })).rejects.toThrow(
      'Unawaited workflow operation',
    );
  expect((await readRun(options(stateDir))).maps?.['items']?.items[0]?.status).toBe('running');
});

it.for([false, true])(
  'detects a skipped settled map before a later live step (strictReplay: %s)',
  async (strictReplay, { stateDir, runs }) => {
    let branch = true;
    let tail = true;
    const effect = vi.fn(() => 'published');
    const definition = workflow(async (ctx) => {
      // The mapper body owns its outcome; no leaf step records the map's path.
      if (branch)
        await ctx.map('reviews', [0, 1], { concurrency: 2, onError: 'return' }, (value) =>
          Promise.resolve(value * 2),
        );
      if (tail) throw new Error('tail');
      return ctx.step('publish', { input: null, schema: z.string(), run: effect });
    });
    await expect(runs.run(definition, options(stateDir))).rejects.toThrow('tail');
    expect((await readRun(options(stateDir))).maps?.['reviews']).toMatchObject({
      seq: 1,
      status: 'completed',
    });
    branch = false;
    tail = false;
    const warnings: { message?: string; skippedStepIds?: readonly string[] }[] = [];
    await expect(
      runs.run(definition, {
        ...options(stateDir),
        resume: true,
        strictReplay,
        onEvent(event) {
          if (event.type === 'replay.divergence') {
            expect(effect).not.toHaveBeenCalled();
            warnings.push(event);
          }
        },
      }),
    ).rejects.toThrow(strictReplay ? 'Replay divergence' : 'Replay skipped settled maps (reviews)');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.skippedStepIds).toEqual([]);
    expect(warnings[0]?.message).toContain('earlier committed settled maps (reviews)');
    const saved = await readRun(options(stateDir));
    expect(saved.replayWarnings).toEqual([warnings[0]?.message]);
    // Same source, different path: the hint blames a body-computed value, not a code change.
    for (const phrase of ['ctx.now', 'ctx.step', 'strictReplay: true'])
      expect(saved.recoveryHint).toContain(phrase);
    expect(saved.recoveryHint).not.toContain('accept-code-change');
    if (strictReplay) {
      expect(effect).not.toHaveBeenCalled();
      expect(saved.steps['publish']).toBeUndefined();
    } else {
      expect(effect).toHaveBeenCalledTimes(1);
      expect(saved.steps['publish']).toMatchObject({ status: 'completed', seq: 2 });
    }
  },
);

it('refuses an accepted resume that skips a settled map without changing the run', async ({
  stateDir,
  runs,
}) => {
  let branch = true;
  const definition = workflow(async (ctx) => {
    if (branch)
      await ctx.map('reviews', [0, 1], { concurrency: 2, onError: 'return' }, (value) =>
        Promise.resolve(value * 2),
      );
    return ctx.step('publish', { input: null, schema: z.string(), run: () => 'published' });
  });
  expect((await runs.run(definition, options(stateDir))).status).toBe('completed');
  const files = async (): Promise<Record<string, string>> => {
    const directory = join(stateDir, 'fanout');
    const names = (await readdir(directory, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
    return Object.fromEntries(
      await Promise.all(names.map(async (name) => [name, await readFile(name, 'utf8')] as const)),
    );
  };
  const before = { record: await readRun(options(stateDir)), files: await files() };
  branch = false;
  const rejected: unknown = await runs
    .run(definition, {
      ...options(stateDir),
      resume: true,
      fingerprint: 'code-2',
      acceptCodeChange: true,
    })
    .catch((error: unknown) => error);
  expect(rejected).toBeInstanceOf(ReplaySkippedError);
  expect(rejected).not.toBeInstanceOf(WorkflowRunError);
  expect(rejected).toMatchObject({ kind: 'maps', skipped: ['reviews'], healed: [] });
  expect((rejected as Error).cause).toBeInstanceOf(ReplaySkippedError);
  expect((rejected as Error).message).toContain(
    'Replay skipped settled maps (reviews); workflow control flow changed. The accepted replay was refused before run fanout was changed.',
  );
  const after = await readRun(options(stateDir));
  expect(after.status).toBe('completed');
  expect(after.workflow.fingerprint).toBe(before.record.workflow.fingerprint);
  expect(after.output).toEqual(before.record.output);
  expect(after.codeChanges).toEqual(before.record.codeChanges);
  expect(await files()).toEqual(before.files);
  // The saved outcome is still served to a plain resume.
  expect((await runs.run(definition, { ...options(stateDir), resume: true })).output).toBe(
    'published',
  );
});

it('keeps empty-map identity and path checks, and allows concurrency changes', async ({
  stateDir,
  runs,
}) => {
  let skip = false;
  let changed = false;
  let concurrency = 1;
  let tail = true;
  const mapper = (value: number) => Promise.resolve(value);
  const definition = workflow(async (ctx) => {
    if (!skip)
      await ctx.map('empty', changed ? [1] : [], { concurrency, onError: 'return' }, mapper);
    if (tail) throw new Error('tail');
    return 'done';
  });
  await expect(runs.run(definition, options(stateDir))).rejects.toThrow('tail');
  changed = true;
  await expect(runs.run(definition, { ...options(stateDir), resume: true })).rejects.toThrow(
    'Settled map empty changed after an item completed (changed: items, keys)',
  );
  changed = false;
  skip = true;
  tail = false;
  await expect(runs.run(definition, { ...options(stateDir), resume: true })).rejects.toThrow(
    'Replay skipped settled maps',
  );
  skip = false;
  concurrency = 5;
  expect((await runs.run(definition, { ...options(stateDir), resume: true })).output).toBe('done');
});

it('processes the settled-map snapshot when the caller mutates items during the initial save', async ({
  stateDir,
  runs,
}) => {
  const seen: unknown[] = [];
  const definition = workflow(async (ctx) => {
    const second = { n: 1 };
    const items = [{ n: 0 }, second];
    const pending = ctx.map('items', items, { concurrency: 2, onError: 'return' }, (item) => {
      seen.push(structuredClone(item));
      return Promise.resolve(item.n);
    });
    // The mapper cannot start until the initial journal checkpoint save resolves.
    items[0] = { n: 99 };
    second.n = 98;
    items.push({ n: 2 });
    return pending;
  });
  const result = await runs.run(definition, options(stateDir));
  expect(seen).toEqual([{ n: 0 }, { n: 1 }]);
  expect(result.output).toEqual([
    { ok: true, value: 0 },
    { ok: true, value: 1 },
  ]);
  const journal = (await readRun(options(stateDir))).maps?.['items'];
  expect(journal?.items.map((item) => item.status)).toEqual(['completed', 'completed']);
  expect(journal?.status).toBe('completed');
});

it('schedules only the elements present when an ordinary map starts', async ({
  stateDir,
  runs,
}) => {
  const seen: unknown[] = [];
  const first = { n: 0 };
  const definition = workflow(async (ctx) => {
    const items = [first];
    const pending = ctx.map('items', items, { concurrency: 1 }, async (item) => {
      await nextTurn();
      seen.push(item);
      return item.n;
    });
    items.push({ n: 1 });
    return pending;
  });
  const result = await runs.run(definition, options(stateDir));
  expect(result.output).toEqual([0]);
  expect(seen).toEqual([first]);
  expect(seen[0]).toBe(first);
});

it('rejects invalid or duplicate map identities and settings before invoking affected mappers', async ({
  stateDir,
  runs,
}) => {
  const mapper = vi.fn(() => Promise.resolve('value'));
  for (const [index, [id, settings, message]] of (
    [
      ['bad id', { concurrency: 1, onError: 'return' }, 'Invalid'],
      ['valid', { concurrency: 1, onError: 'return', version: '' }, 'Map version'],
      ['valid', { concurrency: 1, onError: 'ignore' }, "Map onError must be 'throw' or 'return'"],
      ['valid', { concurrency: 1, onError: 'drain' }, "Map onError must be 'throw' or 'return'"],
      ['valid', { concurrency: 1, onError: 'abort' }, "Map onError must be 'throw' or 'return'"],
      ['valid', { concurrency: 1, cancelSiblings: 'yes' }, 'Map cancelSiblings must be a boolean'],
      ['valid', { concurrency: 1, key: 'name' }, 'Map key must be a function'],
    ] as const
  ).entries()) {
    await expect(
      runs.run(
        workflow((ctx) => ctx.map(id, [0], settings as never, mapper)),
        { ...options(stateDir), runId: `invalid-${String(index)}` },
      ),
    ).rejects.toThrow(message);
  }
  expect(mapper).not.toHaveBeenCalled();
  await expect(
    runs.run(
      workflow(async (ctx) => {
        await ctx.map('duplicate', [], { concurrency: 1, onError: 'return' }, mapper);
        return ctx.map('duplicate', [0], { concurrency: 1, onError: 'return' }, mapper);
      }),
      options(stateDir),
    ),
  ).rejects.toThrow('Duplicate settled map ID');
  expect(mapper).not.toHaveBeenCalled();
});

it('rejects null nested map options as an authoring error instead of journaling it', async ({
  stateDir,
  runs,
}) => {
  const mapper = vi.fn(() => Promise.resolve('value'));
  await expect(
    runs.run(
      workflow((ctx) =>
        ctx.map('outer', [0], { concurrency: 1, onError: 'return' }, () =>
          ctx.map('inner', [0], null as never, mapper),
        ),
      ),
      options(stateDir),
    ),
  ).rejects.toThrow('Map options must be an object.');
  expect(mapper).not.toHaveBeenCalled();
  expect((await readRun(options(stateDir))).maps?.['outer']?.items[0]?.status).toBe('running');
});

it('does not convert nested validation errors into saved fallback values', async ({
  stateDir,
  runs,
}) => {
  await expect(
    runs.run(
      workflow((ctx) =>
        ctx.map('outer', [0], { concurrency: 1, onError: 'return' }, () =>
          ctx.map('inner', [0], { concurrency: 0 }, () => Promise.resolve(null)),
        ),
      ),
      options(stateDir),
    ),
  ).rejects.toThrow('positive integer');
  expect((await readRun(options(stateDir))).maps?.['outer']?.items[0]?.status).toBe('running');
});

it('rejects authoring failures wrapped by nested draining maps', async ({ stateDir, runs }) => {
  const definition = workflow((ctx) =>
    ctx.map('outer', [0], { concurrency: 1, onError: 'return' }, () =>
      ctx.map('inner', [0], { concurrency: 1 }, () =>
        ctx.step('invalid id', { input: null, schema: z.null(), run: () => null }),
      ),
    ),
  );
  await expect(runs.run(definition, options(stateDir))).rejects.toThrow('Invalid step ID');
  expect((await readRun(options(stateDir))).maps?.['outer']?.items[0]?.status).toBe('running');
});

it('rejects a missing harness inside a settled map instead of journaling it', async ({
  stateDir,
  runs,
}) => {
  const definition = workflow((ctx) =>
    ctx.map('items', [0], { concurrency: 1, onError: 'return' }, () =>
      ctx.claude.text('ask', { prompt: 'p' }),
    ),
  );
  await expect(runs.run(definition, options(stateDir))).rejects.toThrow(
    'No harness adapter configured',
  );
  const saved = await readRun(options(stateDir));
  expect(saved.maps?.['items']?.items[0]?.status).toBe('running');
  // The live attempt and the root cause agree with a refusal before an attempt (#514).
  expect(saved.steps['items/0/ask']?.attemptHistory?.at(-1)?.errorKind).toBe('configuration');
  expect(saved.rootCause).toMatchObject({ stepId: 'items/0/ask', errorKind: 'configuration' });
});

it('journals a domain error that reuses the CheckpointError class as a settled outcome', async ({
  stateDir,
  runs,
}) => {
  const definition = workflow((ctx) =>
    ctx.map('items', [0], { concurrency: 1, onError: 'return' }, () =>
      ctx.step('domain', {
        input: null,
        schema: z.null(),
        run() {
          throw new CheckpointError('save', 'domain', null);
        },
      }),
    ),
  );
  const result = await runs.run(definition, options(stateDir));
  expect(result.output).toEqual([
    {
      ok: false,
      error: { message: 'domain', kind: 'unknown', attempts: 1, stepId: 'items/0/domain' },
    },
  ]);
});

it.for([
  // A mapper that wraps the error in the settled map itself: the settled error is the attempt's.
  ['direct', 'timeout', true, { message: 'slow', kind: 'timeout' }],
  ['nested', 'timeout', false, { message: 'slow', kind: 'timeout' }],
  // Wrapped inside a nested map, only the message is the wrapper's (#599).
  ['nested', 'timeout', true, { message: 'wrapper', kind: 'timeout' }],
  // A callback's own AbortError, wrapped, is a failure of the item, not a cancellation by the map.
  ['direct', 'abort', true, { message: 'wrapper', kind: 'unknown' }],
  ['nested', 'abort', true, { message: 'wrapper', kind: 'unknown' }],
] as const)(
  'settles a %s %s failure (wrapped: %s) with the kind of its attempt',
  async ([shape, failure, wrap, expected], { stateDir, runs }) => {
    const step = async (ctx: WorkflowContext) => {
      try {
        return await ctx.step('run', {
          input: null,
          schema: z.null(),
          run() {
            const error = new Error('slow');
            if (failure === 'abort') error.name = 'AbortError';
            else Object.assign(error, { code: 'ETIMEDOUT' });
            throw error;
          },
        });
      } catch (error) {
        throw wrap ? new Error('wrapper', { cause: error }) : error;
      }
    };
    let broken = true;
    const definition = workflow(async (ctx) => {
      const settled = await ctx.map('outer', [0], { concurrency: 1, onError: 'return' }, () =>
        shape === 'direct' ? step(ctx) : ctx.map('inner', [0], { concurrency: 1 }, () => step(ctx)),
      );
      if (broken) throw new Error('tail');
      return settled;
    });
    const stepId = shape === 'direct' ? 'outer/0/run' : 'outer/0/inner/0/run';
    await expect(runs.run(definition, options(stateDir))).rejects.toThrow('tail');
    const saved = await readRun(options(stateDir));
    expect(saved.steps[stepId]?.attemptHistory?.at(-1)?.errorKind).toBe(
      failure === 'abort' ? 'cancelled' : 'timeout',
    );
    broken = false;
    expect((await runs.run(definition, { ...options(stateDir), resume: true })).output).toEqual([
      { ok: false, error: { ...expected, attempts: 1, stepId } },
    ]);
  },
);

it.for([
  ['direct', false],
  ['nested', false],
  ['nested', true],
] as const)(
  "rejects on a callback's own AbortError in a %s step instead of settling it (cancelSiblings: %s, #878)",
  async ([shape, cancelSiblings], { stateDir, runs }) => {
    let broken = true;
    const mapped: number[] = [];
    const definition = workflow((ctx) =>
      ctx.map('outer', [0, 1], { concurrency: 1, onError: 'return', cancelSiblings }, (index) => {
        mapped.push(index);
        const step = () =>
          ctx.step('run', {
            input: null,
            schema: z.number(),
            run() {
              if (broken) throw Object.assign(new Error('stopped'), { name: 'AbortError' });
              return index;
            },
          });
        return shape === 'direct'
          ? step().then((value) => [value])
          : ctx.map('inner', [0], { concurrency: 1 }, step);
      }),
    );
    await expect(runs.run(definition, options(stateDir))).rejects.toThrow('stopped');
    const saved = await readRun(options(stateDir));
    const stepId = shape === 'direct' ? 'outer/0/run' : 'outer/0/inner/0/run';
    expect(saved.rootCause).toMatchObject({ stepId, errorKind: 'cancelled' });
    // Neither the item nor, in a cancelSiblings map, its sibling is saved as cancelled.
    expect(saved.maps?.['outer']?.items).toEqual([
      expect.objectContaining({ status: 'running', outcome: null }),
      expect.objectContaining({ status: 'running', outcome: null }),
    ]);
    broken = false;
    expect((await runs.run(definition, { ...options(stateDir), resume: true })).output).toEqual([
      { ok: true, value: [0] },
      { ok: true, value: [1] },
    ]);
    expect(mapped).toEqual([0, 0, 1]);
  },
);

it("replays the cancelled outcome that an older build saved for a callback's own AbortError", async ({
  stateDir,
  runs,
}) => {
  let broken = true;
  const mapper = vi.fn();
  const definition = workflow(async (ctx) => {
    const settled = await ctx.map('outer', [0], { concurrency: 1, onError: 'return' }, () => {
      mapper();
      return ctx.map('inner', [0], { concurrency: 1 }, () =>
        ctx.step('run', {
          input: null,
          schema: z.null(),
          run() {
            throw new Error('stopped');
          },
        }),
      );
    });
    if (broken) throw new Error('tail');
    return settled;
  });
  await expect(runs.run(definition, options(stateDir))).rejects.toThrow('tail');
  const outcome = {
    ok: false,
    error: { message: 'stopped', kind: 'cancelled', attempts: 1, stepId: 'outer/0/inner/0/run' },
  };
  const saved = await readRun(options(stateDir));
  Object.assign(saved.maps?.['outer']?.items[0] ?? {}, { outcome });
  await writeFile(join(stateDir, 'fanout', 'run.json'), JSON.stringify(saved));
  broken = false;
  expect((await runs.run(definition, { ...options(stateDir), resume: true })).output).toEqual([
    outcome,
  ]);
  expect(mapper).toHaveBeenCalledTimes(1);
});

it('rejects non-JSON mapper outputs instead of committing a fallback', async ({
  stateDir,
  runs,
}) => {
  const definition = workflow((ctx) =>
    ctx.map('items', [0], { concurrency: 1, onError: 'return' }, () => Promise.resolve(undefined)),
  );
  await expect(runs.run(definition, options(stateDir))).rejects.toThrow('JSON');
  expect((await readRun(options(stateDir))).maps?.['items']?.items[0]?.status).toBe('running');
});

it('forks into fresh map outcomes while reusing eligible source leaves', async ({
  stateDir,
  runs,
}) => {
  let broken = true;
  const body = vi.fn(() => {
    if (broken) throw new Error('body failed');
    return 'reconsidered';
  });
  const leaf = vi.fn(() => 'saved');
  const definition = workflow((ctx) =>
    ctx.map('items', [0, 1], { concurrency: 1, onError: 'return' }, async (index) =>
      index === 0 ? body() : ctx.step('leaf', { input: null, schema: z.string(), run: leaf }),
    ),
  );
  const original = await runs.run(definition, options(stateDir));
  broken = false;
  const result = await runs.run(definition, {
    ...options(stateDir),
    runId: 'fork',
    forkFrom: { runId: 'fanout' },
  });
  expect(result.output).toEqual([
    { ok: true, value: 'reconsidered' },
    { ok: true, value: 'saved' },
  ]);
  expect(body).toHaveBeenCalledTimes(2);
  expect(leaf).toHaveBeenCalledTimes(1);
  expect(result.steps['items/1/leaf']?.reusedFrom?.runId).toBe('fanout');
  expect(await readRun(options(stateDir))).toEqual(original);
});

it('records cancellation during retry backoff without overwriting the failed attempt', async ({
  stateDir,
  runs,
}) => {
  const failed = deferred();
  const retried = vi.fn(() => {
    throw new Error('transient failure');
  });
  const events: string[] = [];
  const definition = workflow((ctx) =>
    ctx.map('items', [0, 1], { concurrency: 2, cancelSiblings: true }, (index) =>
      index === 0
        ? ctx.step('primary', {
            input: null,
            schema: z.null(),
            run: async () => {
              await failed.promise;
              throw new Error('primary cause');
            },
          })
        : ctx.step('backoff', {
            input: null,
            schema: z.null(),
            retry: { maxAttempts: 3, delayMs: 5000 },
            run: retried,
          }),
    ),
  );
  await expect(
    runs.run(definition, {
      ...options(stateDir),
      onEvent(event) {
        events.push(`${event.type}:${event.stepId ?? ''}`);
        if (event.type === 'step.failed' && event.stepId === 'items/1/backoff') failed.resolve();
      },
    }),
  ).rejects.toThrow('primary cause');
  const record = await readRun(options(stateDir));
  expect(record.rootCause).toEqual({
    stepId: 'items/0/primary',
    error: 'primary cause',
    effect: 'step',
    errorKind: 'unknown',
  });
  expect(record.steps['items/1/backoff']).toMatchObject({
    status: 'cancelled',
    cancelledBy: 'items/0/primary',
    attempts: 1,
    error: 'Map cancelled by step items/0/primary.',
    attemptHistory: [{ status: 'failed', error: 'transient failure' }],
  });
  expect(events).toContain('step.cancelled:items/1/backoff');
  expect(retried).toHaveBeenCalledTimes(1);
});

it("records the root step's classified kind when a map failure surfaces through FanOutError", async ({
  stateDir,
  runs,
}) => {
  const slow = Object.assign(new Error('slow'), { code: 'ETIMEDOUT' });
  const definition = workflow((ctx) =>
    ctx.map('item', [0, 1], { concurrency: 2 }, (index) =>
      ctx.step('run', {
        input: index,
        schema: z.number(),
        retry: { maxAttempts: 1 },
        run: async () => {
          await delay(index * 20);
          throw slow;
        },
      }),
    ),
  );
  const error: unknown = await runs
    .run(definition, options(stateDir))
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkflowRunError);
  if (!(error instanceof WorkflowRunError)) throw error;
  expect(error.cause).toBeInstanceOf(FanOutError);
  const saved = await readRun(options(stateDir));
  // The effect label survives the FanOutError wrapper.
  expect(saved.rootCause).toEqual({
    stepId: 'item/0/run',
    error: 'slow',
    errorKind: 'timeout',
    effect: 'step',
  });
  expect(saved.steps['item/0/run']?.attemptHistory?.at(-1)?.errorKind).toBe('timeout');
});

it("records the leaf's classified kind when a nested map failure surfaces through FanOutError", async ({
  stateDir,
  runs,
}) => {
  const events: WorkflowEvent[] = [];
  const definition = workflow((ctx) =>
    ctx.map('outer', [0], { concurrency: 1 }, () =>
      ctx.map('inner', [0, 1], { concurrency: 2 }, (index) =>
        ctx.step('run', {
          input: index,
          schema: z.number(),
          retry: { maxAttempts: 1 },
          run: async () => {
            await delay(index * 20);
            throw Object.assign(new Error('slow'), { code: 'ETIMEDOUT' });
          },
        }),
      ),
    ),
  );
  const error: unknown = await runs
    .run(definition, {
      ...options(stateDir),
      onEvent: (event) => {
        events.push(event);
      },
    })
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkflowRunError);
  if (!(error instanceof WorkflowRunError)) throw error;
  expect(error.cause).toBeInstanceOf(FanOutError);
  const saved = await readRun(options(stateDir));
  // The kind is the leaf's, not the inner map's FanOutError (#476).
  expect(saved.rootCause).toEqual({
    stepId: 'outer/0/inner/0/run',
    error: 'slow',
    errorKind: 'timeout',
    effect: 'step',
  });
  expect(saved.steps['outer/0/inner/0/run']?.attemptHistory?.at(-1)?.errorKind).toBe('timeout');
  const failed = events.filter((event) => event.type === 'run.failed');
  expect(failed).toMatchObject([{ stepId: 'outer/0/inner/0/run', errorKind: 'timeout' }]);
  const memory = new EventLineMemory();
  const lines = events
    .map((event) => formatEventLine(event, memory))
    .filter((line): line is string => line !== null)
    .map((line) => JSON.parse(line) as EventLine);
  expect(lines.filter((line) => line.ev === 'run.failed')).toMatchObject([
    { step: 'outer/0/inner/0/run', errorKind: 'timeout', retryable: true },
  ]);
});

it('saves a run interrupted inside a nested map as cancelled, as it does for a single map', async ({
  stateDir,
  runs,
}) => {
  const controller = new AbortController();
  let started = 0;
  const definition = workflow((ctx) =>
    ctx.map('outer', [0], { concurrency: 1 }, () =>
      ctx.map('inner', [0, 1], { concurrency: 2 }, (index) =>
        ctx.step('run', {
          input: index,
          schema: z.number(),
          run: ({ signal }) =>
            new Promise<number>((_, reject) => {
              signal.addEventListener('abort', () => {
                reject(signal.reason as Error);
              });
              if (++started === 2) controller.abort(new Error('stop'));
            }),
        }),
      ),
    ),
  );
  const error: unknown = await runs
    .run(definition, {
      ...options(stateDir),
      signal: controller.signal,
    })
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkflowRunError);
  const saved = await readRun(options(stateDir));
  // The interruption check now sees the leaf's cancellation through the inner FanOutError (#476);
  // before, the run was saved as failed with "Workflow cancelled." as its root cause.
  expect(saved.status).toBe('cancelled');
  expect(saved.rootCause).toEqual({ stepId: null, error: 'stop', errorKind: null, effect: null });
});

it("fails, not suspends, a run whose sibling nested map only saw the interruption of another's real failure", async ({
  stateDir,
  runs,
}) => {
  const controller = new AbortController();
  const definition = workflow((ctx) =>
    ctx.map('outer', [0, 1], { concurrency: 2 }, (outer) =>
      ctx.map('inner', outer === 0 ? [0] : [0, 1], { concurrency: 2 }, (inner) =>
        ctx.step('run', {
          input: inner,
          schema: z.number(),
          retry: { maxAttempts: 1 },
          run: ({ signal }) => {
            if (outer === 1 && inner === 0) {
              // Interrupt the run while outer/1's inner map drains after this timeout.
              setTimeout(() => {
                controller.abort(new RunInterruptedError('Worker shutting down.'));
              }, 20);
              throw Object.assign(new Error('slow'), { code: 'ETIMEDOUT' });
            }
            return new Promise<number>((_, reject) => {
              signal.addEventListener('abort', () => {
                // outer/0's map settles first with only a cancellation, so the outer map's first
                // failure is the cancellation-only nested fan-out.
                const settle = () => {
                  reject(signal.reason as Error);
                };
                if (outer === 0) settle();
                else setTimeout(settle, 20);
              });
            });
          },
        }),
      ),
    ),
  );
  const error: unknown = await runs
    .run(definition, {
      ...options(stateDir),
      signal: controller.signal,
    })
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkflowRunError);
  if (!(error instanceof WorkflowRunError)) throw error;
  expect(error.cause).toBeInstanceOf(FanOutError);
  if (!(error.cause instanceof FanOutError)) throw error.cause;
  expect(error.cause.failures.map((failure) => failure.index)).toEqual([0, 1]);
  const saved = await readRun(options(stateDir));
  expect(saved.status).toBe('failed');
  expect(saved.rootCause).toEqual({
    stepId: 'outer/1/inner/0/run',
    error: 'slow',
    errorKind: 'timeout',
    effect: 'step',
  });
});

// An error the runtime classifies as cancelled, though it is not a CancelledError.
const abortErrors: [string, () => Error][] = [
  ['named AbortError', () => Object.assign(new Error('aborted'), { name: 'AbortError' })],
  ['coded ABORT_ERR', () => Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })],
];

it.for(abortErrors)(
  "fails, not suspends, an interrupted run whose first nested leaf threw a %s before another's real failure",
  async ([, abortError], { stateDir, runs }) => {
    const controller = new AbortController();
    const definition = workflow((ctx) =>
      ctx.map('outer', [0], { concurrency: 1 }, () =>
        ctx.map('inner', [0, 1, 2], { concurrency: 3 }, (index) =>
          ctx.step('run', {
            input: index,
            schema: z.number(),
            retry: { maxAttempts: 1 },
            run: ({ signal }) => {
              if (index === 0) throw abortError();
              if (index === 1) {
                // Interrupt the run while the inner map drains after this timeout.
                setTimeout(() => {
                  controller.abort(new RunInterruptedError('Worker shutting down.'));
                }, 20);
                throw Object.assign(new Error('slow'), { code: 'ETIMEDOUT' });
              }
              return new Promise<number>((_, reject) => {
                signal.addEventListener('abort', () => {
                  reject(signal.reason as Error);
                });
              });
            },
          }),
        ),
      ),
    );
    const error: unknown = await runs
      .run(definition, {
        ...options(stateDir),
        signal: controller.signal,
      })
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(WorkflowRunError);
    const saved = await readRun(options(stateDir));
    // The root-cause search passes over the leaf the runner classifies as cancelled, so the
    // interruption check sees the real failure and does not leave a failed run resumable.
    expect(saved.status).toBe('failed');
    expect(saved.rootCause).toEqual({
      stepId: 'outer/0/inner/1/run',
      error: 'slow',
      errorKind: 'timeout',
      effect: 'step',
    });
  },
);

it("settles a return-mode item whose body threw a nested map's failure with the leaf's kind", async ({
  stateDir,
  runs,
}) => {
  const definition = workflow((ctx) =>
    ctx.map('outer', [0], { concurrency: 1, onError: 'return' }, () =>
      ctx.map('inner', [0], { concurrency: 1 }, () =>
        ctx.step('run', {
          input: null,
          schema: z.number(),
          retry: { maxAttempts: 1 },
          run: () => {
            throw Object.assign(new Error('slow'), { code: 'ETIMEDOUT' });
          },
        }),
      ),
    ),
  );
  const result = await runs.run(definition, options(stateDir));
  // The item settles with the leaf's kind, not the inner map's FanOutError's unknown (#476).
  const settled = {
    ok: false,
    error: { message: 'slow', kind: 'timeout', attempts: 1, stepId: 'outer/0/inner/0/run' },
  };
  expect(result.output).toEqual([settled]);
  const saved = await readRun(options(stateDir));
  expect(saved.maps?.['outer']?.items[0]?.outcome).toEqual(settled);
});

it('records a null kind for a failure of the workflow body itself', async ({ stateDir, runs }) => {
  const error: unknown = await runs
    .run(
      workflow(() => Promise.reject(new Error('body bug'))),
      options(stateDir),
    )
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkflowRunError);
  const saved = await readRun(options(stateDir));
  expect(saved.rootCause).toEqual({
    stepId: null,
    error: 'body bug',
    errorKind: null,
    effect: null,
  });
});

const cancelledBy = (stepId: string | null, attempts: number, by: string | null) => ({
  ok: false,
  error: {
    message: by === null ? 'Map cancelled.' : `Map cancelled by step ${by}.`,
    kind: 'cancelled',
    attempts,
    stepId,
  },
});

it('returns cancelled entries for return + cancelSiblings while work outside the map completes', async ({
  stateDir,
  runs,
}) => {
  const started = deferred();
  const cancelled = deferred();
  const calls: number[] = [];
  const outside: boolean[] = [];
  let runSignal: AbortSignal | undefined;
  const definition = workflow(async (ctx) => {
    runSignal = ctx.signal;
    const [results] = await Promise.all([
      ctx.map(
        'x',
        [0, 1, 2, 3],
        { concurrency: 2, onError: 'return', cancelSiblings: true },
        async (index) => {
          calls.push(index);
          if (index === 0) {
            await started.promise;
            return ctx.step('fail', {
              input: null,
              schema: z.string(),
              run() {
                throw new Error('item 0 failed');
              },
            });
          }
          return ctx.step('slow', {
            input: index,
            schema: z.string(),
            run: ({ signal }) => {
              started.resolve();
              return new Promise<string>((_resolve, reject) => {
                signal.addEventListener(
                  'abort',
                  () => {
                    reject(signal.reason as Error);
                  },
                  { once: true },
                );
              });
            },
          });
        },
      ),
      ctx.map('other', [0, 1], { concurrency: 2 }, (index) =>
        ctx.step('ok', { input: index, schema: z.number(), run: () => index }),
      ),
      ctx.step('outside', {
        input: null,
        schema: z.string(),
        run: async ({ signal }) => {
          // Still running when the map's own controller aborts.
          await cancelled.promise;
          outside.push(signal.aborted);
          return 'outside done';
        },
      }),
    ]);
    expectTypeOf(results).toEqualTypeOf<Settled<string, MapStepError>[]>();
    expect(ctx.signal.aborted).toBe(false);
    await ctx.ask('gate', { prompt: 'Continue?', schema: z.boolean() });
    return results;
  });
  const expected = [
    {
      ok: false,
      error: { message: 'item 0 failed', kind: 'unknown', attempts: 1, stepId: 'x/0/fail' },
    },
    // A started sibling keeps its own cancelled leaf, never the initiating error or step.
    cancelledBy('x/1/slow', 1, 'x/0/fail'),
    cancelledBy(null, 0, 'x/0/fail'),
    cancelledBy(null, 0, 'x/0/fail'),
  ];
  const first = await runs.run(definition, {
    ...options(stateDir),
    onEvent(event) {
      if (event.type === 'step.cancelled' && event.stepId === 'x/1/slow') cancelled.resolve();
    },
  });
  expect(first.status).toBe('suspended');
  expect(first.rootCause).toBeNull();
  expect(runSignal?.aborted).toBe(false);
  expect(outside).toEqual([false]);
  expect(first.steps['outside']).toMatchObject({ status: 'completed', output: 'outside done' });
  expect(first.steps['other/0/ok']?.status).toBe('completed');
  expect(first.steps['other/1/ok']?.status).toBe('completed');
  expect(first.steps['x/1/slow']).toMatchObject({ status: 'cancelled', cancelledBy: 'x/0/fail' });
  expect(calls).toEqual([0, 1]);
  const journal = first.maps?.['x'];
  expect(journal?.status).toBe('completed');
  expect(journal?.items.map((item) => item.outcome)).toEqual(expected);
  expect(journal?.items.map((item) => item.steps)).toEqual([['x/0/fail'], ['x/1/slow'], [], []]);
  // The journal holds cancellation only as this map's own unstarted or cancelled-leaf outcome.
  const saved = await readRun(options(stateDir));
  expect(() => {
    validateRunRecord(saved);
  }).not.toThrow();
  const forged = structuredClone(saved);
  const unstarted = forged.maps?.['x']?.items[2]?.outcome;
  if (unstarted?.ok !== false) throw new Error('missing fixture');
  Object.assign(unstarted.error, { stepId: 'x/2/slow' });
  expect(() => {
    validateRunRecord(forged);
  }).toThrow('Invalid settled map journal');
  await writeAnswer({ ...options(stateDir), stepId: 'gate', value: true });
  const resumed = await runs.run(definition, { ...options(stateDir), resume: true });
  expect(resumed.status).toBe('completed');
  expect(resumed.rootCause).toBeNull();
  expect(resumed.output).toEqual(expected);
  expect(calls).toEqual([0, 1]);
});

it('commits a sibling that resolves after its own map cancelled it and never blames the initiator', async ({
  stateDir,
  runs,
}) => {
  const late = deferred();
  const waiting = deferred();
  const definition = workflow((ctx) =>
    ctx.map(
      'x',
      [0, 1, 2, 3],
      { concurrency: 3, onError: 'return', cancelSiblings: true },
      async (index) => {
        if (index === 0) {
          await Promise.all([late.promise, waiting.promise]);
          return ctx.step('fail', {
            input: null,
            schema: z.string(),
            run() {
              throw new Error('item 0 failed');
            },
          });
        }
        if (index === 2) {
          // Rejects with the map's own reason, which no leaf remembers; its cause chain leads to
          // the initiating failure, which must not become this item's error.
          const signal = ctx.signal;
          await new Promise<void>((resolve) => {
            signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
            waiting.resolve();
          });
          signal.throwIfAborted();
        }
        return ctx.step('late', {
          input: index,
          schema: z.string(),
          run: async ({ signal }) => {
            late.resolve();
            await new Promise<void>((resolve) => {
              signal.addEventListener(
                'abort',
                () => {
                  resolve();
                },
                { once: true },
              );
            });
            return 'kept';
          },
        });
      },
    ),
  );
  const result = await runs.run(definition, options(stateDir));
  expect(result.status).toBe('completed');
  expect(result.output).toEqual([
    {
      ok: false,
      error: { message: 'item 0 failed', kind: 'unknown', attempts: 1, stepId: 'x/0/fail' },
    },
    { ok: true, value: 'kept' },
    cancelledBy(null, 1, 'x/0/fail'),
    cancelledBy(null, 0, 'x/0/fail'),
  ]);
  expect(result.steps['x/1/late']).toMatchObject({ status: 'completed', output: 'kept' });
});

it('cancels siblings in throw mode with policy abort and reports unscheduled indexes', async ({
  stateDir,
  runs,
}) => {
  const started = deferred();
  const later = vi.fn(() => Promise.resolve('never'));
  const definition = workflow((ctx) =>
    ctx.map('x', [0, 1, 2, 3], { concurrency: 2, cancelSiblings: true }, async (index) => {
      if (index === 0) {
        await started.promise;
        throw new Error('first failed');
      }
      if (index > 1) return later();
      return ctx.step('slow', {
        input: null,
        schema: z.string(),
        run: async ({ signal }) => {
          started.resolve();
          await delay(10_000, undefined, { signal });
          return 'unreachable';
        },
      });
    }),
  );
  const error: unknown = await runs
    .run(definition, options(stateDir))
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(WorkflowRunError);
  if (!(error instanceof WorkflowRunError)) throw error;
  expect(error.cause).toBeInstanceOf(FanOutError);
  if (!(error.cause instanceof FanOutError)) throw error;
  expect(error.cause.policy).toBe('abort');
  expect(error.cause.failures.map((failure) => failure.index)).toEqual([0, 1]);
  expect(error.cause.failures[1]?.error).toBeInstanceOf(CancelledError);
  expect(error.cause.unscheduled).toEqual([2, 3]);
  expect(later).not.toHaveBeenCalled();
  expect((await readRun(options(stateDir))).steps['x/1/slow']?.status).toBe('cancelled');
});

it.for(['drain', 'abort'])(
  "rejects onError '%s' at runtime, naming 'throw', 'return' and cancelSiblings",
  async (onError, { stateDir, runs }) => {
    const mapper = vi.fn(() => Promise.resolve(null));
    const error: unknown = await runs
      .run(
        workflow((ctx) => ctx.map('items', [0], { concurrency: 1, onError } as never, mapper)),
        options(stateDir),
      )
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : '';
    expect(message).toMatch(/'throw'/);
    expect(message).toMatch(/'return'/);
    expect(message).toMatch(/cancelSiblings/);
    expect(mapper).not.toHaveBeenCalled();
  },
);

it('rejects a positional call made at runtime with the removal message', async ({
  stateDir,
  runs,
}) => {
  const mapper = vi.fn(() => Promise.resolve(null));
  await expect(
    runs.run(
      workflow((ctx) => ctx.map([0] as never, 1 as never, mapper as never, undefined as never)),
      options(stateDir),
    ),
  ).rejects.toThrow('ctx.map(id, items, { concurrency }, mapper)');
  expect(mapper).not.toHaveBeenCalled();
});

it("journals 'settle' and 'return' identically, so a 'settle' journal replays after the edit", async ({
  stateDir,
  runs,
}) => {
  const called = vi.fn();
  const definition = (onError: 'return') =>
    workflow(async (ctx) => {
      const results = await ctx.map('items', [0, 1], { concurrency: 2, onError }, (index) => {
        called(index);
        return ctx.step('leaf', {
          input: index,
          schema: z.number(),
          run() {
            if (index === 1) throw new Error('leaf failed');
            return index;
          },
        });
      });
      await ctx.ask('gate', { prompt: 'Continue?', schema: z.boolean() });
      return results;
    });
  const settle = definition('settle' as never);
  const run = (runId: string, workflowDefinition = settle, extra = {}) =>
    runs.run(workflowDefinition, { ...options(stateDir), runId, fingerprint: 'settle', ...extra });
  const settled = await run('settle');
  const returned = await run('return', definition('return'));
  expect(settled.status).toBe('suspended');
  expect(returned.status).toBe('suspended');
  expect(returned.maps?.['items']?.fingerprint).toBe(settled.maps?.['items']?.fingerprint);
  expect(returned.maps?.['items']?.components).toEqual(settled.maps?.['items']?.components);
  expect(returned.maps?.['items']?.items).toEqual(settled.maps?.['items']?.items);
  for (const id of ['items/0/leaf', 'items/1/leaf']) {
    expect(returned.steps[id]?.fingerprint).toBe(settled.steps[id]?.fingerprint);
    expect(returned.steps[id]?.identity).toEqual(settled.steps[id]?.identity);
  }
  const expected = [
    { ok: true, value: 0 },
    {
      ok: false,
      error: { message: 'leaf failed', kind: 'unknown', attempts: 1, stepId: 'items/1/leaf' },
    },
  ];
  expect(settled.maps?.['items']?.items.map((item) => item.outcome)).toEqual(expected);
  called.mockClear();
  // Unchanged source: the 'settle' journal replays and the run parks on its question again.
  expect((await run('settle', settle, { resume: true })).status).toBe('suspended');
  await writeAnswer({ ...options(stateDir), runId: 'settle', stepId: 'gate', value: true });
  // Edited source: 'return' with a new source fingerprint still reuses the committed items.
  const edited = await run('settle', definition('return'), {
    resume: true,
    fingerprint: 'return',
    acceptCodeChange: true,
  });
  expect(edited.status).toBe('completed');
  expect(edited.output).toEqual(expected);
  expect(called).not.toHaveBeenCalled();
});

it.for([
  ['the mapper body', null],
  // Saved as `cancelled`, this failure would not be seen as the one that cancelled the rest (#878).
  ["a mapper that wrapped a step's own AbortError", 'x/0/stop'],
] as const)(
  'aborts a resumed return + cancelSiblings map before scheduling after a committed failure of %s',
  async ([, stepId], { stateDir, runs }) => {
    const interrupt = new AbortController();
    let first = true;
    const calls: number[] = [];
    const definition = workflow((ctx) =>
      ctx.map(
        'x',
        [0, 1],
        { concurrency: 2, onError: 'return', cancelSiblings: true },
        async (index) => {
          calls.push(index);
          if (index === 0) {
            const stopped = Object.assign(new Error('stopped'), { name: 'AbortError' });
            const cause: unknown =
              stepId === null
                ? undefined
                : await ctx
                    .step('stop', {
                      input: null,
                      schema: z.null(),
                      run: () => Promise.reject(stopped),
                    })
                    .catch((error: unknown) => error);
            throw new Error('item 0 failed', { cause });
          }
          // The map's own abort follows item 0's committed failure; then interrupt the run.
          await new Promise<void>((resolve) => {
            ctx.signal.addEventListener(
              'abort',
              () => {
                resolve();
              },
              { once: true },
            );
          });
          if (first) interrupt.abort(new Error('Workflow interrupted.'));
          // Ignore the cancellation and resolve: parent cancellation never journals the item.
          return 'late';
        },
      ),
    );
    await expect(
      runs.run(definition, { ...options(stateDir), signal: interrupt.signal }),
    ).rejects.toThrow('Workflow interrupted.');
    const interrupted = await readRun(options(stateDir));
    expect(interrupted.status).toBe('cancelled');
    expect(interrupted.maps?.['x']?.items.map((item) => item.status)).toEqual([
      'completed',
      'running',
    ]);
    expect(calls).toEqual([0, 1]);
    first = false;
    const resumed = await runs.run(definition, { ...options(stateDir), resume: true });
    expect(resumed.status).toBe('completed');
    expect(resumed.output).toEqual([
      { ok: false, error: { message: 'item 0 failed', kind: 'unknown', attempts: 1, stepId } },
      cancelledBy(null, 0, stepId),
    ]);
    expect(calls).toEqual([0, 1]);
  },
);

describe('completed work of an item that its map cancelled after an interruption (#919)', () => {
  const text = (ctx: WorkflowContext, id: string, run: () => string | Promise<string> = () => id) =>
    ctx.step(id, { input: null, schema: z.string(), run });
  /** A step that reports its start and then runs until its signal aborts. */
  const blocked = (ctx: WorkflowContext, started: () => void, aborted: () => void) =>
    ctx.step('blocked', {
      input: null,
      schema: z.string(),
      run: ({ signal }) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted();
            reject(signal.reason as Error);
          });
          started();
        }),
    });
  const fail = () => {
    throw new Error('item failed');
  };

  it('claims the steps, maps and child frames of an item that is not saved', async ({
    stateDir,
    runs,
  }) => {
    const child = defineWorkflow({
      name: 'child',
      version: '1',
      input: z.null(),
      output: z.string(),
      run: (ctx) => text(ctx, 'leaf'),
    });
    // A child ID this long is saved as a hash, without the prefix of its item.
    const long = 'k'.repeat(100);
    const interrupt = new AbortController();
    const started = deferred();
    const saved = deferred();
    const calls: string[] = [];
    const definition = defineWorkflow({
      name: 'fanout',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      children: [child],
      async run(ctx) {
        const results = await ctx.map(
          'x',
          ['fails', 'a', 'a/b'],
          { concurrency: 3, onError: 'return', cancelSiblings: true, key: (key) => key },
          async (key) => {
            calls.push(key);
            if (key === 'fails') {
              await Promise.all([started.promise, saved.promise]);
              return text(ctx, 'fail', fail);
            }
            await ctx.map('inner', [0], { concurrency: 1, onError: 'return' }, () =>
              text(ctx, 'deep'),
            );
            if (key === 'a/b') {
              // Its outcome is saved before the failure, which takes several saves of its own.
              saved.resolve();
              return key;
            }
            await text(ctx, 'first');
            await ctx.workflow('kid', child, null);
            await ctx.workflow(long, child, null);
            return blocked(ctx, started.resolve, () => {
              interrupt.abort(new Error('Workflow interrupted.'));
            });
          },
        );
        await ctx.ask('gate', { prompt: 'Continue?', schema: z.boolean() });
        return results;
      },
    });
    await expect(
      runs.run(definition, { ...options(stateDir), signal: interrupt.signal }),
    ).rejects.toThrow('Workflow interrupted.');
    const journal = (await readRun(options(stateDir))).maps?.['x'];
    expect(journal?.items.map((item) => item.status)).toEqual([
      'completed',
      'running',
      'completed',
    ]);

    const expected = [
      {
        ok: false,
        error: { message: 'item failed', kind: 'unknown', attempts: 1, stepId: 'x/fails/fail' },
      },
      // The item had started, so it does not have the zero attempts of one that never did.
      cancelledBy(null, 1, 'x/fails/fail'),
      { ok: true, value: 'a/b' },
    ];
    const resumed = await runs.run(definition, { ...options(stateDir), resume: true });
    expect(resumed.status).toBe('suspended');
    expect(resumed.maps?.['x']?.items.map((item) => item.outcome)).toEqual(expected);
    const hashed = Object.keys(resumed.children ?? {}).filter((id) => id.startsWith('child:'));
    expect(hashed).toHaveLength(1);
    expect(resumed.maps?.['x']?.items[1]).toMatchObject({
      steps: [`${String(hashed[0])}/leaf`, 'x/a/first', 'x/a/inner/0/deep', 'x/a/kid/leaf'],
      maps: ['x/a/inner'],
      children: [...hashed, 'x/a/kid'],
    });
    // The item of the longer key keeps its own map.
    expect(resumed.maps?.['x']?.items[2]?.maps).toEqual(['x/a/b/inner']);

    await writeAnswer({ ...options(stateDir), stepId: 'gate', value: true });
    const finished = await runs.run(definition, { ...options(stateDir), resume: true });
    expect(finished.output).toEqual(expected);
    expect(finished.warnings).toBeUndefined();
    expect(finished.steps['x/a/blocked']?.status).toBe('superseded');
    expect(calls).toEqual(['fails', 'a', 'a/b']);
  });

  it.for([
    { item: 'never starts again', concurrency: 1 },
    { item: 'is stopped before it reaches all of it', concurrency: 2 },
    { item: 'is stopped then, and returns a value', concurrency: 2, returns: true },
    { item: 'is stopped then, in a child frame with a hashed ID', concurrency: 2, child: true },
  ])(
    'claims it when the map fails only on the resume, and the item $item',
    async ({ concurrency, returns = false, child = false }, { stateDir, runs }) => {
      const interrupt = new AbortController();
      const [failing, stopped] = [deferred(), deferred()];
      const again = deferred();
      let resuming = false;
      const work = async (ctx: WorkflowContext) => {
        await text(ctx, 'first');
        if (resuming) {
          const { signal } = ctx;
          await new Promise((resolve) => {
            signal.addEventListener('abort', resolve);
            again.resolve();
          });
          if (returns) return 'stopped';
        }
        await ctx.map('inner', [0], { concurrency: 1, onError: 'return' }, () =>
          text(ctx, 'second'),
        );
        return blocked(ctx, stopped.resolve, () => undefined);
      };
      const worker = defineWorkflow({
        name: 'worker',
        version: '1',
        input: z.null(),
        output: z.string(),
        run: work,
      });
      const definition = defineWorkflow({
        name: 'fanout',
        version: '1',
        input: z.null(),
        output: z.unknown(),
        children: [worker],
        run: (ctx) =>
          ctx.map(
            'x',
            [0, 1],
            { concurrency: resuming ? concurrency : 2, onError: 'return', cancelSiblings: true },
            async (index) => {
              if (index === 1)
                return child ? ctx.workflow('k'.repeat(100), worker, null) : work(ctx);
              if (!resuming) return blocked(ctx, failing.resolve, () => undefined);
              if (concurrency === 2) await again.promise;
              throw new Error('item failed');
            },
          ),
      });
      const pending = runs.run(definition, { ...options(stateDir), signal: interrupt.signal });
      const rejected = expect(pending).rejects.toThrow('Workflow interrupted.');
      await Promise.race([Promise.all([failing.promise, stopped.promise]), rejected]);
      interrupt.abort(new Error('Workflow interrupted.'));
      await rejected;

      resuming = true;
      const resumed = await runs.run(definition, { ...options(stateDir), resume: true });
      expect(resumed.output).toEqual([
        {
          ok: false,
          error: { message: 'item failed', kind: 'unknown', attempts: 1, stepId: null },
        },
        returns ? { ok: true, value: 'stopped' } : cancelledBy(null, 1, null),
      ]);
      const scope = child ? String(Object.keys(resumed.children ?? {})[0]) : 'x/1';
      expect(scope).toMatch(child ? /^child:/u : /^x/u);
      expect(resumed.maps?.['x']?.items[1]).toMatchObject({
        steps: [`${scope}/first`, `${scope}/inner/0/second`],
        maps: [`${scope}/inner`],
        children: child ? [scope] : [],
      });
    },
  );
});

describe('completed work of a cancelled item without the item in its ID (#939)', () => {
  const leaf = defineWorkflow({
    name: 'leaf',
    version: '1',
    input: z.null(),
    output: z.null(),
    run: () => Promise.resolve(null),
  });
  const parent = defineWorkflow({
    name: 'parent',
    version: '1',
    input: z.null(),
    output: z.null(),
    children: [leaf],
    run: (ctx) => ctx.workflow('kid', leaf, null),
  });
  const settled = { concurrency: 1, onError: 'return' } as const;

  interface Work {
    readonly run: (ctx: WorkflowContext, view: WorkflowContext, item: number) => Promise<unknown>;
    readonly steps?: (item: number) => string[];
    readonly maps?: (item: number) => string[];
    /** How many frames the item owns; their IDs may be hashes. */
    readonly children?: number;
  }
  const cases: Readonly<Record<string, Work>> = {
    'a step through a view bound outside the map': {
      run: (_ctx, view, item) => view.now(`first-${String(item)}`),
      steps: (item) => [`v/first-${String(item)}`],
    },
    'a wait through such a view': {
      run: (_ctx, view, item) =>
        view.poll(`ready-${String(item)}`, {
          input: null,
          schema: z.null(),
          observe: () => Promise.resolve({ done: true as const, value: null }),
          every: 1000,
          timeoutMs: 60_000,
        }),
      steps: (item) => [`v/ready-${String(item)}`],
    },
    'a settled map through such a view': {
      run: (ctx, view, item) =>
        view.map(`inner-${String(item)}`, [0], settled, () => ctx.now('deep')),
      steps: (item) => [`v/inner-${String(item)}/0/deep`],
      maps: (item) => [`v/inner-${String(item)}`],
    },
    'a child frame through such a view': {
      run: (_ctx, view, item) => view.workflow(`kid-${String(item)}`, leaf, null),
      children: 1,
    },
    'a step through such a view in a nested map': {
      run: (ctx, view, item) =>
        ctx.map('inner', [0], { concurrency: 1 }, () => view.now(`deep-${String(item)}`)),
      steps: (item) => [`v/deep-${String(item)}`],
    },
    'child frames without a step under a hashed ID': {
      run: (ctx) => ctx.workflow('k'.repeat(100), parent, null),
      children: 2,
    },
  };

  it.for(Object.keys(cases))(
    'claims %s, for its own item only',
    async (name, { stateDir, runs }) => {
      const work = cases[name];
      if (work === undefined) throw new Error(name);
      const interrupt = new AbortController();
      let resuming = false;
      let blocked = 0;
      const definition = defineWorkflow({
        name: 'fanout',
        version: '1',
        input: z.null(),
        output: z.unknown(),
        children: [parent, leaf],
        run: (ctx) => {
          const view = ctx.within('v');
          return ctx.map(
            'x',
            [0, 1, 2],
            { concurrency: resuming ? 1 : 3, onError: 'return', cancelSiblings: true },
            async (item) => {
              if (item === 0 && resuming) throw new Error('item failed');
              if (item !== 0) await work.run(ctx, view, item);
              const { signal } = ctx;
              return new Promise<null>((_resolve, reject) => {
                signal.addEventListener('abort', () => {
                  reject(signal.reason as Error);
                });
                blocked += 1;
                if (blocked === 3) interrupt.abort(new Error('Workflow interrupted.'));
              });
            },
          );
        },
      });
      await expect(
        runs.run(definition, { ...options(stateDir), signal: interrupt.signal }),
      ).rejects.toThrow('Workflow interrupted.');

      resuming = true;
      const resumed = await runs.run(definition, { ...options(stateDir), resume: true });
      expect(resumed.output).toEqual([
        {
          ok: false,
          error: { message: 'item failed', kind: 'unknown', attempts: 1, stepId: null },
        },
        cancelledBy(null, 1, null),
        cancelledBy(null, 1, null),
      ]);
      const items = resumed.maps?.['x']?.items ?? [];
      for (const item of [1, 2]) {
        expect(items[item]?.steps).toEqual(work.steps?.(item) ?? []);
        expect(items[item]?.maps).toEqual(work.maps?.(item) ?? []);
        expect(items[item]?.children).toHaveLength(work.children ?? 0);
      }
      const frames = items.flatMap((item) => item.children ?? []);
      expect(frames.toSorted()).toEqual(Object.keys(resumed.children ?? {}).toSorted());
      // The saved outcomes replay.
      const again = await runs.run(definition, { ...options(stateDir), resume: true });
      expect(again.output).toEqual(resumed.output);
    },
  );

  it.for(['saved', 'cancelled'] as const)(
    'refuses a later call of a shared step on a resume once the item that launched it is %s',
    async (outcome, { stateDir, runs }) => {
      const interrupt = new AbortController();
      let resuming = false;
      let blocked = 0;
      const definition = workflow(async (ctx) => {
        const view = ctx.within('v');
        let shared: Promise<number> | undefined;
        const setup = () => (shared ??= view.now('setup'));
        await ctx.map(
          'x',
          [0, 1, 2],
          { concurrency: resuming ? 1 : 2, onError: 'return', cancelSiblings: true },
          async (item) => {
            if (item === 0 && resuming) throw new Error('item failed');
            if (item === 1) await setup();
            // Item 2 then starts, and blocks, after this outcome is saved.
            if (item === 1 && outcome === 'saved') return null;
            const { signal } = ctx;
            return new Promise<null>((_resolve, reject) => {
              signal.addEventListener('abort', () => {
                reject(signal.reason as Error);
              });
              blocked += 1;
              if (blocked === 2) interrupt.abort(new Error('Workflow interrupted.'));
            });
          },
        );
        return setup();
      });
      await expect(
        runs.run(definition, { ...options(stateDir), signal: interrupt.signal }),
      ).rejects.toThrow('Workflow interrupted.');
      const item = (await readRun(options(stateDir))).maps?.['x']?.items[1];
      expect(item).toMatchObject(
        outcome === 'saved' ? { status: 'completed', steps: ['v/setup'] } : { status: 'running' },
      );

      resuming = true;
      await expect(runs.run(definition, { ...options(stateDir), resume: true })).rejects.toThrow(
        'Duplicate step ID: "v/setup"',
      );
    },
  );

  it('saves the launching items with work, and with a step only when its ID does not say them', async ({
    stateDir,
    runs,
  }) => {
    const run = await runs.run(
      defineWorkflow({
        name: 'fanout',
        version: '1',
        input: z.null(),
        output: z.unknown(),
        children: [leaf],
        run: async (ctx) => {
          const outside = ctx.within('v');
          await ctx.now('root');
          await ctx.map('x', ['a'], { ...settled, key: (key) => key }, async () => {
            await ctx.now('own');
            await outside.now('view');
            await ctx.workflow('kid', leaf, null);
            const inside = ctx.within('w');
            await ctx.map('y', ['b'], { ...settled, key: (key) => key }, () => inside.now('deep'));
            return null;
          });
          return null;
        },
      }),
      options(stateDir),
    );
    const launched = (records: Readonly<Record<string, { launchItems?: string[] }>> = {}) =>
      Object.fromEntries(Object.entries(records).map(([id, entry]) => [id, entry.launchItems]));
    expect(launched(run.steps)).toEqual({
      root: undefined,
      'x/a/own': undefined,
      'v/view': ['x/a/'],
      'x/a/w/deep': ['x/a/', 'x/a/y/b/'],
    });
    expect(launched(run.maps)).toEqual({ x: [], 'x/a/y': ['x/a/'] });
    expect(launched(run.children)).toEqual({ 'x/a/kid': ['x/a/'] });
  });

  it('saves where a fork used a copied step, not where the source ran it', async ({
    stateDir,
    runs,
  }) => {
    const definition = (mapped: boolean) =>
      workflow((ctx) => {
        const view = ctx.within('v');
        const first = () => view.now('first');
        return mapped ? ctx.map('x', [0], { concurrency: 1 }, first) : first();
      });
    const source = await runs.run(definition(true), options(stateDir));
    expect(source.steps['v/first']?.launchItems).toEqual(['x/0/']);
    const fork = await runs.run(definition(false), {
      ...options(stateDir),
      runId: 'fork',
      forkFrom: { runId: 'fanout' },
    });
    expect(fork.steps['v/first']).toMatchObject({ reusedFrom: { runId: 'fanout' } });
    expect(fork.steps['v/first']).not.toHaveProperty('launchItems');
  });

  it('does not claim work by its ID when the record says who launched it', () => {
    const map = { fingerprint: '', status: 'completed', items: [] } as const;
    const child = { parent: null, status: 'completed' } as const;
    const record = (launchItems: { launchItems?: string[] }) =>
      ({
        steps: {},
        maps: { 'x/1/own': { ...map, ...launchItems } },
        children: { 'x/1/kid': { ...child, ...launchItems } },
      }) as unknown as RunRecord;
    const claimed = (launchItems: { launchItems?: string[] }) =>
      unclaimedItemWork({
        item: 'x/1/',
        frame: null,
        record: record(launchItems),
        used: new Set(),
        visitedMaps: new Set(),
        saved: new Set(),
      });
    const own = { steps: [], maps: ['x/1/own'], children: ['x/1/kid'] };
    expect(claimed({ launchItems: ['x/1/'] })).toEqual(own);
    expect(claimed({ launchItems: [] })).toEqual({ steps: [], maps: [], children: [] });
    // Saved before schema revision 35.
    expect(claimed({})).toEqual(own);
  });
});

describe('FailureOrigins root-cause kinds (#311)', () => {
  const refusal = () =>
    new ConfigurationError('Worktree isolation cannot resolve base main to a commit.');

  it('classifies a configuration error remembered before an attempt as configuration', () => {
    const origins = new FailureOrigins();
    const error = refusal();
    origins.remember(error, 'cache', 'worktree', true);
    expect(origins.root(error, rootCauseKind)).toEqual({
      stepId: 'cache',
      error: error.message,
      errorKind: 'configuration',
      effect: 'worktree',
    });
  });

  it('classifies a configuration error an attempt remembered as configuration too (#514)', () => {
    const origins = new FailureOrigins();
    const error = new ConfigurationError('No harness adapter configured for codex.');
    origins.remember(error, 'edit', 'codex');
    expect(origins.root(error, rootCauseKind)).toMatchObject({
      stepId: 'edit',
      errorKind: 'configuration',
      effect: 'codex',
    });
  });

  it('keeps unknown for a plain error remembered before an attempt', () => {
    const origins = new FailureOrigins();
    const error = new Error('closed');
    origins.remember(error, 'cache', 'worktree', true);
    expect(origins.root(error, rootCauseKind)).toMatchObject({ errorKind: 'unknown' });
  });

  it('carries the flag and the effect label through a fan-out failure', () => {
    const origins = new FailureOrigins();
    const error = refusal();
    origins.remember(error, 'items/0/cache', 'worktree', true);
    const direct = new FanOutError('drain', [{ index: 0, stepId: 'items/0/cache', error }], []);
    expect(origins.root(direct, rootCauseKind)).toEqual({
      stepId: 'items/0/cache',
      error: error.message,
      errorKind: 'configuration',
      effect: 'worktree',
    });
    // A mapper that wrapped the error: the root cause reports the mapper's error, while the flag, the
    // effect label and the kind come from the remembered error its cause chain reaches.
    const wrapped = new Error('item failed', { cause: error });
    const fanOut = new FanOutError(
      'drain',
      [{ index: 0, stepId: 'items/0/cache', error: wrapped }],
      [],
    );
    expect(origins.root(fanOut, rootCauseKind)).toEqual({
      stepId: 'items/0/cache',
      error: 'item failed',
      errorKind: 'configuration',
      effect: 'worktree',
    });
  });

  it('follows a cause chain to a configuration error remembered before an attempt', () => {
    const origins = new FailureOrigins();
    const error = refusal();
    origins.remember(error, 'cache', 'worktree', true);
    const outer = new Error('body wrapped it', { cause: new Error('middle', { cause: error }) });
    expect(origins.root(outer, rootCauseKind)).toEqual({
      stepId: 'cache',
      error: error.message,
      errorKind: 'configuration',
      effect: 'worktree',
    });
  });
  // #476: a nested map's failure surfaces as a FanOutError inside a FanOutError. The root cause
  // names the leaf's own failure and kind, the one its last attempt saved.
  const leaf = 'outer/0/inner/0/run';
  const timedOut = () => Object.assign(new Error('slow'), { code: 'ETIMEDOUT' });
  const fanOut = (error: unknown, stepId: string | null = leaf) =>
    new FanOutError('drain', [{ index: 0, stepId, error }], []);
  const leafRoot = { stepId: leaf, error: 'slow', errorKind: 'timeout', effect: 'step' };

  it('classifies a two-level nested fan-out by the leaf error', () => {
    const origins = new FailureOrigins();
    const error = timedOut();
    origins.remember(error, leaf, 'step');
    const outer = fanOut(fanOut(error));
    expect(origins.find(outer)).toMatchObject({ error, stepId: leaf, effect: 'step' });
    expect(origins.root(outer, rootCauseKind)).toEqual(leafRoot);
  });

  it('classifies a three-level nested fan-out by the leaf error', () => {
    const origins = new FailureOrigins();
    const error = timedOut();
    origins.remember(error, leaf, 'step');
    expect(origins.root(fanOut(fanOut(fanOut(error))), rootCauseKind)).toEqual(leafRoot);
  });

  it("takes the attempt's kind for a mapper that wrapped an attempt-recorded error", () => {
    const origins = new FailureOrigins();
    const error = timedOut();
    origins.remember(error, 'items/0/run', 'step');
    const wrapped = new Error('item failed', { cause: error });
    expect(origins.find(fanOut(wrapped, 'items/0/run'))).toMatchObject({
      error: wrapped,
      remembered: error,
    });
    expect(origins.root(fanOut(wrapped, 'items/0/run'), rootCauseKind)).toEqual({
      stepId: 'items/0/run',
      error: 'item failed',
      errorKind: 'timeout',
      effect: 'step',
    });
  });

  it("keeps an inner mapper's wrapper message and the leaf kind through a nested fan-out", () => {
    const origins = new FailureOrigins();
    const error = timedOut();
    origins.remember(error, leaf, 'step');
    const wrapped = new Error('item failed', { cause: error });
    expect(origins.root(fanOut(fanOut(wrapped)), rootCauseKind)).toEqual({
      ...leafRoot,
      error: 'item failed',
    });
  });

  it('ends on a fan-out that contains itself or a fan-out that contains it', () => {
    const origins = new FailureOrigins();
    const self = fanOut(new Error('placeholder'), 'items/0/run');
    (self.failures as FanOutFailure[])[0] = { index: 0, stepId: 'items/0/run', error: self };
    expect(origins.find(self)).toEqual({ error: self, stepId: 'items/0/run' });
    expect(origins.root(self, rootCauseKind)).toEqual({
      stepId: 'items/0/run',
      error: 'placeholder',
      errorKind: 'unknown',
      effect: null,
    });
    // Two fan-outs that reference each other: the walk stops when it revisits the outer one, so the
    // inner failure, whose own error was already visited, is the origin.
    const outer = fanOut(new Error('outer'), 'outer/0');
    const inner = fanOut(outer, 'outer/0/inner/0');
    (outer.failures as FanOutFailure[])[0] = { index: 0, stepId: 'outer/0', error: inner };
    expect(origins.find(outer)).toEqual({ error: outer, stepId: 'outer/0/inner/0' });
    expect(origins.root(outer, rootCauseKind)).toMatchObject({
      stepId: 'outer/0/inner/0',
      errorKind: 'unknown',
    });
  });

  // A nested map that only saw cancellations must not mask a sibling map's real failure: the
  // runner would otherwise save the failed run as cancelled or suspended.
  it("skips a nested fan-out of cancellations for a sibling nested fan-out's real failure", () => {
    const origins = new FailureOrigins();
    const cancelled = new CancelledError(null, new Error('stop'));
    origins.remember(cancelled, 'outer/0/inner/0/run', 'step');
    const error = timedOut();
    const timeoutLeaf = 'outer/1/inner/0/run';
    origins.remember(error, timeoutLeaf, 'step');
    const outer = new FanOutError(
      'drain',
      [
        {
          index: 0,
          stepId: 'outer/0/inner/0/run',
          error: fanOut(cancelled, 'outer/0/inner/0/run'),
        },
        { index: 1, stepId: timeoutLeaf, error: fanOut(error, timeoutLeaf) },
      ],
      [],
    );
    expect(origins.find(outer)).toMatchObject({ error, stepId: timeoutLeaf, effect: 'step' });
    expect(origins.root(outer, rootCauseKind)).toEqual({ ...leafRoot, stepId: timeoutLeaf });
    // Deeper nesting is skipped the same way.
    expect(origins.find(fanOut(outer, timeoutLeaf))).toMatchObject({ error, stepId: timeoutLeaf });
  });

  it('skips a leaf the cancellation test classifies as cancelled for a later real failure', () => {
    const origins = new FailureOrigins((error) => errorKind(error) === 'cancelled');
    const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
    origins.remember(aborted, 'outer/0/inner/0/run', 'step');
    const error = timedOut();
    const timeoutLeaf = 'outer/0/inner/1/run';
    origins.remember(error, timeoutLeaf, 'step');
    const outer = fanOut(
      new FanOutError(
        'drain',
        [
          { index: 0, stepId: 'outer/0/inner/0/run', error: aborted },
          { index: 1, stepId: timeoutLeaf, error },
        ],
        [],
      ),
      'outer/0/inner/0/run',
    );
    expect(origins.find(outer)).toMatchObject({ error, stepId: timeoutLeaf, effect: 'step' });
    expect(origins.root(outer, rootCauseKind)).toEqual({ ...leafRoot, stepId: timeoutLeaf });
    // Without the runtime's test, only a CancelledError counts as a cancellation.
    const plain = new FailureOrigins();
    plain.remember(aborted, 'outer/0/inner/0/run', 'step');
    plain.remember(error, timeoutLeaf, 'step');
    expect(plain.find(outer)).toMatchObject({ error: aborted, stepId: 'outer/0/inner/0/run' });
  });

  it('resolves a nested fan-out of only cancellations to the first cancellation', () => {
    const origins = new FailureOrigins();
    const first = new CancelledError(null, new Error('stop'));
    const second = new CancelledError(null, new Error('stop'));
    origins.remember(first, 'outer/0/inner/0/run', 'step');
    origins.remember(second, 'outer/1/inner/0/run', 'step');
    const outer = new FanOutError(
      'drain',
      [
        { index: 0, stepId: 'outer/0/inner/0/run', error: fanOut(first, 'outer/0/inner/0/run') },
        { index: 1, stepId: 'outer/1/inner/0/run', error: fanOut(second, 'outer/1/inner/0/run') },
      ],
      [],
    );
    expect(origins.find(outer)).toMatchObject({ error: first, stepId: 'outer/0/inner/0/run' });
    expect(origins.root(outer, rootCauseKind)).toMatchObject({
      stepId: 'outer/0/inner/0/run',
      errorKind: 'cancelled',
    });
  });
});
