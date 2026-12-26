import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from 'vitest';

import {
  defineWorkflow,
  CheckpointError,
  CliHarness,
  HarnessError,
  readRun,
  runWorkflow,
  WorkflowRunError,
  z,
  type AgentResult,
  type ErrorKind,
  type ErrorMode,
  type ExecResult,
  type ExecStepError,
  type FileStepError,
  type Harness,
  type HarnessRequest,
  type JsonValue,
  type MapStepError,
  type MergeResult,
  type MergeStepError,
  type ProcessRunner,
  type ReadFileResult,
  type Settled,
  type WorkflowContext,
  type WorkflowEvent,
  type WriteFileResult,
} from '../src/index.js';
import { errorKind, stepErrorSchema } from '../src/workflow/runtime/step-error.js';
import { cappedHang } from './setup/hang.js';
import { it as tracked } from './setup/state-dir.js';

let stateDir: string;
const options = () => ({ stateDir, runId: 'outcomes', input: null });
const workflow = (run: (ctx: WorkflowContext) => Promise<string>) =>
  defineWorkflow({ name: 'outcomes', version: '1', input: z.null(), output: z.string(), run });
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
    usage: { inputTokens: 2, outputTokens: 1, costUsd: 0.01 },
  });
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'choir-settled-'));
});
afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

it('replays a handled primary failure and its original fallback after the primary heals', async () => {
  let broken = true;
  const calls: string[] = [];
  const events: WorkflowEvent[] = [];
  const harness: Harness = {
    invoke(request) {
      calls.push(request.options.prompt);
      expect(request.options).not.toHaveProperty('onError');
      expect(request.options).not.toHaveProperty('retry');
      if (broken && ['primary', 'final'].includes(request.options.prompt))
        return Promise.reject(failure('timeout'));
      return Promise.resolve({ ...reply, text: request.options.prompt });
    },
  };
  const definition = workflow(async (ctx) => {
    const first = await ctx.claude.text('draft', { prompt: 'primary', onError: 'return' });
    expectTypeOf(first).toEqualTypeOf<Settled<AgentResult<string>>>();
    const draft = first.ok
      ? first.value.output
      : (await ctx.codex.text('fallback', { prompt: 'fallback' })).output;
    return draft + (await ctx.claude.text('final', { prompt: 'final' })).output;
  });
  await expect(
    runWorkflow(definition, {
      ...options(),
      harness,
      onEvent: (e) => {
        events.push(e);
      },
    }),
  ).rejects.toThrow('timeout');
  const before = (await readRun(options())).steps['draft'];
  expect(before).toMatchObject({
    status: 'settled-failed',
    settledError: { kind: 'timeout', attempts: 1 },
    failedAttempts: [{ usage: { costUsd: 0.01 } }],
    attemptHistory: [{ errorKind: 'timeout', status: 'failed' }],
  });
  expect(events.some((event) => event.type === 'step.settled' && event.stepId === 'draft')).toBe(
    true,
  );
  broken = false;
  const result = await runWorkflow(definition, { ...options(), harness, resume: true });
  expect(result.output).toBe('fallbackfinal');
  expect(calls).toEqual(['primary', 'fallback', 'final', 'final']);
  expect(result.steps['draft']).toEqual(before);
});

