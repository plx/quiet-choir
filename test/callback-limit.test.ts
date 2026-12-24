// StepDefinition.timeoutMs (#955): the time limit of a local step's callback.
import { setTimeout as delay } from 'node:timers/promises';

import { describe, expect, vi } from 'vitest';

import {
  ConfigurationError,
  defineWorkflow,
  readRun,
  WorkflowRunError,
  z,
  type ProcessRunner,
  type StepContext,
  type StepDefinition,
  type WorkflowContext,
} from '../src/index.js';
import { it } from './setup/state-dir.js';

const LIMIT = 40;
const options = (stateDir: string) => ({ stateDir, runId: 'run', input: null });
const workflow = <T>(run: (ctx: WorkflowContext) => Promise<T>, output: z.ZodType<T>) =>
  defineWorkflow({ name: 'limit', version: '1', input: z.null(), output, run: run as never });
/** Keep the event loop from running anything, as `execFileSync` does. */
const block = (ms: number): void => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};
const step = (run: (context: StepContext) => Promise<string> | string) => ({
  input: null,
  schema: z.string(),
  run,
});
/** A callback that works until its signal aborts, and then throws the reason. */
const untilStopped = async ({ signal }: StepContext): Promise<string> => {
  await delay(60_000, undefined, { signal });
  return 'late';
};
/** A process runner whose command ends only when its signal aborts, which it notes. */
function hangingRunner() {
  const stopped: string[] = [];
  const runner: ProcessRunner = {
    run: (_request, { stepId, signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          stopped.push(stepId);
          reject(Object.assign(new Error('npm invocation cancelled.'), { code: 'ABORT_ERR' }));
        });
      }),
  };
  return { stopped, runner };
}

