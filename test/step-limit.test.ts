// The limit on the sessions of one agent step, and the rule about two equal failures (#23), in runs.
// The counting rules themselves are the table in test/step-sessions.test.ts.
import { describe, expect } from 'vitest';
import {
  ConfigurationError,
  defineWorkflow,
  HarnessError,
  readRun,
  RunBudgetExceededError,
  RunInterruptedError,
  WorkflowRunError,
  z,
  type AttemptRecord,
  type ErrorKind,
  type Harness,
  type RunOptions,
  type RunRecord,
  type WorkflowContext,
} from '../src/index.js';
import { parseRunBudget } from '../src/cli/run-budget.js';
import { runNextCommands } from '../src/workflow/loader/next-commands.js';
import { it, type RunScope } from './setup/state-dir.js';

const usage = (costUsd: number | null) => ({ inputTokens: null, outputTokens: null, costUsd });

function failure(kind: ErrorKind, reason: string, costUsd: number | null = 7.5): HarnessError {
  return new HarnessError({
    harness: 'claude',
    kind,
    exit: { code: 1, signal: null },
    failure: null,
    reason,
    stderr: '',
    stdout: '',
    ...(costUsd === null ? {} : { usage: usage(costUsd) }),
  });
}

const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
  defineWorkflow({
    name: 'step-limit',
    version: '1',
    input: z.null(),
    output: z.unknown(),
    run: body,
  });

/** An adapter that ends each session as `end` says, and lists the prompts it got. */
function agent(
  end: (session: number, prompt: string, signal: AbortSignal) => unknown,
): Harness & { readonly prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    async invoke(request, context) {
      const { prompt } = request.options;
      prompts.push(prompt);
      const session = prompts.filter((other) => other === prompt).length;
      const result = await end(session, prompt, context.signal);
      if (result instanceof Error) throw result;
      return { text: typeof result === 'string' ? result : 'ok', sessionId: null, usage: usage(1) };
    },
  };
}

/** A failure that no earlier session of the step had. */
const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
const different = (kind: ErrorKind = 'process') =>
  agent((session) => failure(kind, `failed ${String(words[session - 1])}`));

const plan = workflow((ctx) => ctx.claude.text('plan', { prompt: 'plan' }));

/** Run the definition, then resume it `resumes` times; every execution may fail. */
async function executions(
  runs: RunScope,
  definition: ReturnType<typeof workflow>,
  options: RunOptions,
  resumes: number,
): Promise<{ readonly errors: unknown[]; readonly record: RunRecord }> {
  const errors: unknown[] = [];
  for (let n = 0; n <= resumes; n++)
    errors.push(
      await runs.run(definition, { ...options, ...(n === 0 ? {} : { resume: true }) }).then(
        () => null,
        (error: unknown) => error,
      ),
    );
  return {
    errors,
    record: await readRun({ stateDir: options.stateDir ?? '', runId: options.runId }),
  };
}

const options = (stateDir: string, harness: Harness): RunOptions => ({
  stateDir,
  runId: 'r',
  input: null,
  harness,
  launch: { entrypoint: '/w.ts', tsconfig: null },
});

const cause = (error: unknown): unknown =>
  error instanceof WorkflowRunError ? error.cause : undefined;
const attempts = (record: RunRecord, step: string): readonly AttemptRecord[] =>
  record.steps[step]?.attemptHistory ?? [];

