// RunOptions.drainSignal, which `workflow tick` aborts at its deadline (#23, ADR 0029): nothing new
// starts, while agent calls and commands that run finish and are saved as usual.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, vi } from 'vitest';

import {
  defineWorkflow,
  HarnessError,
  NodeProcessRunner,
  readRun,
  RunInterruptedError,
  WorkflowRunError,
  z,
  type Harness,
  type ProcessRunner,
  type RunOptions,
  type WorkflowContext,
} from '../src/index.js';
import { WorktreeGit } from '../src/worktrees/git.js';
import { testInvocation } from './harness-invocation.js';
import { reply } from './setup/reply.js';
import { it } from './setup/state-dir.js';

/** `vi.waitFor` with room for a loaded machine. */
const until = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000 });

/** Agent sessions and commands that a test ends by step ID, and that stop when their signal aborts. */
function sessions() {
  const started: string[] = [];
  const aborted: string[] = [];
  const open = new Map<string, { resolve: (text: string) => void; reject: (e: unknown) => void }>();
  const run = (id: string, signal: AbortSignal): Promise<string> => {
    started.push(id);
    return new Promise((resolve, reject) => {
      open.set(id, { resolve, reject });
      signal.addEventListener('abort', () => {
        aborted.push(id);
        reject(signal.reason as Error);
      });
    });
  };
  const harness: Harness = {
    // Stands in for the built-in adapters, so a typed call reports, as it does by default.
    kind: 'cli',
    invoke: async ({ stepId }, invocation) => ({
      ...(await reply(await run(stepId, invocation.signal), invocation)),
      usage: { inputTokens: null, outputTokens: null, costUsd: 1 },
    }),
  };
  const processRunner: ProcessRunner = {
    run: async (_request, { stepId, signal }) => ({
      code: 0,
      signal: null,
      stdout: await run(stepId, signal),
      stderr: '',
      truncated: false,
      durationMs: 1,
    }),
  };
  return {
    started,
    aborted,
    harness,
    processRunner,
    running: (...ids: string[]) =>
      until(() => {
        expect(started).toEqual(expect.arrayContaining(ids));
      }),
    finish: (id: string, text = 'ok') => open.get(id)?.resolve(text),
    fail: (id: string) =>
      open.get(id)?.reject(
        new HarnessError({
          harness: 'claude',
          kind: 'turn-limit',
          exit: { code: 1, signal: null },
          failure: null,
          reason: 'out of turns',
          stderr: '',
          stdout: '',
          usage: { inputTokens: null, outputTokens: null, costUsd: 7 },
        }),
      ),
  };
}

const workflow = <T>(run: (ctx: WorkflowContext) => Promise<T>, output: z.ZodType<T>) =>
  defineWorkflow({
    name: 'drain',
    version: '1',
    strictProfiles: false,
    input: z.null(),
    output,
    run: run as never,
  });
const ask = (ctx: WorkflowContext, id: string) =>
  ctx.claude.value(id, { prompt: id, schema: z.string() });
const local = (ctx: WorkflowContext, id: string, run = () => 'local') =>
  ctx.step(id, { input: null, schema: z.string(), run });
/** A local step that waits for its own signal, as a callback without a time limit. */
const untilStopped = (ctx: WorkflowContext, id: string) =>
  ctx.step(id, {
    input: null,
    schema: z.string(),
    run: ({ signal }) =>
      new Promise<string>((_, reject) => {
        signal.addEventListener('abort', () => {
          reject(signal.reason as Error);
        });
      }),
  });