it('journals local and structured failures and successes with inferred result types', async () => {
  let tail = true;
  const local = vi.fn(() => {
    throw new Error('local unavailable');
  });
  const harness = { invoke: vi.fn(() => Promise.resolve({ ...reply, text: '{"answer":7}' })) };
  const definition = workflow(async (ctx) => {
    const failed = await ctx.step('local', {
      input: null,
      schema: z.string(),
      onError: 'return',
      run: local,
    });
    expectTypeOf(failed).toEqualTypeOf<Settled<string>>();
    expect(failed).toEqual({
      ok: false,
      error: { message: 'local unavailable', kind: 'unknown', attempts: 1 },
    });
    const invalid = await ctx.codex.object('invalid', {
      prompt: 'p',
      onError: 'return',
      schema: z.object({ answer: z.string() }),
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error.kind).toBe('schema');
    const valid = await ctx.claude.object<{ answer: number }>('valid', {
      prompt: 'p',
      onError: 'return',
      schema: z.object({ answer: z.number() }),
    });
    expectTypeOf(valid).toEqualTypeOf<Settled<AgentResult<{ answer: number }>>>();
    expect(valid).toMatchObject({ ok: true, value: { output: { answer: 7 } } });
    const success = await ctx.step<number>('success', {
      input: null,
      schema: z.number(),
      onError: 'return',
      run: () => 5,
    });
    expect(success).toEqual({ ok: true, value: 5 });
    if (tail) throw new Error('tail');
    return 'done';
  });
  await expect(runWorkflow(definition, { ...options(), harness })).rejects.toThrow('tail');
  tail = false;
  await runWorkflow(definition, { ...options(), harness, resume: true });
  expect(local).toHaveBeenCalledTimes(1);
  expect(harness.invoke).toHaveBeenCalledTimes(2);
});

tracked(
  'settles a refused reply with one line per issue and keeps the raw issues on the attempt',
  async ({ stateDir, runs }) => {
    const plan = z
      .object({ tickets: z.array(z.object({ id: z.string() })) })
      .superRefine((value, ctx) => {
        value.tickets.forEach((ticket, index) => {
          const id = `T${String(index + 1)}`;
          if (ticket.id !== id)
            ctx.addIssue({
              code: 'custom',
              message: `${ticket.id} should be numbered ${id}`,
              path: ['tickets', index, 'id'],
            });
        });
      });
    const harness = {
      invoke: vi.fn(() => Promise.resolve({ ...reply, text: '{"tickets":[{"id":"T9"}]}' })),
    };
    const line = 'tickets.0.id: T9 should be numbered T1';
    const definition = workflow(async (ctx) => {
      const result = await ctx.claude.object('plan', {
        prompt: 'Write the plan.',
        schema: plan,
        onError: 'return',
        retry: { maxAttempts: 2, delayMs: 0, on: ['schema'] },
      });
      return result.ok ? 'accepted' : result.error.message;
    });
    const result = await runs.run(definition, { ...options(), stateDir, harness });
    expect(result.output).toBe(line);
    expect(harness.invoke).toHaveBeenCalledTimes(2);
    expect(result.steps['plan']).toMatchObject({
      status: 'settled-failed',
      error: line,
      settledError: { message: line, kind: 'schema', attempts: 2 },
    });
    expect(result.steps['plan']?.attemptHistory?.[0]).toMatchObject({
      error: line,
      validationIssues: [{ code: 'custom', path: ['tickets', 0, 'id'] }],
    });
  },
);

tracked('gives a settled map item the same one-line schema message', async ({ stateDir, runs }) => {
  const harness = { invoke: vi.fn(() => Promise.resolve({ ...reply, text: '{"order":["C3"]}' })) };
  const order = z.object({ order: z.array(z.string()) }).refine((plan) => plan.order[0] === 'C1', {
    error: 'C3 depends on C2, which is in a later milestone',
    path: ['order', 0],
  });
  const definition = workflow(async (ctx) => {
    const results = await ctx.map(
      'strategies',
      ['foundation-first'],
      { concurrency: 1, onError: 'return' },
      (name) => ctx.claude.object('plan', { prompt: name, schema: order }),
    );
    expect(results).toEqual([
      {
        ok: false,
        error: {
          message: 'order.0: C3 depends on C2, which is in a later milestone',
          kind: 'schema',
          attempts: 1,
          stepId: 'strategies/0/plan',
        },
      },
    ]);
    return 'done';
  });
  expect((await runs.run(definition, { ...options(), stateDir, harness })).output).toBe('done');
});

tracked(
  'names a thrown schema failure in one line in the run error and its root cause',
  async ({ stateDir, runs }) => {
    const harness = { invoke: vi.fn(() => Promise.resolve({ ...reply, text: '{"n":"x"}' })) };
    const definition = workflow(async (ctx) => {
      await ctx.claude.object('plan', { prompt: 'p', schema: z.object({ n: z.number() }) });
      return 'unreachable';
    });
    const error: unknown = await runs
      .run(definition, { ...options(), stateDir, harness })
      .catch((caught: unknown) => caught);
    if (!(error instanceof WorkflowRunError)) throw error;
    const line = 'n: Invalid input: expected number, received string';
    expect(error.message).toBe(`Step plan (claude) failed: ${line}`);
    expect(error.cause).toBeInstanceOf(z.ZodError);
    expect(error.run).toMatchObject({
      error: line,
      rootCause: { stepId: 'plan', error: line, errorKind: 'schema' },
      steps: { plan: { status: 'failed', error: line } },
    });
  },
);

it('uses one ID for selective agent retries and preserves every attempt error', async () => {
  let tail = true;
  const harness = {
    invoke: vi.fn(() => {
      if (harness.invoke.mock.calls.length < 3) return Promise.reject(failure('rate-limit'));
      return Promise.resolve(reply);
    }),
  };
  const definition = workflow(async (ctx) => {
    const result = await ctx.claude.text('ask', {
      prompt: 'p',
      retry: { maxAttempts: 3, delayMs: 0, on: ['rate-limit'] },
      onError: 'return',
    });
    if (tail) throw new Error('tail');
    return result.ok ? result.value.output : result.error.message;
  });
  await expect(runWorkflow(definition, { ...options(), harness })).rejects.toThrow('tail');
  tail = false;
  const result = await runWorkflow(definition, {
    ...options(),
    harness,
    resume: true,
    policy: [{ retry: { maxAttempts: 10, on: ['timeout'] } }],
  });
  expect(result.output).toBe('ok');
  expect(Object.keys(result.steps)).toEqual(['ask']);
  expect(harness.invoke).toHaveBeenCalledTimes(3);
  expect(
    result.steps['ask']?.attemptHistory?.map((attempt) => [
      attempt.status,
      attempt.errorKind,
      attempt.error,
    ]),
  ).toEqual([
    ['failed', 'rate-limit', expect.stringContaining('rate-limit')],
    ['failed', 'rate-limit', expect.stringContaining('rate-limit')],
    ['completed', undefined, null],
  ]);
});

it.each([undefined, [] as ErrorKind[], ['timeout'] as ErrorKind[]])(
  'settles only after applicable retries with filter %j',
  async (on) => {
    const harness = { invoke: vi.fn(() => Promise.reject(failure('rate-limit'))) };
    const definition = workflow(async (ctx) => {
      const result = await ctx.codex.text('ask', {
        prompt: 'p',
        onError: 'return',
        retry: { maxAttempts: 3, delayMs: 0, ...(on === undefined ? {} : { on }) },
      });
      return result.ok ? result.value.output : String(result.error.attempts);
    });
    const result = await runWorkflow(definition, { ...options(), harness });
    expect(result.output).toBe(on === undefined ? '3' : '1');
    expect(harness.invoke).toHaveBeenCalledTimes(on === undefined ? 3 : 1);
    expect(result.steps['ask']?.status).toBe('settled-failed');
  },
);

it('preserves best-effort map outcomes when a failed item heals on resume', async () => {
  let broken = true;
  const harness = {
    invoke: vi.fn((request: HarnessRequest) => {
      if (broken && request.options.prompt === 'b') return Promise.reject(failure('timeout'));
      return Promise.resolve(reply);
    }),
  } satisfies Harness;
  const summary = vi.fn(() => 'summary');
  const definition = workflow(async (ctx) => {
    const results = await ctx.map(
      'items',
      ['a', 'b'],
      { concurrency: 2, key: (id) => id },
      async (id) => {
        const result = await ctx.claude.text('ask', { prompt: id, onError: 'return' });
        return result.ok ? result.value.output : null;
      },
    );
    const result = await ctx.step('summary', { input: results, schema: z.string(), run: summary });
    if (broken) throw new Error('tail');
    return result;
  });
  await expect(runWorkflow(definition, { ...options(), harness })).rejects.toThrow('tail');
  broken = false;
  expect((await runWorkflow(definition, { ...options(), harness, resume: true })).output).toBe(
    'summary',
  );
  expect(harness.invoke).toHaveBeenCalledTimes(2);
  expect(summary).toHaveBeenCalledTimes(1);
});

it.each(['external', 'sibling'] as const)('never settles %s cancellation', async (origin) => {
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const definition = workflow(async (ctx) => {
    const waiting = () =>
      ctx.step('waiting', {
        input: null,
        schema: z.string(),
        onError: 'return',
        retry: { maxAttempts: 3, delayMs: 0 },
        run: async ({ signal }) => {
          started();
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                reject(new Error(String(signal.reason)));
              },
              { once: true },
            );
          });
          return 'never';
        },
      });
    if (origin === 'sibling')
      await ctx.map('items', [0, 1], { concurrency: 2, cancelSiblings: true }, async (index) => {
        if (index === 0) return waiting();
        await ready;
        throw new Error('sibling failed');
      });
    else await waiting();
    return 'never';
  });
  const pending = runWorkflow(definition, { ...options(), signal: controller.signal });
  const failed = expect(pending).rejects.toThrow(
    origin === 'external' ? 'cancelled' : 'sibling failed',
  );
  await ready;
  if (origin === 'external') controller.abort(new Error('cancelled'));
  await failed;
  const step = (await readRun(options())).steps[
    origin === 'sibling' ? 'items/0/waiting' : 'waiting'
  ];
  expect(step).toMatchObject({ status: 'cancelled', attempts: 1 });
  expect(step?.settledError).toBeUndefined();
});