describe('three sessions per step', () => {
  it('refuses the fourth before it starts, and says what to change', async ({ stateDir, runs }) => {
    const harness = different();
    const { errors, record } = await executions(runs, plan, options(stateDir, harness), 3);
    expect(harness.prompts).toHaveLength(3);
    const stop = cause(errors[3]);
    expect(stop).toBeInstanceOf(RunBudgetExceededError);
    expect((stop as Error).message).toBe(
      'Step plan has had 3 sessions ($22.50): process, process, process. Not starting another. Find and fix what stopped plan, then pass --max-step-agent-attempts 4.',
    );
    expect(record).toMatchObject({
      status: 'failed',
      runBudget: { maxStepAgentAttempts: 3 },
      budgetStop: { stepId: 'plan', metric: 'maxStepAgentAttempts', limit: 3, observed: 3 },
      recoveryCause: { kind: 'budget', flag: '--max-step-agent-attempts' },
    });
    // The refusal adds no attempt.
    expect(record.steps['plan']).toMatchObject({ status: 'failed', attempts: 3 });
    expect(record.recoveryHint).toBe(
      'Resume with --resume and the higher limit once the cause is fixed. Completed steps are reused.',
    );
  });

  it('offers the change and the flag as soon as a plain resume would be refused', async ({
    stateDir,
    runs,
  }) => {
    const { record } = await executions(runs, plan, options(stateDir, different()), 1);
    const command = (flags: string[]) =>
      ['quiet-choir', 'workflow', 'resume', 'r', '--state-dir', stateDir, ...flags] as const;
    // One session is left. A process failure may pass, but nothing says so.
    expect(runNextCommands(record, 'failed', stateDir)).toEqual([
      {
        why: 'Find and fix what stopped plan first, then resume. It failed with kind process. A new session would probably fail the same way. Completed steps are reused.',
        argv: command(['--accept-code-change']),
      },
    ]);
    const last = await executions(
      runs,
      plan,
      { ...options(stateDir, different()), resume: true },
      0,
    );
    // The new adapter starts over with its words, so this third failure equals the first, not the second.
    expect(cause(last.errors[0])).not.toBeInstanceOf(RunBudgetExceededError);
    expect(last.record.recoveryHint).toContain('--max-step-agent-attempts 4');
    // The runtime cannot see that the cause is fixed, so only the flag admits another session.
    expect(runNextCommands(last.record, 'failed', stateDir)).toEqual([
      {
        why: 'Find and fix what stopped plan first, then resume. It failed with kind process. The step has no session left, so this raises its limit. Completed steps are reused.',
        argv: command(['--max-step-agent-attempts', '4']),
      },
    ]);
  });

  it('keeps a raised limit for later resumes, and null admits any number', async ({
    stateDir,
    runs,
  }) => {
    const harness = different();
    const base = options(stateDir, harness);
    await executions(runs, plan, base, 2);
    const raised = { ...base, resume: true, maxStepAgentAttempts: 5 };
    await executions(runs, plan, raised, 0);
    const { errors, record } = await executions(runs, plan, { ...base, resume: true }, 1);
    expect(harness.prompts).toHaveLength(5);
    expect(cause(errors[1])).toBeInstanceOf(RunBudgetExceededError);
    expect(record.runBudget?.maxStepAgentAttempts).toBe(5);
    const off = { ...base, resume: true, maxStepAgentAttempts: null };
    expect(
      (await executions(runs, plan, off, 1)).record.runBudget?.maxStepAgentAttempts,
    ).toBeNull();
    expect(harness.prompts).toHaveLength(7);
    // A policy reset brings the default back.
    const reset = await executions(runs, plan, { ...base, resume: true, policyReset: true }, 0);
    expect(reset.record.runBudget?.maxStepAgentAttempts).toBe(3);
    expect(harness.prompts).toHaveLength(7);
  });

  it('lets retry.maxAttempts above the limit win, and refuses the first plain resume after it', async ({
    stateDir,
    runs,
  }) => {
    const harness = different();
    const retrying = workflow((ctx) =>
      ctx.claude.text('plan', { prompt: 'plan', retry: { maxAttempts: 5, delayMs: 0 } }),
    );
    const { errors, record } = await executions(runs, retrying, options(stateDir, harness), 1);
    expect(harness.prompts).toHaveLength(5);
    expect(cause(errors[0])).toBeInstanceOf(HarnessError);
    expect(cause(errors[1])).toBeInstanceOf(RunBudgetExceededError);
    expect(record.budgetStop).toMatchObject({ limit: 5, observed: 5 });
    expect(record.error).toContain('--max-step-agent-attempts 6');
  });

  it('starts a new count for a changed prompt and for a higher limit that was hit', async ({
    stateDir,
    runs,
  }) => {
    const harness = agent(() => failure('turn-limit', 'out of turns'));
    const base = options(stateDir, harness);
    await executions(runs, plan, base, 1);
    expect(harness.prompts).toHaveLength(2);
    const higher = { ...base, resume: true, policy: [{ match: 'plan', maxTurns: 40 }] };
    await executions(runs, plan, higher, 0);
    expect(harness.prompts).toHaveLength(3);
    const edited = workflow((ctx) => ctx.claude.text('plan', { prompt: 'better plan' }));
    const { record } = await executions(runs, edited, { ...base, resume: true }, 2);
    expect(harness.prompts.slice(3)).toEqual(['better plan', 'better plan']);
    expect(record.budgetStop?.metric).toBe('maxStepAgentAttempts');
  });

  it('starts at zero in a fork', async ({ stateDir, runs }) => {
    const harness = different();
    const base = options(stateDir, harness);
    await executions(runs, plan, base, 2);
    const fork = await executions(runs, plan, { ...base, runId: 'f', forkFrom: { runId: 'r' } }, 0);
    expect(harness.prompts).toHaveLength(4);
    expect(cause(fork.errors[0])).toBeInstanceOf(HarnessError);
  });
});

