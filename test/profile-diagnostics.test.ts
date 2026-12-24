import { describe, expect, it } from 'vitest';
import {
  defineWorkflow,
  HarnessError,
  readRun,
  z,
  type RunOptions,
  type WorkflowContext,
} from '../src/index.js';
import type { AttemptPolicy, ErrorKind } from '../src/workflow/runtime/model.js';
import {
  idleTimeoutError,
  profileLimitError,
} from '../src/workflow/runtime/profile-diagnostics.js';
import { it as tracked } from './setup/state-dir.js';

const execution = {
  policy: {
    maxTurns: 10,
    maxBudgetUsd: 2,
    idleTimeoutMs: 100,
    retry: { maxAttempts: 1, delayMs: 0 },
  },
  sources: { maxTurns: 'override:0', maxBudgetUsd: 'harness', idleTimeoutMs: 'override:1' },
  requestedModel: null,
  effort: null,
} as AttemptPolicy;

/** The failure is not saved, so a resume repeats the call. */
const open = () => false;

function harnessError(kind: ErrorKind, reason = 'capped'): HarnessError {
  return new HarnessError({
    harness: 'claude',
    kind,
    exit: { code: 1, signal: null },
    failure: null,
    reason,
    stderr: '',
    stdout: '',
  });
}

/** A kinded error whose whole message is `message`, as a replayed fixture error rule throws it. */
function replayedError(kind: ErrorKind, message: string): HarnessError {
  const error = harnessError(kind);
  error.message = message;
  return error;
}

it('names the role and the step policy that overrides its limit', () => {
  const limited = profileLimitError(harnessError('turn-limit'), 'x', 'Reviewer', execution, open);
  const idle = idleTimeoutError(
    harnessError('idle-timeout'),
    'x',
    'Reviewer',
    execution,
    open,
  ) as Error;
  for (const message of [limited.message, idle.message]) {
    expect(message).toContain('(role Reviewer');
    expect(message).toContain('--resume --profile Reviewer.');
    expect(message).toContain("A step policy overrides this role's limit. Also append --policy");
  }
});

it('does not advise a resume for a silent call whose failure is saved (#944)', () => {
  const saves = (kind: ErrorKind) => kind === 'idle-timeout';
  const idle = harnessError('idle-timeout');
  expect((idleTimeoutError(idle, 'a/x', 'Reviewer', execution, saves) as Error).message).toContain(
    "(role Reviewer). The failure is saved, so a resume does not repeat the call. Retry: a new run with --profile Reviewer.idleTimeoutMs=200, or a fork with --fork-from <run-id> --invalidate 'a/x' --profile Reviewer.idleTimeoutMs=200; A step policy overrides",
  );
});

describe('recovery hints are added once', () => {
  it.each(['turn-limit', 'budget-limit'] as const)(
    'keeps a %s message that already carries the hint',
    (kind) => {
      const once = profileLimitError(harnessError(kind), 'x', 'text', execution, open);
      expect(once.message).toContain(
        `Step x hit ${kind === 'turn-limit' ? 'maxTurns' : 'maxBudgetUsd'}=`,
      );
      const twice = profileLimitError(once, 'x', 'text', execution, open);
      expect(twice.message).toBe(once.message);
      // A replayed fixture error carries the hint in a fresh error; it is still not added again.
      const replayed = replayedError(kind, once.message);
      expect(profileLimitError(replayed, 'x', 'text', execution, open).message).toBe(once.message);
    },
  );

  it('still annotates a limit error whose hint names another step', () => {
    const other = profileLimitError(harnessError('turn-limit'), 'y', 'text', execution, open);
    const annotated = profileLimitError(
      replayedError('turn-limit', other.message),
      'x',
      'text',
      execution,
      open,
    );
    expect(annotated.message).toContain('Step y hit maxTurns=');
    expect(annotated.message).toContain('Step x hit maxTurns=');
  });

  it('keeps an idle-timeout message that already carries the hint', () => {
    const plain = Object.assign(new Error('fake produced no output for 100ms (idleTimeoutMs).'), {
      code: 'QUIET_CHOIR_IDLE_TIMEOUT',
    });
    const once = idleTimeoutError(plain, 'x', 'text', execution, open) as Error;
    expect(once.message).toContain('Step x produced no output for idleTimeoutMs=100');
    expect((idleTimeoutError(once, 'x', 'text', execution, open) as Error).message).toBe(
      once.message,
    );
    const kinded = idleTimeoutError(
      harnessError('idle-timeout'),
      'x',
      'text',
      execution,
      open,
    ) as Error;
    expect((idleTimeoutError(kinded, 'x', 'text', execution, open) as Error).message).toBe(
      kinded.message,
    );
    const replayed = replayedError('idle-timeout', kinded.message);
    expect((idleTimeoutError(replayed, 'x', 'text', execution, open) as Error).message).toBe(
      kinded.message,
    );
  });
});