// Runs in this process, with file I/O only. The timeout leaves room for the waits above.
describe('drainSignal', { timeout: 60_000 }, () => {
  const setup = (stateDir: string) => {
    const work = sessions();
    const drain = new AbortController();
    const options = (more: Partial<RunOptions> = {}): RunOptions => ({
      runId: 'run',
      stateDir,
      input: null,
      harness: work.harness,
      processRunner: work.processRunner,
      ...more,
    });
    return {
      work,
      options,
      drainSignal: drain.signal,
      drain: () => {
        drain.abort(new RunInterruptedError('Deadline.'));
      },
      saved: () => readRun({ stateDir, runId: 'run' }),
    };
  };
  const json = (text: string) => JSON.stringify(text);

  it('lets a running agent call finish, starts nothing after it, and resumes with the next step', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const after = vi.fn(() => 'after');
    const definition = workflow(async (ctx) => {
      const plan = await ask(ctx, 'plan');
      return `${plan}, ${await local(ctx, 'after', after)}`;
    }, z.string());
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('plan');
    drain();
    // The session goes on until it ends by itself.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(work.aborted).toEqual([]);
    work.finish('plan', json('planned'));
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    expect(after).not.toHaveBeenCalled();
    const record = await saved();
    expect(record).toMatchObject({
      status: 'suspended',
      interruptedBy: { reason: 'Deadline.' },
      error: null,
      rootCause: null,
      steps: { plan: { status: 'completed', attempts: 1 } },
    });
    expect(record.steps['plan']?.attemptHistory).toMatchObject([
      { status: 'completed', usage: { costUsd: 1 } },
    ]);
    // The deadline did not end this session, so nothing says that it was interrupted.
    expect(record.steps['plan']?.attemptHistory?.[0]).not.toHaveProperty('endedBy');
    expect(record.steps['after']).toBeUndefined();
    expect(record.nextWakeAt).toBeLessThanOrEqual(Date.now());

    expect(await runs.run(definition, options({ resume: true }))).toMatchObject({
      status: 'completed',
      output: 'planned, after',
    });
    expect(work.started).toEqual(['plan']);
  });

  it('lets a running command finish, but stops a local callback at once', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const definition = workflow(async (ctx) => {
      await Promise.all([ctx.exec('suite', ['npm', 'test']), untilStopped(ctx, 'callback')]);
      return null;
    }, z.null());
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('suite');
    await until(async () => {
      expect((await saved()).steps['callback']?.status).toBe('running');
    });
    drain();
    await until(async () => {
      expect((await saved()).steps['callback']?.status).toBe('cancelled');
    });
    expect(await saved()).toMatchObject({
      status: 'running',
      steps: { suite: { status: 'running' } },
    });
    work.finish('suite');
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    expect(work.aborted).toEqual([]);
    expect(await saved()).toMatchObject({
      status: 'suspended',
      interruptedBy: { reason: 'Deadline.' },
      steps: { suite: { status: 'completed' }, callback: { status: 'cancelled' } },
    });
  });

  it('captures the worktree of a call that was let finish', async ({ cwd, runs }) => {
    const real = new NodeProcessRunner();
    const git = (...args: string[]) =>
      new WorktreeGit(real).text(join(cwd, 'repo'), args, testInvocation());
    await mkdir(join(cwd, 'repo'));
    await git('init', '-q', '-b', 'main');
    await git('config', 'user.name', 'test');
    await git('config', 'user.email', 'test@localhost');
    await git('commit', '-q', '--allow-empty', '-m', 'base');
    const { work, options, drain, drainSignal, saved } = setup(join(cwd, 'state'));
    const harness: Harness = {
      invoke: async (request, invocation) => {
        const response = await work.harness.invoke(request, invocation);
        await writeFile(join(request.cwd, 'made.txt'), 'made');
        return response;
      },
    };
    const definition = workflow(async (ctx) => {
      await ctx.claude.text('edit', { prompt: 'edit', worktree: true });
      return local(ctx, 'after');
    }, z.string());
    const run = runs.run(
      definition,
      options({
        cwd: join(cwd, 'repo'),
        worktrees: { root: join(cwd, 'caches') },
        processRunner: real,
        harness,
        drainSignal,
      }),
    );
    await work.running('edit');
    drain();
    work.finish('edit');
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    expect(await saved()).toMatchObject({
      status: 'suspended',
      steps: {
        edit: {
          status: 'completed',
          output: {
            worktree: { commit: expect.any(String) as unknown, files: [{ path: 'made.txt' }] },
          },
        },
      },
    });
  });

  it('completes a run whose last step was let finish', async ({ stateDir, runs }) => {
    const { work, options, drain, drainSignal } = setup(stateDir);
    const definition = workflow((ctx) => ask(ctx, 'last'), z.string());
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('last');
    drain();
    work.finish('last', json('done'));
    expect(await run).toMatchObject({ status: 'completed', output: 'done' });
  });

  it.for([
    [
      'catches a refusal',
      async (ctx: WorkflowContext) => {
        await ask(ctx, 'plan');
        return local(ctx, 'after').catch(() => 'fallback');
      },
    ],
    [
      'reads ctx.signal',
      async (ctx: WorkflowContext) => {
        await ask(ctx, 'plan');
        return ctx.signal.aborted ? 'cut short' : 'whole';
      },
    ],
  ] as const)(
    'suspends, and never completes, a run whose body %s',
    async ([, body], { stateDir, runs }) => {
      const { work, options, drain, drainSignal, saved } = setup(stateDir);
      const definition = workflow(body, z.string());
      const run = runs.run(definition, options({ drainSignal }));
      await work.running('plan');
      drain();
      work.finish('plan', json('planned'));
      await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
      expect(await saved()).toMatchObject({ status: 'suspended', output: null });
      expect((await runs.run(definition, options({ resume: true }))).status).toBe('completed');
    },
  );

  const replaced = async (
    ctx: WorkflowContext,
    options?: (cause: unknown) => ErrorOptions,
  ): Promise<string> => {
    await ask(ctx, 'plan');
    return local(ctx, 'after').catch((cause: unknown) => {
      throw new Error('after failed', options?.(cause));
    });
  };
  it.for([
    [
      'with the refusal as its cause',
      (ctx: WorkflowContext) => replaced(ctx, (cause) => ({ cause })),
    ],
    ['without a cause', (ctx: WorkflowContext) => replaced(ctx)],
    [
      'in a map',
      async (ctx: WorkflowContext): Promise<string> =>
        (await ctx.map('items', ['a'], { concurrency: 1 }, () => replaced(ctx))).join(),
    ],
    [
      'and one that forgets to await the refused step',
      async (ctx: WorkflowContext): Promise<string> => {
        await ask(ctx, 'plan');
        void local(ctx, 'after');
        return 'local';
      },
    ],
  ] as const)(
    'suspends, and never fails, a run whose body replaces a refusal by its own error, %s',
    async ([, body], { stateDir, runs }) => {
      const { work, options, drain, drainSignal, saved } = setup(stateDir);
      const definition = workflow(body, z.string());
      const run = runs.run(definition, options({ drainSignal }));
      await until(() => {
        expect(work.started).toHaveLength(1);
      });
      const [plan = ''] = work.started;
      drain();
      work.finish(plan, json('planned'));
      await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
      const record = await saved();
      expect(record).toMatchObject({
        status: 'suspended',
        interruptedBy: { reason: 'Deadline.' },
        error: null,
        rootCause: null,
      });
      expect(record.nextWakeAt).toBeLessThanOrEqual(Date.now());
      expect(await runs.run(definition, options({ resume: true }))).toMatchObject({
        status: 'completed',
        output: 'local',
      });
      expect(work.started).toEqual([plan]);
    },
  );

  it.for([
    [
      'its own error when nothing was left out',
      async (ctx: WorkflowContext): Promise<string> => {
        await Promise.all([ask(ctx, 'plan'), ask(ctx, 'other')]);
        throw new Error('bad plan');
      },
      { error: 'bad plan', rootCause: { stepId: null } },
    ],
    [
      'the failure of a call beside a refusal that the body caught',
      async (ctx: WorkflowContext): Promise<string> => {
        await Promise.all([
          ask(ctx, 'plan').then(() => local(ctx, 'after').catch(() => 'fallback')),
          ask(ctx, 'other').then(() => {
            throw new Error('unreachable');
          }),
        ]);
        return 'done';
      },
      { rootCause: { stepId: 'other', errorKind: 'turn-limit' } },
    ],
  ] as const)(
    'fails a run after the drain for %s',
    async ([title, body, expected], { stateDir, runs }) => {
      const { work, options, drain, drainSignal, saved } = setup(stateDir);
      const run = runs.run(workflow(body, z.string()), options({ drainSignal, agentLimit: 2 }));
      await work.running('plan', 'other');
      drain();
      work.finish('plan', json('planned'));
      await until(async () => {
        expect((await saved()).steps['plan']?.status).toBe('completed');
      });
      if (title.startsWith('its own')) work.finish('other', json('ok'));
      else work.fail('other');
      await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
      expect(await saved()).toMatchObject({ status: 'failed', ...expected });
    },
  );

  it.for([undefined, { maxRunAgentAttempts: 10 }])(
    'refuses a call that still waits for a slot (caps %j)',
    async (caps, { stateDir, runs }) => {
      const { work, options, drain, drainSignal, saved } = setup(stateDir);
      const definition = workflow(
        (ctx) => ctx.map('calls', ['a', 'b'], { concurrency: 2 }, (id) => ask(ctx, id)),
        z.array(z.string()),
      );
      const run = runs.run(definition, options({ drainSignal, agentLimit: 1, ...caps }));
      await until(() => {
        expect(work.started).toHaveLength(1);
      });
      const [first = ''] = work.started;
      drain();
      work.finish(first, json('first'));
      await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
      expect(work.started).toEqual([first]);
      const record = await saved();
      expect(record).toMatchObject({
        status: 'suspended',
        steps: { [first]: { status: 'completed' } },
      });
      // Without a cap the refused attempt is saved, but no agent ran in it, so it is no session.
      const [other = ''] = ['a', 'b'].filter((id) => id !== first);
      for (const attempt of record.steps[other]?.attemptHistory ?? [])
        expect(attempt.endedBy).toBe('no-session');
    },
  );

  it('retries no failed attempt, and fails the run when no attempt is left', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const definition = (maxAttempts: number) =>
      workflow(
        (ctx) =>
          ctx.claude.value('plan', {
            prompt: 'plan',
            schema: z.string(),
            retry: { maxAttempts, delayMs: 1, on: ['turn-limit'] },
          }),
        z.string(),
      );
    const first = runs.run(definition(2), options({ drainSignal }));
    await work.running('plan');
    drain();
    work.fail('plan');
    await expect(first).rejects.toBeInstanceOf(WorkflowRunError);
    expect(work.started).toEqual(['plan']);
    const retryable = await saved();
    expect(retryable.status).toBe('suspended');
    expect(retryable.steps['plan']?.attemptHistory).toMatchObject([
      { status: 'failed', errorKind: 'turn-limit', usage: { costUsd: 7 } },
    ]);
    // It failed by itself, so it counts as a session that did, and not as an interrupted one.
    expect(retryable.steps['plan']?.attemptHistory?.[0]).not.toHaveProperty('endedBy');

    const again = setup(stateDir);
    const second = runs.run(
      definition(1),
      again.options({ resume: true, drainSignal: again.drainSignal }),
    );
    await again.work.running('plan');
    again.drain();
    again.work.fail('plan');
    await expect(second).rejects.toBeInstanceOf(WorkflowRunError);
    expect(await saved()).toMatchObject({
      status: 'failed',
      rootCause: { stepId: 'plan', errorKind: 'turn-limit' },
    });
  });

  it('saves the outcome of a settled map item that was let finish, and starts no further item', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const definition = workflow(
      (ctx) =>
        ctx.map(
          'calls',
          ['good', 'bad', 'later'],
          { onError: 'return', concurrency: 2 },
          async (id) => ask(ctx, id),
        ),
      z.array(z.json()) as never,
    );
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('calls/0/good', 'calls/1/bad');
    drain();
    work.finish('calls/0/good', json('fine'));
    work.fail('calls/1/bad');
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    const record = await saved();
    expect(record.status).toBe('suspended');
    expect(record.maps?.['calls']?.items).toMatchObject([
      { status: 'completed', outcome: { ok: true, value: 'fine' } },
      { status: 'completed', outcome: { ok: false, error: { stepId: 'calls/1/bad' } } },
      { status: 'running' },
    ]);

    const resumed = runs.run(definition, options({ resume: true }));
    await work.running('calls/2/later');
    work.finish('calls/2/later', json('late'));
    expect(await resumed).toMatchObject({
      status: 'completed',
      output: [{ ok: true, value: 'fine' }, { ok: false }, { ok: true, value: 'late' }],
    });
    expect(work.started.sort()).toEqual(['calls/0/good', 'calls/1/bad', 'calls/2/later']);
  });

  it('never saves a fallback for refused work as the outcome of a map item or a child', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const part = async (ctx: WorkflowContext, id: string, hide: 'error' | 'value') => {
      await ask(ctx, id);
      return local(ctx, `${id}-after`).catch(() => {
        if (hide === 'error') throw new Error('it went wrong');
        return 'fallback';
      });
    };
    const child = defineWorkflow({
      name: 'part',
      version: '1',
      strictProfiles: false,
      input: z.enum(['error', 'value']),
      output: z.string(),
      run: (ctx, hide) => part(ctx, 'call', hide),
    });
    const definition = defineWorkflow({
      name: 'drain',
      version: '1',
      strictProfiles: false,
      input: z.null(),
      output: z.json(),
      children: [child],
      run: (ctx) =>
        Promise.all([
          ctx.map(
            'items',
            ['error', 'value'] as const,
            { onError: 'return', concurrency: 2 },
            (hide) => part(ctx, `item-${hide}`, hide),
          ),
          ctx.workflow('child-error', child, 'error', { onError: 'return' }),
          ctx.workflow('child-value', child, 'value', { onError: 'return' }),
        ]) as never,
    });
    const run = runs.run(definition, options({ drainSignal, agentLimit: 4 }));
    const ids = [
      'items/0/item-error',
      'items/1/item-value',
      'child-error/call',
      'child-value/call',
    ];
    await work.running(...ids);
    drain();
    for (const id of ids) work.finish(id, json('ok'));
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    const record = await saved();
    expect(record.status).toBe('suspended');
    expect(record.maps?.['items']?.items.map(({ outcome }) => outcome)).toEqual([null, null]);
    expect(Object.values(record.children ?? {}).map(({ settled }) => settled)).toEqual([
      undefined,
      undefined,
    ]);

    const done = { ok: true, value: 'local' };
    expect(await runs.run(definition, options({ resume: true }))).toMatchObject({
      status: 'completed',
      output: [[done, done], done, done],
    });
    expect(work.started).toHaveLength(4);
  });

  it('does not save the fallback of a child that caught a signal either', async ({
    stateDir,
    runs,
  }) => {
    const { options, saved } = setup(stateDir);
    const child = defineWorkflow({
      name: 'part',
      version: '1',
      input: z.null(),
      output: z.string(),
      run: (ctx) => untilStopped(ctx, 'callback').catch(() => 'fallback'),
    });
    const definition = defineWorkflow({
      name: 'drain',
      version: '1',
      input: z.null(),
      output: z.json(),
      children: [child],
      run: async (ctx) => {
        await ctx.workflow('kid', child, null, { onError: 'return' });
        return null;
      },
    });
    const signal = new AbortController();
    const run = runs.run(definition, options({ signal: signal.signal }));
    await until(async () => {
      expect((await saved()).steps['kid/callback']?.status).toBe('running');
    });
    signal.abort(new RunInterruptedError('Interrupted by SIGINT.'));
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    const record = await saved();
    expect(record.status).toBe('suspended');
    expect(record.children?.['kid']?.settled).toBeUndefined();
  });

  it('keeps a sibling session of a cancelSiblings map when an item is refused its next step', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const definition = workflow(
      (ctx) =>
        ctx.map(
          'calls',
          ['short', 'long'],
          { concurrency: 2, cancelSiblings: true },
          async (id) => {
            await ask(ctx, id);
            return local(ctx, `${id}-after`);
          },
        ),
      z.array(z.string()),
    );
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('calls/0/short', 'calls/1/long');
    drain();
    work.finish('calls/0/short', json('ok'));
    await until(async () => {
      expect((await saved()).steps['calls/0/short']?.status).toBe('completed');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(work.aborted).toEqual([]);
    work.finish('calls/1/long', json('ok'));
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    expect(await saved()).toMatchObject({
      status: 'suspended',
      steps: { 'calls/1/long': { status: 'completed' } },
    });
  });

  it('keeps a sibling session when an item waits for a step that another item was refused', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const definition = workflow((ctx) => {
      let shared: Promise<string> | undefined;
      return ctx.map(
        'calls',
        ['first', 'second', 'long'],
        { concurrency: 3, cancelSiblings: true },
        async (id) => {
          await ask(ctx, id);
          // The refused step belongs to the item that asked for it first.
          return (shared ??= local(ctx, 'shared'));
        },
      );
    }, z.array(z.string()));
    const run = runs.run(definition, options({ drainSignal, agentLimit: 3 }));
    await work.running('calls/0/first', 'calls/1/second', 'calls/2/long');
    drain();
    for (const id of ['calls/0/first', 'calls/1/second']) {
      work.finish(id, json('ok'));
      await until(async () => {
        expect((await saved()).steps[id]?.status).toBe('completed');
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(work.aborted).toEqual([]);
    work.finish('calls/2/long', json('ok'));
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    expect(await saved()).toMatchObject({
      status: 'suspended',
      steps: { 'calls/2/long': { status: 'completed' } },
    });
  });

  /** A body whose first branch is refused its next step while the second branch still works. */
  const besideRefused = <T>(second: (ctx: WorkflowContext) => Promise<T>) => {
    let ended = (): void => undefined;
    // The runtime closes the body right after it has ended, without any I/O in between.
    const closed = new Promise<void>((resolve) => {
      ended = () => {
        setImmediate(resolve);
      };
    });
    const definition = workflow(
      async (ctx) => {
        try {
          const [, value] = await Promise.all([
            ask(ctx, 'plan').then(() => local(ctx, 'after')),
            second(ctx),
          ]);
          return value;
        } finally {
          ended();
        }
      },
      z.json() as unknown as z.ZodType<T>,
    );
    return { definition, closed };
  };

  it.for([
    ['a step', (ctx: WorkflowContext) => local(ctx, 'next')],
    ['a phase', (ctx: WorkflowContext) => ctx.phase('Next', () => local(ctx, 'next'))],
    ['a bound scope', (ctx: WorkflowContext) => local(ctx.within('sub'), 'next')],
    ['a wait', (ctx: WorkflowContext) => ctx.sleep('nap', 3_600_000).then(() => 'slept')],
    ['a map', (ctx: WorkflowContext) => ctx.map('m', [1], { concurrency: 1 }, () => ask(ctx, 'x'))],
  ] as const)(
    'keeps a sibling session of a cancelSiblings map when an item asks for %s after the body has ended',
    async ([, next], { stateDir, runs }) => {
      const { work, options, drain, drainSignal, saved } = setup(stateDir);
      const { definition, closed } = besideRefused((ctx) =>
        ctx.map(
          'calls',
          ['short', 'long'],
          { concurrency: 2, cancelSiblings: true },
          async (id) => {
            await ask(ctx, id);
            return next(ctx);
          },
        ),
      );
      const run = runs.run(definition, options({ drainSignal, agentLimit: 3 }));
      await work.running('plan', 'calls/0/short', 'calls/1/long');
      drain();
      work.finish('plan', json('planned'));
      await closed;
      work.finish('calls/0/short', json('ok'));
      await until(async () => {
        expect((await saved()).steps['calls/0/short']?.status).toBe('completed');
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(work.aborted).toEqual([]);
      work.finish('calls/1/long', json('ok'));
      await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
      expect(await saved()).toMatchObject({
        status: 'suspended',
        steps: { 'calls/1/long': { status: 'completed' } },
      });
    },
  );

  it('never saves a fallback for work that was refused after the body had ended', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const { definition, closed } = besideRefused((ctx) =>
      ctx.map(
        'items',
        ['step', 'phase'] as const,
        { onError: 'return', concurrency: 2 },
        async (kind) => {
          await ask(ctx, kind);
          const next = () => local(ctx, `${kind}-after`);
          try {
            return await (kind === 'step' ? next() : ctx.phase('Next', next));
          } catch {
            return 'fallback';
          }
        },
      ),
    );
    const run = runs.run(definition, options({ drainSignal, agentLimit: 3 }));
    await work.running('plan', 'items/0/step', 'items/1/phase');
    drain();
    work.finish('plan', json('planned'));
    await closed;
    work.finish('items/0/step', json('ok'));
    work.finish('items/1/phase', json('ok'));
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    const record = await saved();
    expect(record.status).toBe('suspended');
    expect(record.maps?.['items']?.items).toMatchObject([
      { status: 'running', outcome: null },
      { status: 'running', outcome: null },
    ]);
    const done = { ok: true, value: 'local' };
    expect(await runs.run(definition, options({ resume: true }))).toMatchObject({
      status: 'completed',
      output: [done, done],
    });
    expect(work.started).toHaveLength(3);
  });

  it.for([
    ['of another item', false],
    ['of the body', true],
  ] as const)(
    'never saves the fallback of an item that waits for a refused or stopped step %s',
    async ([, outside], { stateDir, runs }) => {
      const { work, options, drain, drainSignal, saved } = setup(stateDir);
      const gate = new AbortController();
      const definition = workflow(async (ctx) => {
        const step = () =>
          ctx.step('shared', {
            input: null,
            schema: z.string(),
            run: ({ signal }) =>
              gate.signal.aborted
                ? 'shared'
                : new Promise<string>((_, reject) => {
                    signal.addEventListener('abort', () => {
                      reject(signal.reason as Error);
                    });
                  }),
          });
        // Outside the map, the deadline stops the step; inside it, the step is refused.
        let shared = outside ? step() : undefined;
        shared?.catch(() => undefined);
        return ctx.map('calls', ['a', 'b'], { onError: 'return', concurrency: 2 }, async (id) => {
          await ask(ctx, id);
          return (shared ??= step()).catch(() => 'fallback');
        });
      }, z.json());
      const run = runs.run(definition, options({ drainSignal, agentLimit: 2 }));
      await work.running('calls/0/a', 'calls/1/b');
      drain();
      gate.abort();
      work.finish('calls/0/a', json('ok'));
      work.finish('calls/1/b', json('ok'));
      await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
      const record = await saved();
      expect(record.status).toBe('suspended');
      expect(record.maps?.['calls']?.items).toMatchObject([
        { status: 'running', outcome: null },
        { status: 'running', outcome: null },
      ]);
      const done = { ok: true, value: 'shared' };
      expect(await runs.run(definition, options({ resume: true }))).toMatchObject({
        status: 'completed',
        output: [done, done],
      });
      expect(work.started).toHaveLength(2);
    },
  );

  it('lets a callback with a time limit finish, with the commands that it still starts', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    // The suite goes on after the body has ended, because the other branch is refused its next step.
    const { definition, closed } = besideRefused(async (ctx) => {
      const suite = await ctx.step('suite', {
        input: null,
        schema: z.string(),
        timeoutMs: 60_000,
        run: async ({ exec, signal }) => {
          await exec(['npm', 'ci']);
          await exec(['npm', 'test']);
          return signal.aborted ? 'stopped' : 'whole';
        },
      });
      return `${suite}, ${await local(ctx, 'report')}`;
    });
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('plan', 'suite');
    drain();
    work.finish('plan', json('planned'));
    await closed;
    work.finish('suite');
    await until(() => {
      expect(work.started.filter((id) => id === 'suite')).toHaveLength(2);
    });
    work.finish('suite');
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    const record = await saved();
    expect(record).toMatchObject({
      status: 'suspended',
      interruptedBy: { reason: 'Deadline.' },
      steps: { suite: { status: 'completed', attempts: 1, output: 'whole' } },
    });
    expect(record.steps['report']).toBeUndefined();
    expect(await runs.run(definition, options({ resume: true }))).toMatchObject({
      status: 'completed',
      output: 'whole, local',
    });
    expect(work.started.filter((id) => id === 'suite')).toHaveLength(2);
  });

  it('stops a callback with a time limit when a signal follows the drain', async ({
    stateDir,
    runs,
  }) => {
    const { options, drain, drainSignal, saved } = setup(stateDir);
    const signal = new AbortController();
    const started = vi.fn();
    const definition = workflow(
      (ctx) =>
        ctx.step('suite', {
          input: null,
          schema: z.string(),
          timeoutMs: 60_000,
          run: ({ signal: stop }) => {
            started();
            return new Promise<string>((_, reject) => {
              stop.addEventListener('abort', () => {
                reject(stop.reason as Error);
              });
            });
          },
        }),
      z.string(),
    );
    const run = runs.run(definition, options({ drainSignal, signal: signal.signal }));
    await until(() => {
      expect(started).toHaveBeenCalled();
    });
    drain();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await saved()).steps['suite']?.status).toBe('running');
    signal.abort(new RunInterruptedError('Interrupted by SIGINT.'));
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    expect(await saved()).toMatchObject({
      status: 'suspended',
      interruptedBy: { reason: 'Interrupted by SIGINT.' },
      steps: { suite: { status: 'cancelled' } },
    });
  });

  it('settles a child whose session failed after the drain', async ({ stateDir, runs }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const child = defineWorkflow({
      name: 'part',
      version: '1',
      strictProfiles: false,
      input: z.null(),
      output: z.string(),
      run: (ctx) => ask(ctx, 'call'),
    });
    const definition = defineWorkflow({
      name: 'drain',
      version: '1',
      input: z.null(),
      output: z.json(),
      children: [child],
      run: (ctx) => ctx.workflow('kid', child, null, { onError: 'return' }) as never,
    });
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('kid/call');
    drain();
    work.fail('kid/call');
    const outcome = { ok: false, error: { kind: 'turn-limit', stepId: 'kid/call' } };
    expect(await run).toMatchObject({ status: 'completed', output: outcome });
    expect((await saved()).children?.['kid']?.settled).toMatchObject({ outcome });
  });

  it('suspends until the reset when the usage window stopped the run before the drain', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const resetsAt = Math.ceil(Date.now() / 1000) + 3600;
    const windows = { five_hour: { utilization: 0.9, resetsAt } };
    const harness: Harness = {
      invoke: async (request, invocation) => ({
        ...(await work.harness.invoke(request, invocation)),
        diagnostics: { rateLimit: { status: 'allowed', type: null, resetsAt: null, windows } },
      }),
    };
    const asked = vi.fn();
    const definition = workflow(async (ctx) => {
      const refused = ask(ctx, 'first').then(() => {
        asked();
        return ask(ctx, 'refused');
      });
      await Promise.all([refused, ask(ctx, 'long')]);
      return null;
    }, z.null());
    const run = runs.run(
      definition,
      options({ drainSignal, harness, agentLimit: 2, maxWindowUtilization: 0.5 }),
    );
    await work.running('first', 'long');
    work.finish('first', json('ok'));
    await until(() => {
      expect(asked).toHaveBeenCalled();
    });
    // The window stops the call at once, and the refusal then waits for the running session.
    await new Promise((resolve) => setTimeout(resolve, 50));
    drain();
    work.finish('long', json('ok'));
    expect(await run).toMatchObject({ status: 'suspended', nextWakeAt: resetsAt * 1000 });
    const record = await saved();
    expect(record).toMatchObject({ status: 'suspended', steps: { long: { status: 'completed' } } });
    expect(record.interruptedBy).toBeUndefined();
    expect(work.started.sort()).toEqual(['first', 'long']);
  });

  it('parks a wait beside a running call, and suspends until the wait is due', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const observe = vi.fn(() => Promise.resolve({ done: false as const }));
    const definition = workflow(async (ctx) => {
      await Promise.all([
        ask(ctx, 'plan'),
        ctx.poll('ci', {
          input: null,
          schema: z.null(),
          // Due within a second, so without the drain the run stays live and checks on.
          every: 100,
          timeoutMs: 3_600_000,
          observe,
        }),
      ]);
      return null;
    }, z.null());
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('plan');
    await until(() => {
      expect(observe.mock.calls.length).toBeGreaterThan(1);
    });
    drain();
    const checks = observe.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(observe.mock.calls.length).toBe(checks);
    work.finish('plan', json('planned'));
    expect(await run).toMatchObject({ status: 'suspended' });
    const record = await saved();
    expect(record).toMatchObject({
      status: 'suspended',
      steps: { plan: { status: 'completed' }, ci: { status: 'waiting' } },
    });
    expect(record.interruptedBy).toBeUndefined();
    expect(record.nextWakeAt).toBe(record.steps['ci']?.wait?.nextCheckAt);
  });

  it('fails a run whose call fails beside a wait or a question, and leaves no due run to tick', async ({
    stateDir,
    runs,
  }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const definition = workflow(async (ctx) => {
      await Promise.all([
        ask(ctx, 'plan'),
        ctx.sleep('nap', 3_600_000),
        ctx.ask('go', { prompt: 'Go?', schema: z.boolean() }),
      ]);
      return null;
    }, z.null());
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('plan');
    drain();
    work.fail('plan');
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    expect(await saved()).toMatchObject({ status: 'failed', rootCause: { stepId: 'plan' } });
  });

  it('opens no wait after the drain', async ({ stateDir, runs }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    const definition = workflow(async (ctx) => {
      await ask(ctx, 'plan');
      await ctx.sleep('nap', 3_600_000);
      return null;
    }, z.null());
    const run = runs.run(definition, options({ drainSignal }));
    await work.running('plan');
    drain();
    work.finish('plan', json('planned'));
    await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
    const record = await saved();
    expect(record.steps['nap']).toBeUndefined();
    expect(record).toMatchObject({ status: 'suspended', interruptedBy: { reason: 'Deadline.' } });
  });

  it.for([
    ['a signal', () => new RunInterruptedError('Interrupted by SIGINT.'), 'suspended'],
    ['a cancel', () => new Error('Cancelled.'), 'cancelled'],
  ] as const)(
    'stops the running session when %s follows the drain',
    async ([, reason, status], { stateDir, runs }) => {
      const { work, options, drain, drainSignal, saved } = setup(stateDir);
      const signal = new AbortController();
      const definition = workflow(async (ctx) => {
        await Promise.all([ask(ctx, 'plan'), untilStopped(ctx, 'callback')]);
        return null;
      }, z.null());
      const run = runs.run(definition, options({ drainSignal, signal: signal.signal }));
      await work.running('plan');
      await until(async () => {
        expect((await saved()).steps['callback']?.status).toBe('running');
      });
      drain();
      await until(async () => {
        expect((await saved()).steps['callback']?.status).toBe('cancelled');
      });
      expect(work.aborted).toEqual([]);
      signal.abort(reason());
      await expect(run).rejects.toBeInstanceOf(WorkflowRunError);
      expect(work.aborted).toEqual(['plan']);
      const record = await saved();
      expect(record.status).toBe(status);
      expect(record.interruptedBy?.reason ?? record.error).toBe(reason().message);
    },
  );

  it('starts nothing when the drain began before the run', async ({ stateDir, runs }) => {
    const { work, options, drain, drainSignal, saved } = setup(stateDir);
    drain();
    const definition = workflow((ctx) => ask(ctx, 'plan'), z.string());
    await expect(runs.run(definition, options({ drainSignal }))).rejects.toBeInstanceOf(
      WorkflowRunError,
    );
    expect(work.started).toEqual([]);
    expect(await saved()).toMatchObject({ status: 'suspended', steps: {} });
  });
});