it('records a signal-driven failure as cancelled even when the effect rejects with a plain error', async () => {
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const definition = workflow(async (ctx) => {
    await ctx.step('waiting', {
      input: null,
      schema: z.string(),
      onError: 'return',
      run: async ({ signal }) => {
        started();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              reject(new Error('stopped'));
            },
            { once: true },
          );
        });
        return 'never';
      },
    });
    return 'never';
  });
  const pending = runWorkflow(definition, { ...options(), signal: controller.signal });
  // A run interrupt rejects with its own reason; the plain effect error stays diagnostic cause.
  const failed = expect(pending).rejects.toThrow('cancelled');
  await ready;
  controller.abort(new Error('cancelled'));
  await failed;
  const step = (await readRun(options())).steps['waiting'];
  expect(step).toMatchObject({ status: 'cancelled' });
  expect(step?.settledError).toBeUndefined();
  expect(step?.attemptHistory?.at(-1)).toMatchObject({ errorKind: 'cancelled' });
});

it('fails without settling an AbortError when the run signal was not aborted', async () => {
  const result = runWorkflow(
    workflow(async (ctx) => {
      await ctx.step('cancel', {
        input: null,
        schema: z.null(),
        onError: 'return',
        run: () => {
          throw new DOMException('cancelled', 'AbortError');
        },
      });
      return 'never';
    }),
    options(),
  );
  await expect(result).rejects.toThrow('cancelled');
  const saved = await readRun(options());
  // No scope was cancelled: keep the callback's own error, but never retry or settle it.
  expect(saved.steps['cancel']).toMatchObject({ status: 'failed', error: 'cancelled' });
  expect(saved.steps['cancel']?.settledError).toBeUndefined();
  expect(saved.steps['cancel']?.cancelledBy).toBeUndefined();
  expect(saved.steps['cancel']?.attemptHistory?.at(-1)).toMatchObject({
    status: 'failed',
    errorKind: 'cancelled',
  });
  expect(saved).toMatchObject({
    status: 'failed',
    rootCause: { stepId: 'cancel', error: 'cancelled', errorKind: 'cancelled' },
  });
});

it('settles a domain error that reuses the CheckpointError class as its own outcome', async () => {
  const local = vi.fn(() => {
    throw new CheckpointError('save', 'domain', null);
  });
  const definition = workflow(async (ctx) => {
    const result = await ctx.step('local', {
      input: null,
      schema: z.string(),
      onError: 'return',
      run: local,
    });
    return result.ok ? 'unexpected' : result.error.kind;
  });
  const result = await runWorkflow(definition, options());
  expect(result.output).toBe('unknown');
  expect(result.steps['local']?.status).toBe('settled-failed');
  await runWorkflow(definition, { ...options(), resume: true });
  expect(local).toHaveBeenCalledTimes(1);
});

it('retries a domain error that reuses the CheckpointError class instead of treating it as fatal', async () => {
  const local = vi.fn(() => {
    throw new CheckpointError('save', 'domain', null);
  });
  await expect(
    runWorkflow(
      workflow((ctx) =>
        ctx.step('local', {
          input: null,
          schema: z.string(),
          retry: { maxAttempts: 2, delayMs: 0 },
          run: local,
        }),
      ),
      options(),
    ),
  ).rejects.toThrow('domain');
  expect(local).toHaveBeenCalledTimes(2);
});

it('keeps error mode in identity and preserves terminal failures during forks', async () => {
  const harness = { invoke: vi.fn(() => Promise.reject(failure('timeout'))) };
  const source = workflow(async (ctx) => {
    await ctx.claude.text('ask', { prompt: 'p', onError: 'return' });
    throw new Error('tail');
  });
  await expect(runWorkflow(source, { ...options(), harness })).rejects.toThrow('tail');
  const before = await readFile(join(stateDir, 'outcomes', 'run.json'), 'utf8');
  const target = workflow(async (ctx) => {
    const result = await ctx.claude.text('ask', { prompt: 'p', onError: 'return' });
    return result.ok ? 'unexpected' : result.error.kind;
  });
  const fork = await runWorkflow(target, {
    ...options(),
    runId: 'fork',
    harness,
    forkFrom: { runId: 'outcomes' },
  });
  expect(fork.output).toBe('timeout');
  expect(fork.steps['ask']?.reusedFrom?.runId).toBe('outcomes');
  expect(await readFile(join(stateDir, 'outcomes', 'run.json'), 'utf8')).toBe(before);
  expect(harness.invoke).toHaveBeenCalledTimes(1);
  await expect(
    runWorkflow(
      workflow(async (ctx) => (await ctx.claude.text('ask', { prompt: 'p' })).output),
      { ...options(), harness, resume: true },
    ),
  ).rejects.toThrow('onError changed');
  await expect(
    runWorkflow(
      workflow(() => Promise.resolve('skip')),
      { ...options(), resume: true, allowHarnessChange: true },
    ),
  ).rejects.toThrow('Replay skipped recorded steps (ask)');
});