describe('two equal failures in a row', () => {
  const broken = agent(() => '{"items":[{"id":"T9"}]}');
  const schema = z.object({
    items: z.array(z.object({ id: z.string() })).superRefine((items, context) => {
      items.forEach((item, index) => {
        if (item.id !== 'T1')
          context.addIssue({
            code: 'custom',
            path: [index, 'id'],
            message: `${item.id} should be numbered`,
          });
      });
    }),
  });

  it('stops retries and resumes at two sessions', async ({ stateDir, runs }) => {
    broken.prompts.length = 0;
    const typed = workflow((ctx) =>
      ctx.claude.value('plan', {
        prompt: 'plan',
        schema,
        retry: { maxAttempts: 3, delayMs: 0, on: ['schema'] },
      }),
    );
    const { errors, record } = await executions(runs, typed, options(stateDir, broken), 1);
    expect(broken.prompts).toHaveLength(2);
    // The retries end with the step's own failure; the resume is refused.
    expect(cause(errors[0])).toBeInstanceOf(z.ZodError);
    expect(record.error).toBe(
      'Step plan failed twice in the same way (items.*.id: T# should be numbered). 2 sessions, $2.00. Change the prompt or schema of plan, or pass --max-step-agent-attempts 4.',
    );
    const next = runNextCommands(record, 'failed', stateDir);
    expect(next[0]?.why).toMatch(/^Change the prompt or schema of plan first, then resume\./u);
    expect(next[1]?.argv.slice(-2)).toEqual(['--max-step-agent-attempts', '4']);
    // The flag it names admits the session.
    const admitted = { ...options(stateDir, broken), resume: true, maxStepAgentAttempts: 4 };
    await executions(runs, typed, admitted, 0);
    expect(broken.prompts).toHaveLength(4);
  });

  it('settles the second failure of a call with onError return', async ({ stateDir, runs }) => {
    broken.prompts.length = 0;
    const settled = workflow(async (ctx) => {
      const answer = await ctx.claude.value('plan', {
        prompt: 'plan',
        schema,
        onError: 'return',
        retry: { maxAttempts: 5, delayMs: 0, on: ['schema'] },
      });
      return answer.ok ? null : answer.error.attempts;
    });
    const result = await runs.run(settled, options(stateDir, broken));
    expect(result).toMatchObject({ status: 'completed', output: 2 });
    expect(broken.prompts).toHaveLength(2);
  });

  it('cannot be hidden by a catch or a settled map, and points a catch to onError', async ({
    stateDir,
    runs,
  }) => {
    const harness = agent((_, prompt) => (prompt === 'plan' ? failure('process', 'same') : 'ok'));
    const catching = workflow(async (ctx) => {
      await ctx.map(
        'work',
        ['plan'],
        { concurrency: 1, onError: 'return', key: (item) => item, version: '1' },
        async () => {
          try {
            return await ctx.claude.text('plan', { prompt: 'plan' });
          } catch {
            return 'fallback';
          }
        },
      );
      return null;
    });
    const base = options(stateDir, harness);
    // Every execution pays for the caught failure again; the third one ends well otherwise.
    let tail = 2;
    const plain = workflow(async (ctx) => {
      await ctx.claude.text('plan', { prompt: 'plan' }).catch(() => 'fallback');
      if (tail-- > 0) throw new Error('tail');
      return null;
    });
    const { errors, record } = await executions(runs, plain, base, 2);
    expect(harness.prompts).toHaveLength(2);
    expect(cause(errors[2])).toBeInstanceOf(RunBudgetExceededError);
    expect(record.error).toContain("onError: 'return' saves it");
    // A refusal inside a settled map item fails the run too.
    harness.prompts.length = 0;
    const map = { ...base, runId: 'm', maxStepAgentAttempts: 1 };
    const interrupted = new AbortController();
    const stopping = agent((_, prompt) => {
      if (prompt !== 'plan') return 'ok';
      interrupted.abort(new RunInterruptedError('stop'));
      return failure('process', 'same');
    });
    await executions(runs, catching, { ...map, harness: stopping, signal: interrupted.signal }, 0);
    const again = await executions(runs, catching, { ...map, resume: true }, 0);
    expect(harness.prompts).toEqual([]);
    expect(cause(again.errors[0])).toBeInstanceOf(RunBudgetExceededError);
    expect(again.record.status).toBe('failed');
  });
});

