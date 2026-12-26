// The limit on the sessions of one agent step, and the rule about two equal failures (#23), in runs.
// The counting rules themselves are the table in test/step-sessions.test.ts.
import { cp } from 'node:fs/promises';
import { basename, join } from 'node:path';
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
  type WorkflowEvent,
} from '../src/index.js';
import { parseRunBudget } from '../src/cli/run-budget.js';
import { runNextCommands } from '../src/workflow/loader/next-commands.js';
import { reply } from './setup/reply.js';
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
    // Stands in for the built-in adapters, so a typed call reports, as it does by default.
    kind: 'cli',
    prompts,
    async invoke(request, context) {
      const { prompt } = request.options;
      prompts.push(prompt);
      const session = prompts.filter((other) => other === prompt).length;
      const result = await end(session, prompt, context.signal);
      if (result instanceof Error) throw result;
      const answered = await reply(typeof result === 'string' ? result : 'ok', context);
      return { ...answered, usage: usage(1) };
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

/** Wait until `signal` aborts, as a harness does that ends its program then. */
const hang = (signal: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => {
      reject(signal.reason as Error);
    });
  });

/** A promise with its resolver, for a harness that waits for the test or the other way round. */
function gate(): { readonly open: () => void; readonly opened: Promise<void> } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const command = (stateDir: string, ...flags: string[]) => [
  'quiet-choir',
  'workflow',
  'resume',
  'r',
  '--state-dir',
  stateDir,
  ...flags,
];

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
    // One session is left. The cause lies outside the workflow, so no code change is accepted.
    expect(runNextCommands(record, 'failed', stateDir)).toEqual([
      {
        why: 'Find and fix what stopped plan first, then resume. It failed with kind process. Completed steps are reused.',
        argv: command(stateDir),
      },
    ]);
    expect(record.recoveryHint).toBe(
      'Find and fix what stopped plan first, then resume with --resume. Completed steps are reused.',
    );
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
        argv: command(stateDir, '--max-step-agent-attempts', '4'),
      },
    ]);
  });

  it('accepts a code change only for a cause in the step', async ({ stateDir, runs }) => {
    const after = async (kind: ErrorKind) => {
      const { record } = await executions(
        runs,
        plan,
        { ...options(stateDir, different(kind)), runId: kind },
        0,
      );
      const [next] = runNextCommands(record, 'failed', stateDir);
      return { hint: record.recoveryHint, why: next?.why, flags: next?.argv.slice(6) };
    };
    expect(await after('schema')).toEqual({
      hint: 'Change the prompt or schema of plan first, then resume with --resume, and --accept-code-change if you edited the workflow: a new session would probably fail the same way. Completed steps are reused.',
      why: 'Change the prompt or schema of plan first, then resume. It failed with kind schema. A new session would probably fail the same way. Completed steps are reused.',
      flags: ['--accept-code-change'],
    });
    expect(await after('authentication')).toEqual({
      hint: 'Sign in to the harness that plan uses first, then resume with --resume. Completed steps are reused.',
      why: 'Sign in to the harness that plan uses first, then resume. It failed with kind authentication. Completed steps are reused.',
      flags: [],
    });
    for (const kind of ['protocol', 'unknown'] as const)
      expect(await after(kind)).toMatchObject({
        why: `Find and fix what stopped plan first, then resume. It failed with kind ${kind}. Completed steps are reused.`,
        flags: [],
      });
  });

  it('advises on the refused definition, not on the last one that ran', async ({
    stateDir,
    runs,
  }) => {
    const base = options(stateDir, different('schema'));
    await executions(runs, plan, base, 2);
    // Another prompt gets one session, which fails in another way.
    const other = workflow((ctx) => ctx.claude.text('plan', { prompt: 'other plan' }));
    const once = { ...base, harness: different('process'), resume: true };
    await executions(runs, other, once, 0);
    const { errors, record } = await executions(runs, plan, { ...base, resume: true }, 0);
    expect(cause(errors[0])).toBeInstanceOf(RunBudgetExceededError);
    expect(record.budgetStop).toMatchObject({ observed: 3, nextLimit: 4, errorKind: 'schema' });
    expect(record.error).toContain(
      'Change the prompt or schema of plan (a changed refinement alone starts no new count), or pass',
    );
    expect(record.recoveryHint).toMatch(/^A changed prompt, schema, model or limit starts/u);
    expect(runNextCommands(record, 'failed', stateDir)).toEqual([
      {
        why: 'Change the prompt or schema of plan (a changed refinement alone starts no new count) first, then resume. It failed with kind schema. Without a change this resume is refused. Completed steps are reused.',
        argv: command(stateDir, '--accept-code-change'),
      },
      {
        why: 'Start another session of plan without a change. Completed steps are reused.',
        argv: command(stateDir, '--max-step-agent-attempts', '4'),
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
    const base = { ...options(stateDir, broken), fingerprint: 'one' };
    const { errors, record } = await executions(runs, typed, base, 1);
    expect(broken.prompts).toHaveLength(2);
    // The retries end with the step's own failure; the resume is refused.
    expect(cause(errors[0])).toBeInstanceOf(z.ZodError);
    expect(record.error).toBe(
      'Step plan failed twice in the same way (items.*.id: T# should be numbered). 2 sessions, $2.00. Change the prompt or schema of plan, or pass --max-step-agent-attempts 4.',
    );
    expect(record.recoveryHint).toMatch(/^Any accepted code change admits another session: /u);
    const next = runNextCommands(record, 'failed', stateDir);
    expect(next[0]?.why).toMatch(/^Change the prompt or schema of plan first, then resume\./u);
    expect(next[1]?.argv.slice(-2)).toEqual(['--max-step-agent-attempts', '4']);
    // The flag it names admits the session.
    const admitted = { ...base, resume: true, maxStepAgentAttempts: 4 };
    await executions(runs, typed, admitted, 0);
    expect(broken.prompts).toHaveLength(4);
  });

  it('starts the third session after a changed refinement, and not a fourth', async ({
    stateDir,
    runs,
  }) => {
    const harness = agent(() => '{"id":"A"}');
    const starting = (letter: string) =>
      workflow((ctx) =>
        ctx.claude.value('plan', {
          prompt: 'plan',
          schema: z.object({
            id: z.string().refine((id) => id.startsWith(letter), `must start with ${letter}`),
          }),
          // A refused report would finish the step once the rule accepts it (saved-report.test.ts).
          answerBy: 'native',
        }),
      );
    const base = options(stateDir, harness);
    const edited = (fingerprint: string) => ({
      ...base,
      fingerprint,
      resume: true,
      acceptCodeChange: true,
    });
    const runOf = async (letter: string, fingerprint: string) =>
      (await executions(runs, starting(letter), edited(fingerprint), 0)).record;
    await executions(runs, starting('T'), { ...base, fingerprint: 'one' }, 2);
    expect(harness.prompts).toHaveLength(2);
    // The rule is another one now, and the definition of the step is the same.
    expect((await runOf('U', 'two')).error).toContain('must start with U');
    expect(harness.prompts).toHaveLength(3);
    // The next change would accept the answer, but the step has had its three sessions.
    const record = await runOf('A', 'three');
    expect(harness.prompts).toHaveLength(3);
    expect(record.error).toBe(
      'Step plan has had 3 sessions ($3.00): schema, schema, schema. Not starting another. Change the prompt or schema of plan (a changed refinement alone starts no new count), or pass --max-step-agent-attempts 4.',
    );
    expect(new Set(attempts(record, 'plan').map(({ fingerprint }) => fingerprint)).size).toBe(1);
  });

  it('says that a changed refinement does not help a run that knows no source', async ({
    stateDir,
    runs,
  }) => {
    const harness = agent(() => '{"id":"A"}');
    const starting = (letter: string) =>
      workflow((ctx) =>
        ctx.claude.value('plan', {
          prompt: 'plan',
          schema: z.object({ id: z.string().refine((id) => id.startsWith(letter)) }),
          // As above: a refused report would finish the step.
          answerBy: 'native',
        }),
      );
    const base = options(stateDir, harness);
    await executions(runs, starting('T'), base, 1);
    const edited = { ...base, resume: true, acceptCodeChange: true };
    const { record } = await executions(runs, starting('A'), edited, 0);
    expect(harness.prompts).toHaveLength(2);
    expect(record.error).toContain(
      'Change the prompt or schema of plan (a changed refinement alone starts no new count), or pass',
    );
    expect(record.recoveryHint).toMatch(/^A changed prompt, schema, model or limit starts/u);
  });

  it('starts the third session with a time limit of the program in env.set', async ({
    stateDir,
    runs,
  }) => {
    const harness = agent(() => failure('timeout', 'Request timed out'));
    const base = options(stateDir, harness);
    const { record } = await executions(runs, plan, base, 2);
    expect(harness.prompts).toHaveLength(2);
    expect(record.error).toContain('set the limit that the error names in env.set of plan');
    const longer = workflow((ctx) =>
      ctx.claude.text('plan', { prompt: 'plan', env: { set: { API_TIMEOUT_MS: '900000' } } }),
    );
    await executions(runs, longer, { ...base, resume: true }, 0);
    expect(harness.prompts).toHaveLength(3);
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
  it('spares the sibling of a failing step, and says why it ended', async ({ stateDir, runs }) => {
    // Both sessions are open before `bad` fails, each time in another way.
    let good = gate();
    const harness = agent(async (session, prompt, signal) => {
      if (prompt === 'good') {
        good.open();
        return hang(signal);
      }
      await good.opened;
      return failure('process', `failed ${String(words[session - 1])}`);
    });
    const both = workflow(async (ctx) => {
      good = gate();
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
    /** Stop every execution for `reason`; only the first `sessions` of them open a session. */
    const stopped = async (runId: string, reason: Error, sessions: number, total = 4) => {
      const harness = agent((_session, _prompt, signal) => hang(signal));
      const base = { ...options(stateDir, harness), runId };
      for (let n = 0; n < total; n++) {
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
    // As soon as the last session is spent, the interrupted run offers the flag, not a plain resume.
    const interrupted = await stopped('r', new RunInterruptedError('Tick timeout reached.'), 3, 3);
    expect(interrupted.record.status).toBe('suspended');
    expect(runNextCommands(interrupted.record, 'suspended', stateDir)).toEqual([
      {
        why: 'Find and fix what stopped plan first, then resume. The step has no session left, so this raises its limit. Completed steps are reused.',
        argv: command(stateDir, '--max-step-agent-attempts', '4'),
      },
    ]);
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

  it('does not count an attempt that waited for its turn when the runner died', async ({
    stateDir,
    runs,
  }) => {
    let running = gate();
    const both = workflow((ctx) =>
      ctx.map('work', ['first', 'queued'], { concurrency: 2 }, async (prompt) => {
        if (prompt === 'queued') await running.opened;
        return ctx.claude.text(prompt, { prompt });
      }),
    );
    let crashed = join(stateDir, '0');
    for (let n = 0; n < 3; n++) {
      running = gate();
      const queued = gate();
      const harness = agent((_session, _prompt, signal) => {
        running.open();
        return hang(signal);
      });
      const run = new AbortController();
      const ended = executions(
        runs,
        both,
        {
          ...options(crashed, harness),
          agentLimit: 1,
          signal: run.signal,
          resume: n > 0,
          onEvent: ({ type, stepId }: WorkflowEvent) => {
            if (type === 'agent.queued' && stepId === 'work/1/queued') queued.open();
          },
        },
        0,
      );
      await Promise.all([running.opened, queued.opened]);
      // What a killed runner leaves on disk: everything but a live lock.
      const next = join(stateDir, String(n + 1));
      await cp(join(crashed, 'r'), join(next, 'r'), {
        recursive: true,
        filter: (path) => basename(path) !== 'lock',
      });
      run.abort(new Error('test'));
      await ended;
      expect(harness.prompts).toEqual(['first']);
      crashed = next;
    }
    const last = {
      ...options(
        crashed,
        agent(() => 'ok'),
      ),
      resume: true,
    };
    // No agent ran for the queued call, so it still has all its sessions.
    const alone = workflow(async (ctx) => {
      await ctx.map('work', ['first', 'queued'], { concurrency: 2 }, async (prompt) =>
        prompt === 'first' ? null : ctx.claude.text(prompt, { prompt }),
      );
      // The run must not end, so that the next execution runs `first` again.
      throw new Error('tail');
    });
    expect(String((await executions(runs, alone, last, 0)).errors[0])).toContain('tail');
    const { errors, record } = await executions(runs, both, last, 0);
    expect(String(cause(errors[0]))).toContain(
      'Step work/0/first has had 3 sessions (cost unknown): interrupted, interrupted, interrupted.',
    );
    const ends = (step: string) =>
      attempts(record, step).map(({ status, endedBy }) => `${status} ${endedBy ?? 'in a session'}`);
    expect(ends('work/0/first')).toEqual(Array(3).fill('interrupted in a session'));
    expect(ends('work/1/queued')).toEqual([
      ...Array<string>(3).fill('interrupted no-session'),
      'completed in a session',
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
  const long = gate();
  const harness = agent(async (_session, prompt, signal) => {
    if (prompt === 'plan') return failure('process', 'failed');
    long.open();
    // As a real agent, it ends when its call is cancelled.
    await Promise.race([hang(signal), new Promise((resolve) => setTimeout(resolve, 50))]);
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
        if (id === 'plan') await long.opened;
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

it('starts no call that waits for its turn when the refusal ends an uncapped run', async ({
  stateDir,
  runs,
}) => {
  const items = ['long', 'plan', 'one', 'two'];
  const long = gate();
  const waiting = gate();
  const refused = gate();
  let queued = 0;
  const harness = agent(async (_session, prompt) => {
    if (prompt === 'plan') return failure('process', 'failed');
    if (prompt === 'long') {
      long.open();
      await refused.opened;
    }
    return 'ok';
  });
  const base = { ...options(stateDir, harness), maxStepAgentAttempts: 1, agentLimit: 1 };
  const alone = workflow((ctx) =>
    ctx.map('work', items, { concurrency: 4 }, async (id) =>
      id === 'plan' ? ctx.claude.text(id, { prompt: id }) : null,
    ),
  );
  await executions(runs, alone, base, 0);
  const together = workflow((ctx) =>
    ctx.map('work', items, { concurrency: 4 }, async (id) => {
      if (id === 'plan') await waiting.opened;
      if (id === 'plan' || id === 'long') return ctx.claude.text(id, { prompt: id });
      await long.opened;
      // Neither a retry nor a saved failure can follow: the call never started.
      return ctx.claude.text(id, { prompt: id, onError: 'return', retry: { maxAttempts: 3 } });
    }),
  );
  const { errors, record } = await executions(
    runs,
    together,
    {
      ...base,
      resume: true,
      onEvent: ({ type, stepId }: WorkflowEvent) => {
        if (type === 'agent.queued' && /one|two/u.test(stepId) && ++queued === 2) waiting.open();
        // The stop reached the calls that waited, and only then does the running one end.
        if (type === 'step.cancelled' && stepId === 'work/3/two') refused.open();
      },
    },
    0,
  );
  expect(harness.prompts).toEqual(['plan', 'long']);
  expect(errors[0]).toMatchObject({ stepId: 'work/1/plan' });
  expect(record).toMatchObject({
    recoveryCause: { kind: 'budget', flag: '--max-step-agent-attempts' },
    budgetStop: { stepId: 'work/1/plan', metric: 'maxStepAgentAttempts' },
  });
  expect(record.steps['work/0/long']?.status).toBe('completed');
  for (const step of ['work/2/one', 'work/3/two']) {
    expect(record.steps[step]).toMatchObject({ status: 'cancelled', cancelledBy: 'work/1/plan' });
    expect(attempts(record, step)).toMatchObject([{ status: 'cancelled', endedBy: 'no-session' }]);
  }
  // The calls still have their session.
  const raised = { ...base, resume: true, harness: agent(() => 'ok'), maxStepAgentAttempts: 2 };
  expect((await executions(runs, together, raised, 0)).record.status).toBe('completed');
});

it('starts no call that got its slot just before the refusal', async ({ stateDir, runs }) => {
  const admitted = gate();
  const harness = agent((_session, prompt) =>
    prompt === 'plan' ? failure('process', 'failed') : 'ok',
  );
  const base = { ...options(stateDir, harness), maxStepAgentAttempts: 1 };
  await executions(runs, plan, base, 0);
  const together = workflow(async (ctx) => {
    await Promise.all([
      ctx.claude.text('late', { prompt: 'late' }),
      admitted.opened.then(() => ctx.claude.text('plan', { prompt: 'plan' })),
    ]);
    return null;
  });
  const { record } = await executions(
    runs,
    together,
    {
      ...base,
      resume: true,
      // The refusal overtakes the save that comes before a session starts.
      onEvent: ({ type }: WorkflowEvent) => {
        if (type === 'agent.admitted') admitted.open();
      },
    },
    0,
  );
  expect(harness.prompts).toEqual(['plan']);
  expect(record.budgetStop?.stepId).toBe('plan');
  expect(attempts(record, 'late')).toMatchObject([{ status: 'cancelled', endedBy: 'no-session' }]);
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