it('reuses settled exec and readFile outcomes in a fork and reruns an invalidated command live', async () => {
  await writeFile(join(stateDir, 'big'), '12345');
  let code = 1;
  const run = vi.fn<ProcessRunner['run']>(() =>
    Promise.resolve({
      code,
      signal: null,
      stdout: '',
      stderr: '',
      truncated: false,
      durationMs: 1,
    }),
  );
  let broken = true;
  const definition = workflow(async (ctx) => {
    const read = await ctx.readFile('read', 'big', { maxBytes: 4, onError: 'return' });
    const tested = await ctx.exec('test', ['npm', 'test'], { onError: 'return' });
    const verdict = await ctx.step('after', {
      input: [read.ok, tested.ok],
      schema: z.string(),
      run: () => `${String(read.ok)}/${String(tested.ok)}`,
    });
    if (broken) throw new Error('tail');
    return verdict;
  });
  const settings = { ...options(), cwd: stateDir };
  await expect(runWorkflow(definition, { ...settings, processRunner: { run } })).rejects.toThrow(
    'tail',
  );
  const before = await readFile(join(stateDir, 'outcomes', 'run.json'), 'utf8');
  // Both effects would now succeed live; the fork must reuse the settled outcomes instead.
  await writeFile(join(stateDir, 'big'), '1234');
  code = 0;
  broken = false;
  run.mockClear();
  const fork = await runWorkflow(definition, {
    ...settings,
    runId: 'fork',
    processRunner: { run },
    forkFrom: { runId: 'outcomes' },
  });
  expect(fork.output).toBe('false/false');
  for (const id of ['read', 'test', 'after'])
    expect(fork.steps[id]?.reusedFrom).toMatchObject({ runId: 'outcomes', stepId: id });
  expect(fork.steps['test']).toMatchObject({
    status: 'settled-failed',
    settledError: { kind: 'process', code: 1 },
  });
  expect(run).not.toHaveBeenCalled();
  expect(await readFile(join(stateDir, 'outcomes', 'run.json'), 'utf8')).toBe(before);
  const invalidated = await runWorkflow(definition, {
    ...settings,
    runId: 'invalidated',
    processRunner: { run },
    forkFrom: { runId: 'outcomes', invalidate: ['test'] },
  });
  expect(run).toHaveBeenCalledTimes(1);
  expect(invalidated.output).toBe('false/true');
  expect(invalidated.steps['read']?.reusedFrom?.runId).toBe('outcomes');
  expect(invalidated.steps['test']).toMatchObject({ status: 'completed' });
  expect(invalidated.steps['test']?.reusedFrom).toBeUndefined();
  expect(invalidated.steps['after']?.reusedFrom).toBeUndefined();
});

it('types settled exec, exec.json, readFile and writeFile results by error mode', () => {
  // Compile-time checks: typecheck rejects a wrong overload; the body is never run.
  const check = (ctx: WorkflowContext, mode: ErrorMode) => {
    const schema = z.object({ passed: z.boolean() });
    expectTypeOf(ctx.exec('a', ['x'], { onError: 'return' })).toEqualTypeOf<
      Promise<Settled<ExecResult, ExecStepError>>
    >();
    expectTypeOf(ctx.exec('a', ['x'])).toEqualTypeOf<Promise<ExecResult>>();
    expectTypeOf(ctx.exec('a', ['x'], { onError: 'throw' })).toEqualTypeOf<Promise<ExecResult>>();
    expectTypeOf(ctx.exec('a', ['x'], { okExitCodes: 'any' })).toEqualTypeOf<Promise<ExecResult>>();
    expectTypeOf(ctx.exec('a', ['x'], { onError: mode })).toEqualTypeOf<
      Promise<ExecResult | Settled<ExecResult, ExecStepError>>
    >();
    expectTypeOf(ctx.exec.json('j', ['x'], { schema, onError: 'return' })).toEqualTypeOf<
      Promise<Settled<{ passed: boolean }, ExecStepError>>
    >();
    expectTypeOf(ctx.exec.json('j', ['x'], { schema })).toEqualTypeOf<
      Promise<{ passed: boolean }>
    >();
    expectTypeOf(ctx.exec.json('j', ['x'], { schema, onError: 'throw' })).toEqualTypeOf<
      Promise<{ passed: boolean }>
    >();
    expectTypeOf(ctx.readFile('r', 'f', { onError: 'return' })).toEqualTypeOf<
      Promise<Settled<ReadFileResult, FileStepError>>
    >();
    expectTypeOf(ctx.readFile('r', 'f', { onError: mode })).toEqualTypeOf<
      Promise<ReadFileResult | Settled<ReadFileResult, FileStepError>>
    >();
    expectTypeOf(ctx.readFile('r', 'f')).toEqualTypeOf<Promise<ReadFileResult>>();
    expectTypeOf(ctx.readFile('r', 'f', { maxBytes: 4, onError: 'throw' })).toEqualTypeOf<
      Promise<ReadFileResult>
    >();
    expectTypeOf(ctx.writeFile('w', 'f', 'c', { onError: 'return' })).toEqualTypeOf<
      Promise<Settled<WriteFileResult, FileStepError>>
    >();
    expectTypeOf(ctx.writeFile('w', 'f', 'c', { onError: mode })).toEqualTypeOf<
      Promise<WriteFileResult | Settled<WriteFileResult, FileStepError>>
    >();
    expectTypeOf(ctx.writeFile('w', 'f', 'c')).toEqualTypeOf<Promise<WriteFileResult>>();
    expectTypeOf(ctx.writeFile('w', 'f', 'c', { ifMatch: null, onError: 'throw' })).toEqualTypeOf<
      Promise<WriteFileResult>
    >();
    // @ts-expect-error onError takes only 'throw' or 'return'.
    void ctx.exec('a', ['x'], { onError: 'ignore' });
    // @ts-expect-error onError takes only 'throw' or 'return'.
    void ctx.exec.json('j', ['x'], { schema, onError: 'settle' });
    // @ts-expect-error onError takes only 'throw' or 'return'.
    void ctx.readFile('r', 'f', { onError: 'drain' });
    // @ts-expect-error onError takes only 'throw' or 'return'.
    void ctx.writeFile('w', 'f', 'c', { onError: 'abort' });
  };
  expect(check).toBeTypeOf('function');
});

it('validates exactly the file and merge reasons that the public types name (#755, #796)', () => {
  expectTypeOf<NonNullable<z.output<typeof stepErrorSchema>['reason']>>().toEqualTypeOf<
    NonNullable<FileStepError['reason'] | MergeStepError['reason']>
  >();
  expect(stepErrorSchema.shape.reason.safeParse('gone').success).toBe(false);
});