describe('the time limit of a callback', () => {
  const endings: Readonly<Record<string, (context: StepContext) => Promise<string>>> = {
    'throws the reason of its signal': untilStopped,
    'ends after a command that the limit stopped': async ({ exec }) => {
      await exec(['npm', 'test']);
      return 'unreachable';
    },
    'returns a value all the same': (context) => untilStopped(context).catch(() => 'cut short'),
    'ignores its signal': () => delay(LIMIT * 3).then(() => 'late'),
    'blocks the event loop past the limit': () => {
      block(LIMIT * 2);
      return Promise.resolve('late');
    },
    'blocks the event loop after it has waited': async () => {
      await delay(1);
      block(LIMIT * 2);
      return 'late';
    },
  };
  it.for(Object.entries(endings))(
    'fails the attempt with kind timeout when the callback %s',
    async ([ending, run], { stateDir, runs }) => {
      const { stopped, runner: processRunner } = hangingRunner();
      const definition = workflow(
        (ctx) => ctx.step('slow', { ...step(run), timeoutMs: LIMIT }),
        z.string(),
      );
      const message = `Step slow exceeded its ${String(LIMIT)}ms time limit.`;
      await expect(runs.run(definition, { ...options(stateDir), processRunner })).rejects.toThrow(
        message,
      );
      expect(stopped).toEqual(ending.includes('command') ? ['slow'] : []);
      const record = await readRun(options(stateDir));
      expect(record).toMatchObject({
        status: 'failed',
        rootCause: { stepId: 'slow', errorKind: 'timeout' },
        steps: { slow: { status: 'failed', output: null, error: message } },
      });
      expect(record.steps['slow']?.attemptHistory).toMatchObject([
        {
          status: 'failed',
          errorKind: 'timeout',
          policy: { timeoutMs: LIMIT },
          sources: { timeoutMs: 'call-site' },
        },
      ]);
    },
  );

  it('does not hide a configuration failure whose cleanup took too long', async ({
    stateDir,
    runs,
  }) => {
    let calls = 0;
    const definition = workflow(
      (ctx) =>
        ctx.step('slow', {
          ...step(async () => {
            calls++;
            try {
              throw new ConfigurationError('No package registry is configured.');
            } finally {
              await delay(LIMIT * 3);
            }
          }),
          timeoutMs: LIMIT,
          retry: { maxAttempts: 2, delayMs: 1 },
          onError: 'return',
        }),
      z.json() as never,
    );
    await expect(runs.run(definition, options(stateDir))).rejects.toThrow('No package registry');
    expect(calls).toBe(1);
    // Not saved as an outcome, so a resume runs the step again once this is corrected.
    expect((await readRun(options(stateDir))).steps['slow']).toMatchObject({
      status: 'failed',
      output: null,
      attemptHistory: [{ errorKind: 'configuration' }],
    });
  });

  it('is new for each attempt, and follows retry and onError as any timeout does', async ({
    stateDir,
    runs,
  }) => {
    const limited = (failures: number) => {
      let calls = 0;
      return {
        ...step((context) => (++calls > failures ? 'done' : untilStopped(context))),
        timeoutMs: LIMIT,
        retry: { maxAttempts: 2, delayMs: 1, on: ['transient'] },
        onError: 'return',
      } as const;
    };
    const definition = workflow(
      (ctx) => Promise.all([ctx.step('once', limited(1)), ctx.step('always', limited(2))]),
      z.array(z.json()) as never,
    );
    expect(await runs.run(definition, options(stateDir))).toMatchObject({
      output: [
        { ok: true, value: 'done' },
        { ok: false, error: { kind: 'timeout', attempts: 2 } },
      ],
    });
  });

  it('leaves a callback that ends in time alone', async ({ stateDir, runs }) => {
    let signal: AbortSignal | undefined;
    const definition = workflow(async (ctx) => {
      await ctx.step('quick', {
        ...step((context) => {
          signal = context.signal;
          return 'quick';
        }),
        timeoutMs: LIMIT,
      });
      return ctx.step(
        'next',
        step(() => delay(LIMIT * 2).then(() => 'next')),
      );
    }, z.string());
    expect((await runs.run(definition, options(stateDir))).output).toBe('next');
    expect(signal?.aborted).toBe(false);
  });

  it('is policy: a saved step replays under another limit or none', async ({ stateDir, runs }) => {
    const run = vi.fn(() => 'saved');
    let timeoutMs: number | undefined = 1000;
    let broken = true;
    const definition = workflow(async (ctx) => {
      const value = await ctx.step('saved', { ...step(run), timeoutMs });
      if (broken) throw new Error('later');
      return value;
    }, z.string());
    await expect(runs.run(definition, options(stateDir))).rejects.toThrow('later');
    const { fingerprint } = (await readRun(options(stateDir))).steps['saved'] ?? {};
    for (timeoutMs of [2000, undefined]) {
      await expect(runs.run(definition, { ...options(stateDir), resume: true })).rejects.toThrow(
        'later',
      );
    }
    broken = false;
    const resumed = await runs.run(definition, { ...options(stateDir), resume: true });
    expect(resumed.output).toBe('saved');
    expect(run).toHaveBeenCalledTimes(1);

    const plain = workflow((ctx) => ctx.step('saved', step(run)), z.string());
    const other = await runs.run(plain, { ...options(stateDir), runId: 'plain' });
    expect(other.steps['saved']?.fingerprint).toBe(fingerprint);
  });

  it('is not set by a policy rule for every kind of step', async ({ stateDir, runs }) => {
    const definition = workflow(
      (ctx) =>
        ctx.step(
          'slow',
          step(() => delay(LIMIT).then(() => 'done')),
        ),
      z.string(),
    );
    const result = await runs.run(definition, {
      ...options(stateDir),
      policy: [{ match: '**', timeoutMs: 1 }],
    });
    expect(result.output).toBe('done');
    expect(result.steps['slow']?.attemptHistory?.[0]?.policy).not.toHaveProperty('timeoutMs');
  });

  it('leaves a cancelled step cancelled when it passes afterwards', async ({ stateDir, runs }) => {
    const controller = new AbortController();
    const definition = workflow(
      (ctx) =>
        ctx.step('slow', {
          ...step(() => {
            controller.abort(new Error('Stop.'));
            return delay(LIMIT * 2).then(() => {
              throw new Error('stopped at last');
            });
          }),
          timeoutMs: LIMIT,
        }),
      z.string(),
    );
    await expect(
      runs.run(definition, { ...options(stateDir), signal: controller.signal }),
    ).rejects.toBeInstanceOf(WorkflowRunError);
    expect(await readRun(options(stateDir))).toMatchObject({
      status: 'cancelled',
      steps: { slow: { status: 'cancelled' } },
    });
  });

  it.for([0, -1, 1.5, 2 ** 31, Number.NaN, '5'])(
    'refuses %s before the callback runs',
    async (timeoutMs, { stateDir, runs }) => {
      const run = vi.fn(() => 'no');
      const definition = workflow(
        (ctx) => ctx.step('bad', { ...step(run), timeoutMs } as unknown as StepDefinition<string>),
        z.string(),
      );
      await expect(runs.run(definition, options(stateDir))).rejects.toThrow(
        'timeoutMs must be a positive integer',
      );
      expect(run).not.toHaveBeenCalled();
    },
  );
});

it('lets a running callback go on with its commands after the run has failed', async ({
  stateDir,
  runs,
}) => {
  let release = (): void => undefined;
  const closed = new Promise<void>((resolve) => {
    release = () => setImmediate(resolve);
  });
  const commands = vi.fn();
  const processRunner: ProcessRunner = {
    run: ({ command }) => {
      commands(command);
      return Promise.resolve({
        code: 0,
        signal: null,
        stdout: 'ran',
        stderr: '',
        truncated: false,
        durationMs: 1,
      });
    },
  };
  const definition = workflow(async (ctx) => {
    try {
      return await Promise.all([
        ctx.step(
          'fails',
          step(() => Promise.reject(new Error('it failed'))),
        ),
        ctx.step(
          'suite',
          step(async ({ exec, reportUsage }) => {
            await closed;
            const { stdout } = await exec(['npm', 'test']);
            reportUsage({ inputTokens: 1, outputTokens: 1, costUsd: null });
            return stdout as string;
          }),
        ),
      ]);
    } finally {
      release();
    }
  }, z.array(z.string()));
  await expect(runs.run(definition, { ...options(stateDir), processRunner })).rejects.toThrow(
    'it failed',
  );
  expect(commands).toHaveBeenCalledTimes(1);
  expect(await readRun(options(stateDir))).toMatchObject({
    status: 'failed',
    steps: { suite: { status: 'completed', output: 'ran' } },
  });
});