describe('the advice after a limit names what repeats the call (#944)', () => {
  /** An agent that hits its turn limit below 20 turns. */
  function agent() {
    const limits: (number | undefined)[] = [];
    const harness: RunOptions['harness'] = {
      invoke(_request, { policy }) {
        limits.push(policy?.maxTurns);
        return (policy?.maxTurns ?? 0) < 20
          ? Promise.reject(harnessError('turn-limit'))
          : Promise.resolve({ text: 'done', sessionId: null });
      },
    };
    return { limits, harness };
  }
  const child = defineWorkflow({
    name: 'child',
    version: '1',
    input: z.null(),
    output: z.string(),
    run: async (ctx) => (await ctx.claude.text('ask', { prompt: 'ask' })).output,
  });
  const workflow = (body: (ctx: WorkflowContext) => Promise<unknown>) =>
    defineWorkflow({
      name: 'advice',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      children: [child],
      defaults: { maxTurns: 10 },
      run: async (ctx) => (await body(ctx)) ?? null,
    });
  const ask = { prompt: 'ask' } as const;
  const saving = { onError: 'return' } as const;
  const naming = { onError: 'return', throwOn: ['turn-limit'] } as const;
  const resume = 'Retry: --resume --profile text.maxTurns=20';
  const again = (id: string) =>
    `The failure is saved, so a resume does not repeat the call. Retry: a new run with --profile text.maxTurns=20, or a fork with --fork-from <run-id> --invalidate '${id}' --profile text.maxTurns=20`;

  tracked.for<[string, (ctx: WorkflowContext) => Promise<unknown>, string, string]>([
    ['a throwing call', (ctx) => ctx.claude.text('ask', ask), 'ask', resume],
    [
      "a call with onError: 'return'",
      (ctx) => ctx.claude.text('ask', { ...ask, ...saving }),
      'ask',
      again('ask'),
    ],
    [
      'a call whose throwOn names the kind',
      (ctx) => ctx.claude.text('ask', { ...ask, ...naming }),
      'ask',
      resume,
    ],
    [
      'a throwing call in a settled map',
      (ctx) => ctx.map('m', [0], { concurrency: 1, ...saving }, () => ctx.claude.value('ask', ask)),
      'm/0/ask',
      again('m/0/ask'),
    ],
    [
      'a throwing call in a settled map whose throwOn names the kind',
      (ctx) => ctx.map('m', [0], { concurrency: 1, ...naming }, () => ctx.claude.value('ask', ask)),
      'm/0/ask',
      resume,
    ],
    [
      'a throwing call in a map that saves nothing',
      (ctx) => ctx.map('m', [0], { concurrency: 1 }, () => ctx.claude.value('ask', ask)),
      'm/0/ask',
      resume,
    ],
    [
      'a throwing call in a settled child',
      (ctx) => ctx.workflow('kid', child, null, saving),
      'kid/ask',
      again('kid/ask'),
    ],
  ])('%s', async ([, body, id, advice], { stateDir, runs }) => {
    const { harness, limits } = agent();
    const definition = workflow(body);
    const options = { stateDir, input: null, harness };
    const higher = [{ profile: 'text', maxTurns: 20 }];
    await runs.run(definition, { ...options, runId: 'run' }).catch(() => undefined);
    expect((await readRun({ stateDir, runId: 'run' })).steps[id]?.error).toContain(advice);
    // Do what the advice says.
    await runs.run(definition, {
      ...options,
      runId: 'run',
      resume: true,
      profileOverrides: higher,
    });
    expect(limits).toEqual(advice === resume ? [10, 20] : [10]);
    if (advice === resume) return;
    await runs.run(definition, {
      ...options,
      runId: 'fork',
      forkFrom: { runId: 'run', invalidate: [id] },
      profileOverrides: higher,
    });
    expect(limits).toEqual([10, 20]);
  });
});