it('types settled child frames and merges by error mode (#170)', () => {
  // Compile-time checks: typecheck rejects a wrong overload; the body is never run.
  const child = defineWorkflow({
    name: 'child',
    version: '1',
    input: z.object({ topic: z.string() }),
    output: z.number(),
    run: () => Promise.resolve(1),
  });
  const parent = defineWorkflow({
    name: 'parent',
    version: '1',
    input: z.null(),
    output: z.null(),
    children: [child],
    run(ctx) {
      // Literal children type by-name dispatch with the child's output.
      expectTypeOf(
        ctx.workflow('named', 'child', { topic: 'x' }, { onError: 'return' }),
      ).toEqualTypeOf<Promise<Settled<number, MapStepError>>>();
      expectTypeOf(ctx.workflow('named', 'child', { topic: 'x' })).toEqualTypeOf<Promise<number>>();
      // A typed context still reaches helpers that take a bare WorkflowContext.
      expectTypeOf(ctx).toExtend<WorkflowContext>();
      return Promise.resolve(null);
    },
  });
  expect(parent.name).toBe('parent');
  const check = (ctx: WorkflowContext, mode: ErrorMode) => {
    const input = { topic: 'x' };
    expectTypeOf(ctx.workflow('c', child, input, { onError: 'return' })).toEqualTypeOf<
      Promise<Settled<number, MapStepError>>
    >();
    expectTypeOf(ctx.workflow('c', child, input)).toEqualTypeOf<Promise<number>>();
    expectTypeOf(ctx.workflow('c', child, input, { onError: 'throw' })).toEqualTypeOf<
      Promise<number>
    >();
    expectTypeOf(ctx.workflow('c', child, input, { profiles: {} })).toEqualTypeOf<
      Promise<number>
    >();
    expectTypeOf(ctx.workflow('c', child, input, { onError: mode })).toEqualTypeOf<
      Promise<number | Settled<number, MapStepError>>
    >();
    // A bare WorkflowContext dispatches by name on JSON values.
    expectTypeOf(ctx.workflow('n', 'child', null, { onError: 'return' })).toEqualTypeOf<
      Promise<Settled<JsonValue, MapStepError>>
    >();
    expectTypeOf(ctx.workflow('n', 'child', null)).toEqualTypeOf<Promise<JsonValue>>();
    expectTypeOf(ctx.merge('m', [], { onError: 'return' })).toEqualTypeOf<
      Promise<Settled<MergeResult, MergeStepError>>
    >();
    expectTypeOf(ctx.merge('m', [])).toEqualTypeOf<Promise<MergeResult>>();
    expectTypeOf(ctx.merge('m', [], { onConflict: 'fail', onError: 'throw' })).toEqualTypeOf<
      Promise<MergeResult>
    >();
    expectTypeOf(ctx.merge('m', [], { onError: mode })).toEqualTypeOf<
      Promise<MergeResult | Settled<MergeResult, MergeStepError>>
    >();
    // @ts-expect-error onError takes only 'throw' or 'return'.
    void ctx.workflow('c', child, input, { onError: 'ignore' });
    // @ts-expect-error onError takes only 'throw' or 'return'.
    void ctx.workflow('n', 'child', null, { onError: 'settle' });
    // @ts-expect-error onError takes only 'throw' or 'return'.
    void ctx.merge('m', [], { onError: 'ignore' });
  };
  expect(check).toBeTypeOf('function');
});

it.each([false, true])(
  'reports a healed step immediately and retains it in the skipped-path error (strict %j)',
  async (strictReplay) => {
    let broken = true;
    const order: string[] = [];
    const harness: Harness = {
      invoke(request) {
        order.push(request.options.prompt);
        if (broken && request.options.prompt === 'primary')
          return Promise.reject(new Error('primary failed'));
        return Promise.resolve(reply);
      },
    };
    const definition = workflow(async (ctx) => {
      try {
        await ctx.claude.text('primary', { prompt: 'primary' });
      } catch {
        await ctx.codex.text('fallback', { prompt: 'fallback' });
      }
      if (broken) throw new Error('tail');
      await ctx.claude.text('later', { prompt: 'later' });
      return 'done';
    });
    await expect(runWorkflow(definition, { ...options(), harness })).rejects.toThrow('tail');
    broken = false;
    order.length = 0;
    const error: unknown = await runWorkflow(definition, {
      ...options(),
      harness,
      resume: true,
      strictReplay,
      onEvent: (event) => {
        if (event.healedStepId) {
          expect(event.skippedStepIds).toEqual(['fallback']);
          order.push(`healed:${event.healedStepId}`);
        }
      },
    }).catch((error: unknown) => error);
    expect(String(error)).toContain(strictReplay ? 'Healed step primary' : 'Healed steps: primary');
    expect(order).toEqual(
      strictReplay ? ['primary', 'healed:primary'] : ['primary', 'healed:primary', 'later'],
    );
    expect((await readRun(options())).replayWarnings?.[0]).toContain('fallback');
  },
);