describe('what a session stopped from outside costs its step', () => {
  const hang = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(signal.reason as Error);
      });
    });

  it('spares the sibling of a failing step, and says why it ended', async ({ stateDir, runs }) => {
    // Both sessions are open before `bad` fails, each time in another way.
    let open: () => void = () => undefined;
    let opened = Promise.resolve();
    const harness = agent(async (session, prompt, signal) => {
      if (prompt === 'good') {
        open();
        return hang(signal);
      }
      await opened;
      return failure('process', `failed ${String(words[session - 1])}`);
    });
    const both = workflow(async (ctx) => {
      opened = new Promise((resolve) => {
        open = resolve;
      });
      await ctx.map('work', ['bad', 'good'], { concurrency: 2, cancelSiblings: true }, (prompt) =>
        ctx.claude.text(prompt, { prompt }),
      );
      return null;
    });
    const { errors, record } = await executions(runs, both, options(stateDir, harness), 3);
    expect(harness.prompts.filter((prompt) => prompt === 'bad')).toHaveLength(3);
    expect(record.budgetStop?.stepId).toBe('work/0/bad');
    expect(cause(errors[2])).not.toBeInstanceOf(RunBudgetExceededError);
    expect(attempts(record, 'work/1/good').map((attempt) => attempt.endedBy)).toEqual([
      'other-failure',
      'other-failure',
      'other-failure',
    ]);
    expect(attempts(record, 'work/0/bad').map((attempt) => attempt.endedBy)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('counts an interruption, and not a cancelled run', async ({ stateDir, runs }) => {
    /** Stop four executions for `reason`; only the first `sessions` of them open a session. */
    const stopped = async (runId: string, reason: Error, sessions: number) => {
      const harness = agent((_session, _prompt, signal) => hang(signal));
      const base = { ...options(stateDir, harness), runId };
      for (let n = 0; n < 4; n++) {
        const controller = new AbortController();
        const running = executions(
          runs,
          plan,
          { ...base, signal: controller.signal, ...(n === 0 ? {} : { resume: true }) },
          0,
        );
        while (harness.prompts.length <= n && n < sessions) await new Promise(setImmediate);
        // A refused execution ends by itself.
        if (n < sessions) controller.abort(reason);
        await running;
      }
      return { harness, record: await readRun({ stateDir, runId }) };
    };
    const tick = await stopped('i', new RunInterruptedError('Tick timeout reached.'), 3);
    expect(tick.harness.prompts).toHaveLength(3);
    expect(attempts(tick.record, 'plan').map((attempt) => attempt.endedBy)).toEqual([
      'interruption',
      'interruption',
      'interruption',
    ]);
    expect(tick.record.error).toContain('3 sessions (cost unknown): interrupted, interrupted');
    const cancelled = await stopped('c', new Error('workflow cancel'), 4);
    expect(cancelled.harness.prompts).toHaveLength(4);
    expect(cancelled.record.status).toBe('cancelled');
    expect(attempts(cancelled.record, 'plan').map((attempt) => attempt.endedBy)).toEqual([
      'cancellation',
      'cancellation',
      'cancellation',
      'cancellation',
    ]);
  });

  it('does not count an attempt in which no agent ran', async ({ stateDir, runs }) => {
    const missing = agent(() =>
      Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT', phase: 'spawn' }),
    );
    const spawn = await executions(runs, plan, options(stateDir, missing), 4);
    expect(missing.prompts).toHaveLength(5);
    expect(attempts(spawn.record, 'plan').every(({ endedBy }) => endedBy === 'no-session')).toBe(
      true,
    );
    const refusing = agent(() => new ConfigurationError('bad option'));
    const refused = await executions(runs, plan, { ...options(stateDir, refusing), runId: 'x' }, 4);
    expect(refusing.prompts).toHaveLength(5);
    expect(attempts(refused.record, 'plan')[0]).toMatchObject({
      endedBy: 'no-session',
      errorKind: 'configuration',
    });
    // Without a process runner no checkout can be prepared, so the harness is never called.
    const isolated = workflow((ctx) =>
      ctx.claude.text('plan', { prompt: 'plan', worktree: true, retry: { maxAttempts: 2 } }),
    );
    const never = different();
    const checkout = await executions(
      runs,
      isolated,
      { ...options(stateDir, never), runId: 'w' },
      3,
    );
    expect(never.prompts).toEqual([]);
    expect(
      checkout.errors.map(cause).some((error) => error instanceof RunBudgetExceededError),
    ).toBe(false);
  });

  it('does not count a rate limit before any work, and counts one after some', async ({
    stateDir,
    runs,
  }) => {
    const refused = agent(() => failure('rate-limit', 'busy', 0));
    await executions(runs, plan, options(stateDir, refused), 4);
    expect(refused.prompts).toHaveLength(5);
    const midway = agent(() => failure('rate-limit', 'busy', 4));
    const { record } = await executions(
      runs,
      plan,
      { ...options(stateDir, midway), runId: 'm' },
      4,
    );
    expect(midway.prompts).toHaveLength(3);
    expect(record.error).toContain('3 sessions ($12.00): rate-limit, rate-limit, rate-limit');
  });
});

it('lets running sessions finish before the refusal ends an uncapped run', async ({
  stateDir,
  runs,
}) => {
  const ended: string[] = [];
  let start: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const harness = agent(async (_session, prompt) => {
    if (prompt === 'plan') return failure('process', 'failed');
    start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    ended.push(prompt);
    return 'ok';
  });
  const base = { ...options(stateDir, harness), maxStepAgentAttempts: 1 };
  // The step has had its only session before the other one starts.
  const alone = workflow(async (ctx) => {
    await ctx.map('work', ['long', 'plan'], { concurrency: 2 }, async (id) =>
      id === 'plan' ? ctx.claude.text(id, { prompt: id }) : null,
    );
    return null;
  });
  await executions(runs, alone, base, 0);
  const together = workflow(async (ctx) => {
    await ctx.map(
      'work',
      ['long', 'plan'],
      { concurrency: 2, cancelSiblings: true },
      async (id) => {
        if (id === 'plan') await started;
        return ctx.claude.text(id, { prompt: id });
      },
    );
    return null;
  });
  const { errors, record } = await executions(runs, together, { ...base, resume: true }, 0);
  // `cancelSiblings` would have stopped the long session, had the refusal not waited for it.
  expect(errors[0]).toMatchObject({ stepId: 'work/1/plan' });
  expect(record.budgetStop).toMatchObject({ metric: 'maxStepAgentAttempts', limit: 1 });
  expect(ended).toEqual(['long']);
  expect(record.steps['work/0/long']?.status).toBe('completed');
});

describe('the flag', () => {
  it('takes a positive integer or off', () => {
    const parse = (value: string) => parseRunBudget(undefined, undefined, undefined, value);
    expect(parse('4')).toEqual({ maxStepAgentAttempts: 4 });
    expect(parse('off')).toEqual({ maxStepAgentAttempts: null });
    for (const value of ['0', '-1', '2.5', 'many', ''])
      expect(() => parse(value)).toThrow('--max-step-agent-attempts must be a positive integer');
  });
});