it('classifies structured errors without guessing from message text', () => {
  expect(errorKind(new Error('timeout rate-limit 429'))).toBe('unknown');
  expect(errorKind(Object.assign(new Error('deadline'), { code: 'ETIMEDOUT' }))).toBe('timeout');
  expect(errorKind(new DOMException('deadline', 'TimeoutError'))).toBe('timeout');
  expect(errorKind(Object.assign(new Error('limit'), { code: 'QUIET_CHOIR_OUTPUT_LIMIT' }))).toBe(
    'output-limit',
  );
  // Node names the failed call: only a missing executable is a process failure, not a missing file.
  for (const code of ['ENOENT', 'EPIPE'])
    for (const [syscall, kind] of [
      ['spawn tool', 'process'],
      ['spawnSync tool', 'process'],
      ['open', 'unknown'],
      ['write', 'unknown'],
      [undefined, 'unknown'],
    ] as const)
      expect(
        errorKind(Object.assign(new Error('failed'), { code, ...(syscall && { syscall }) })),
        `${code} ${String(syscall)}`,
      ).toBe(kind);
  expect(errorKind(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe('unknown');
  expect(errorKind(Object.assign(new Error('denied'), { code: 'EACCES', phase: 'spawn' }))).toBe(
    'process',
  );
  expect(errorKind(Object.assign(new Error('abort'), { code: 'ABORT_ERR' }))).toBe('cancelled');
  expect(errorKind('failure')).toBe('unknown');
});

it('classifies and retries any subprocess launch failure as a process failure', async () => {
  const binary = join(stateDir, 'claude');
  await writeFile(binary, `#!${process.execPath}\n`);
  await chmod(binary, 0o600);
  const harness = new CliHarness({ claudeBinary: binary });
  const calls = vi.spyOn(harness, 'invoke');
  const definition = workflow(async (ctx) => {
    const result = await ctx.claude.text('launch', {
      prompt: 'p',
      onError: 'return',
      retry: { maxAttempts: 2, delayMs: 0, on: ['process'] },
    });
    return result.ok
      ? result.value.output
      : `${result.error.kind}/${String(result.error.attempts)}`;
  });
  expect((await runWorkflow(definition, { ...options(), harness })).output).toBe('process/2');
  expect(calls).toHaveBeenCalledTimes(2);
  const attempts = (await readRun(options())).steps['launch']?.attemptHistory ?? [];
  expect(attempts.map((attempt) => attempt.errorKind)).toEqual(['process', 'process']);
});

it('changes retry filters on an unfinished call without changing its identity', async () => {
  let retry = false;
  const harness = {
    invoke: vi.fn(() =>
      harness.invoke.mock.calls.length < 3
        ? Promise.reject(failure('rate-limit'))
        : Promise.resolve(reply),
    ),
  };
  const definition = workflow(
    async (ctx) =>
      (
        await ctx.claude.text('ask', {
          prompt: 'p',
          retry: { maxAttempts: 2, delayMs: 0, on: retry ? ['rate-limit'] : ['timeout'] },
        })
      ).output,
  );
  await expect(runWorkflow(definition, { ...options(), harness })).rejects.toThrow('rate-limit');
  const fingerprint = (await readRun(options())).steps['ask']?.fingerprint;
  retry = true;
  const result = await runWorkflow(definition, { ...options(), harness, resume: true });
  expect(result.output).toBe('ok');
  expect(result.steps['ask']?.fingerprint).toBe(fingerprint);
  expect(result.steps['ask']?.attemptHistory).toHaveLength(3);
});

it.each([
  [429, null, 'rate-limit'],
  [401, null, 'authentication'],
  [403, null, 'permission'],
  [408, null, 'timeout'],
  [504, null, 'timeout'],
  [null, 'max_turns', 'turn-limit'],
  [null, 'budget_exhausted', 'budget-limit'],
  [400, null, 'invalid-request'],
  [404, null, 'invalid-request'],
  [422, null, 'invalid-request'],
  [500, null, 'overloaded'],
  [502, null, 'overloaded'],
  [503, null, 'overloaded'],
  [529, null, 'overloaded'],
  [418, null, 'unknown'],
  [null, null, 'unknown'],
] as const)(
  'classifies protocol status %j / reason %j as %s',
  (apiStatus, terminalReason, expected) => {
    const error = new HarnessError({
      harness: 'codex',
      exit: { code: 1, signal: null },
      reason: 'error',
      stderr: '',
      stdout: '',
      failure: {
        reason: 'untrusted message',
        apiStatus,
        terminalReason,
        subtype: null,
        sessionId: null,
        usage: null,
      },
    });
    expect(errorKind(error)).toBe(expected);
  },
);

const statusFailure = (
  apiStatus: number,
  kinds: { failure?: ErrorKind; details?: ErrorKind } = {},
) =>
  new HarnessError({
    harness: 'claude',
    exit: { code: 1, signal: null },
    reason: 'error',
    stderr: '',
    stdout: '',
    ...(kinds.details === undefined ? {} : { kind: kinds.details }),
    failure: {
      reason: `HTTP ${String(apiStatus)}`,
      apiStatus,
      terminalReason: 'api_error',
      subtype: null,
      sessionId: null,
      usage: null,
      ...(kinds.failure === undefined ? {} : { kind: kinds.failure }),
    },
  });

it('prefers explicit adapter kinds over the protocol kind and the protocol kind over the status', () => {
  expect(statusFailure(529).kind).toBe('overloaded');
  expect(statusFailure(529, { failure: 'rate-limit' }).kind).toBe('rate-limit');
  expect(statusFailure(529, { failure: 'rate-limit', details: 'process' }).kind).toBe('process');
  expect(errorKind(statusFailure(404, { failure: 'invalid-request', details: 'timeout' }))).toBe(
    'timeout',
  );
});

it('retries transient harness failures once under on transient and never an invalid request', async () => {
  for (const [apiStatus, calls, kinds] of [
    [529, 2, ['overloaded', 'overloaded']],
    [404, 1, ['invalid-request']],
  ] as const) {
    const harness = { invoke: vi.fn(() => Promise.reject(statusFailure(apiStatus))) };
    const definition = workflow(async (ctx) => {
      const result = await ctx.claude.text('ask', {
        prompt: 'p',
        onError: 'return',
        retry: { maxAttempts: 2, delayMs: 0, on: ['transient'] },
      });
      return result.ok ? result.value.output : result.error.kind;
    });
    const runId = `transient-${String(apiStatus)}`;
    const result = await runWorkflow(definition, { ...options(), runId, harness });
    expect(result.output).toBe(kinds[0]);
    expect(harness.invoke).toHaveBeenCalledTimes(calls);
    expect(result.steps['ask']?.attemptHistory?.map((attempt) => attempt.errorKind)).toEqual(kinds);
    // The alias is policy: it persists unexpanded and the saved record validates on read.
    const saved = await readRun({ stateDir, runId });
    expect(saved.steps['ask']?.attemptHistory?.[0]?.policy.retry.on).toEqual(['transient']);
  }
});

it('stops an on-less retry at an invalid request but still retries unknown failures', async () => {
  // Two equal failures would end the retries at the second attempt.
  const words = ['first', 'second', 'third'];
  for (const [name, cause, kind, calls] of [
    ['not-found', () => statusFailure(404), 'invalid-request', 1],
    ['plain', (n: number) => new Error(`flaky ${words[n] ?? ''}`), 'unknown', 3],
    ['same', () => new Error('flaky'), 'unknown', 2],
    ['unavailable', () => statusFailure(503), 'overloaded', 3],
  ] as const) {
    let n = 0;
    const harness = { invoke: vi.fn(() => Promise.reject(cause(n++))) };
    const definition = workflow(async (ctx) => {
      await ctx.codex.text('ask', { prompt: 'p', retry: { maxAttempts: 3, delayMs: 0 } });
      return 'never';
    });
    const runId = `on-less-${name}`;
    await expect(runWorkflow(definition, { ...options(), runId, harness })).rejects.toThrow();
    expect(harness.invoke).toHaveBeenCalledTimes(calls);
    const attempts = (await readRun({ stateDir, runId })).steps['ask']?.attemptHistory ?? [];
    expect(attempts.map((attempt) => attempt.errorKind)).toEqual(Array(calls).fill(kind));
  }
});

it('rejects a missing harness instead of settling it as a failed outcome', async () => {
  const settled: unknown[] = [];
  const definition = workflow(async (ctx) => {
    const first = await ctx.claude.text('x', { prompt: 'p', onError: 'return' });
    settled.push(first);
    return first.ok ? first.value.output : 'failed';
  });
  const events: [string, unknown][] = [];
  await expect(
    runWorkflow(definition, {
      ...options(),
      onEvent: ({ type, errorKind: kind }) => {
        if (kind !== undefined) events.push([type, kind]);
      },
    }),
  ).rejects.toThrow('No harness adapter configured');
  const failed = await readRun(options());
  expect(failed.steps['x']?.status).toBe('failed');
  expect(failed.steps['x']?.attemptHistory).toMatchObject([
    { errorKind: 'configuration', failureOrigin: 'configuration' },
  ]);
  expect(failed.rootCause).toMatchObject({ stepId: 'x', errorKind: 'configuration' });
  expect(events).toEqual([
    ['step.failed', 'configuration'],
    ['run.failed', 'configuration'],
  ]);
  const harness: Harness = { invoke: () => Promise.resolve(reply) };
  const result = await runWorkflow(definition, { ...options(), harness, resume: true });
  expect(settled.at(-1)).toMatchObject({ ok: true });
  expect(result.output).toBe('ok');
});

it('rejects adapter configuration failures instead of settling or retrying them', async () => {
  const binary = join(stateDir, 'claude');
  await writeFile(
    binary,
    `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({type:'result',subtype:'success',result:'',structured_output:{answer:'fixed'}}));\n`,
  );
  await chmod(binary, 0o700);
  const harness = new CliHarness({ claudeBinary: binary });
  const calls = vi.spyOn(harness, 'invoke');
  let schema: z.ZodType = z.array(z.string());
  const definition = workflow(async (ctx) => {
    const result = await ctx.claude.object('shape', {
      prompt: 'p',
      schema,
      // Only Claude Code's own structured output cannot take a list at the root.
      answerBy: 'native',
      onError: 'return',
      retry: { maxAttempts: 3, delayMs: 0 },
    });
    return result.ok ? JSON.stringify(result.value.output) : 'fallback';
  });
  await expect(runWorkflow(definition, { ...options(), harness })).rejects.toThrow(
    'Claude structured output requires an object root',
  );
  expect(calls).toHaveBeenCalledTimes(1);
  const step = (await readRun(options())).steps['shape'];
  expect(step?.status).toBe('failed');
  expect(step?.settledError).toBeUndefined();
  schema = z.object({ answer: z.string() });
  const result = await runWorkflow(definition, { ...options(), harness, resume: true });
  expect(result.output).toBe('{"answer":"fixed"}');
  expect(result.steps['shape']?.status).toBe('completed');
  expect(calls).toHaveBeenCalledTimes(2);
});

it('rejects invalid local modes and retry filters before callbacks run', async () => {
  const action = vi.fn(() => null);
  for (const extra of [{ onError: 'ignore' }, { retry: { maxAttempts: 2, on: ['bogus'] } }]) {
    await expect(
      runWorkflow(
        workflow(async (ctx) => {
          await ctx.step('invalid', {
            input: null,
            schema: z.null(),
            run: action,
            ...extra,
          } as never);
          return 'never';
        }),
        { ...options(), runId: 'invalid' + String('retry' in extra) },
      ),
    ).rejects.toThrow();
  }
  expect(action).not.toHaveBeenCalled();
});

it('replaces a timer race with a durable timeout outcome even when the agent would finish first on resume', async () => {
  const binary = join(stateDir, 'agent');
  await writeFile(
    binary,
    `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("0.157.1"); process.exit(0); }\n${cappedHang}\n`,
  );
  await chmod(binary, 0o700);
  const harness = new CliHarness({ claudeBinary: binary, killGraceMs: 10 });
  const calls = vi.spyOn(harness, 'invoke');
  let tail = true;
  const definition = workflow(async (ctx) => {
    const result = await ctx.claude.text('timed', {
      prompt: 'p',
      timeoutMs: 100,
      onError: 'return',
    });
    const chosen = result.ok ? result.value.output : result.error.kind;
    await ctx.step('use', { input: chosen, schema: z.null(), run: () => null });
    if (tail) throw new Error('tail');
    return chosen;
  });
  await expect(runWorkflow(definition, { ...options(), harness })).rejects.toThrow('tail');
  await writeFile(
    binary,
    `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("0.157.1"); process.exit(0); }\nprocess.stdout.write(JSON.stringify({type:'result',subtype:'success',result:'agent wins now'}));\n`,
  );
  tail = false;
  expect((await runWorkflow(definition, { ...options(), harness, resume: true })).output).toBe(
    'timeout',
  );
  expect(calls).toHaveBeenCalledTimes(1);
});

tracked(
  'saves no outcome of an item or a child whose next work came after the run had failed',
  async ({ stateDir, runs }) => {
    let broken = true;
    let release = (): void => undefined;
    // Resolved once the body has rejected and the runtime has closed it.
    const closed = new Promise<void>((resolve) => {
      release = () => setImmediate(resolve);
    });
    const next = vi.fn(() => 'real');
    const step = (ctx: WorkflowContext, id: string, run: () => string | Promise<string>) =>
      ctx.step(id, { input: null, schema: z.string(), run });
    const slow = (ctx: WorkflowContext, id: string) =>
      step(ctx, `${id}-slow`, () => closed.then(() => 'slow'));
    /** Ask for more work after the slow step, and hide a refusal of it in the given way. */
    const part = async (ctx: WorkflowContext, hide: string): Promise<string> => {
      await slow(ctx, hide);
      const more = () => step(ctx, `${hide}-next`, next);
      switch (hide) {
        case 'value':
          return more().catch(() => 'fallback');
        case 'error':
          return more().catch(() => {
            throw new Error('it went wrong');
          });
        default:
          return (await ctx.map('more', ['a'], { concurrency: 1 }, more)).join();
      }
    };
    const child = defineWorkflow({
      name: 'part',
      version: '1',
      input: z.string(),
      output: z.string(),
      run: part,
    });
    const definition = defineWorkflow({
      name: 'closed',
      version: '1',
      input: z.null(),
      output: z.json(),
      children: [child],
      run: async (ctx) => {
        try {
          return (await Promise.all([
            step(ctx, 'other', () => {
              if (broken) throw new Error('other failed');
              return 'other';
            }),
            ctx.map(
              'items',
              ['value', 'error', 'map'],
              { onError: 'return', concurrency: 3 },
              (hide) => part(ctx, hide),
            ),
            ctx.workflow('child-value', child, 'value', { onError: 'return' }),
            ctx.workflow('child-error', child, 'error', { onError: 'return' }),
            ctx.workflow('child', child, 'value'),
          ])) as never;
        } finally {
          release();
        }
      },
    });
    const run = { stateDir, runId: 'closed', input: null };
    await expect(runs.run(definition, run)).rejects.toThrow('other failed');
    expect(next).not.toHaveBeenCalled();
    const saved = await readRun(run);
    expect(saved).toMatchObject({ status: 'failed', rootCause: { stepId: 'other' } });
    expect(saved.steps['items/0/value-slow']?.status).toBe('completed');
    expect(saved.maps?.['items']?.items.map(({ status, outcome }) => [status, outcome])).toEqual(
      Array.from({ length: 3 }, () => ['running', null]),
    );
    expect(
      Object.values(saved.children ?? {}).map(({ status, settled }) => [status, settled]),
    ).toEqual(Array.from({ length: 3 }, () => ['failed', undefined]));

    broken = false;
    const real = { ok: true, value: 'real' };
    expect(await runs.run(definition, { ...run, resume: true })).toMatchObject({
      status: 'completed',
      output: ['other', [real, real, real], real, real, 'real'],
    });
  },
);

tracked.for([
  ['another item', false],
  ['the body', true],
] as const)(
  'saves no outcome of an item that waits for a step of %s which came after the run had failed',
  async ([, outside], { stateDir, runs }) => {
    let broken = true;
    let release = (): void => undefined;
    // Resolved once the body has rejected and the runtime has closed it.
    const closed = new Promise<void>((resolve) => {
      release = () => setImmediate(resolve);
    });
    const definition = defineWorkflow({
      name: 'shared',
      version: '1',
      input: z.null(),
      output: z.json(),
      run: async (ctx) => {
        const step = (id: string, run: () => string | Promise<string>) =>
          ctx.step(id, { input: null, schema: z.string(), run });
        let shared: Promise<string> | undefined;
        const start = () => (shared ??= step('shared', () => 'shared'));
        const started = outside
          ? closed.then(() => {
              start().catch(() => undefined);
            })
          : undefined;
        try {
          return await Promise.all([
            step('other', () => {
              if (broken) throw new Error('other failed');
              return 'other';
            }),
            ctx.map('items', ['a', 'b'], { onError: 'return', concurrency: 2 }, async (id) => {
              await step(`${id}-slow`, () => closed.then(() => 'slow'));
              await started;
              return start().catch(() => 'fallback');
            }),
          ]);
        } finally {
          release();
        }
      },
    });
    const run = { stateDir, runId: 'shared', input: null };
    await expect(runs.run(definition, run)).rejects.toThrow('other failed');
    const saved = await readRun(run);
    expect(saved.maps?.['items']?.items).toMatchObject([
      { status: 'running', outcome: null },
      { status: 'running', outcome: null },
    ]);
    broken = false;
    const done = { ok: true, value: 'shared' };
    expect(await runs.run(definition, { ...run, resume: true })).toMatchObject({
      status: 'completed',
      output: ['other', [done, done]],
    });
  },
);

tracked.for([
  ['the refusal', 'throw', false],
  ['the refusal', 'return', false],
  ['an error of its own after the refusal', 'throw', true],
] as const)(
  'lets the running step of a sibling finish when an item ends with %s (onError %s, cancelSiblings)',
  async ([, onError, hidden], { stateDir, runs }) => {
    let broken = true;
    let close = (): void => undefined;
    // Resolved once the body has rejected and the runtime has closed it.
    const closed = new Promise<void>((resolve) => {
      close = () => setImmediate(resolve);
    });
    let refuse = (): void => undefined;
    // Resolved well after the item that was refused has rejected.
    const refused = new Promise<void>((resolve) => {
      refuse = () => setTimeout(resolve, 50);
    });
    const definition = workflow(async (ctx) => {
      try {
        await Promise.all([
          ctx.step('other', {
            input: null,
            schema: z.string(),
            run: () => {
              if (broken) throw new Error('other failed');
              return 'other';
            },
          }),
          ctx.map(
            'items',
            ['short', 'long'],
            { concurrency: 2, cancelSiblings: true, onError },
            async (id) => {
              await ctx.step(id, {
                input: null,
                schema: z.string(),
                run: async ({ signal }) => {
                  if (broken) await (id === 'short' ? closed : refused);
                  signal.throwIfAborted();
                  return id;
                },
              });
              const next = ctx.step(`${id}-next`, {
                input: null,
                schema: z.null(),
                run: () => null,
              });
              next.catch(refuse);
              return hidden
                ? next.catch(() => {
                    throw new Error('it went wrong');
                  })
                : next;
            },
          ),
        ]);
        return 'done';
      } finally {
        close();
      }
    });
    const run = { stateDir, runId: 'siblings', input: null };
    await expect(runs.run(definition, run)).rejects.toThrow('other failed');
    const { steps } = await readRun(run);
    expect(
      Object.fromEntries(Object.entries(steps).map(([id, { status }]) => [id, status])),
    ).toEqual({ other: 'failed', 'items/0/short': 'completed', 'items/1/long': 'completed' });
    broken = false;
    expect(await runs.run(definition, { ...run, resume: true })).toMatchObject({
      status: 'completed',
      output: 'done',
    });
  },
);

tracked(
  'saves the failure of an item whose own step failed after the run had failed',
  async ({ stateDir, runs }) => {
    let release = (): void => undefined;
    const closed = new Promise<void>((resolve) => {
      release = () => setImmediate(resolve);
    });
    const definition = workflow(async (ctx) => {
      const step = (id: string, run: () => string | Promise<string>) =>
        ctx.step(id, { input: null, schema: z.string(), run });
      try {
        await Promise.all([
          step('other', () => {
            throw new Error('other failed');
          }),
          ctx.map('items', ['a'], { onError: 'return', concurrency: 1 }, () =>
            Promise.all([
              step('own', () =>
                closed.then(() => {
                  throw new Error('own failed');
                }),
              ),
              step('slow', () => closed.then(() => 'slow')).then(() =>
                step('next', () => 'next').catch(() => 'fallback'),
              ),
            ]),
          ),
        ]);
        return 'done';
      } finally {
        release();
      }
    });
    await expect(runs.run(definition, { ...options(), stateDir })).rejects.toThrow('other failed');
    expect((await readRun({ stateDir, runId: 'outcomes' })).maps?.['items']?.items).toMatchObject([
      { status: 'completed', outcome: { ok: false, error: { stepId: 'items/0/own' } } },
    ]);
  },
);
