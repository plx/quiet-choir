import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';

import {
  classifyAttemptFailure,
  repeatingAgentKinds,
  type AttemptFailure,
  type AttemptFailureInput,
} from '../src/workflow/runtime/attempt-failure.js';
import { CheckpointError } from '../src/workflow/runtime/checkpoint.js';
import {
  ConfigurationError,
  GrantRequiredError,
} from '../src/workflow/runtime/configuration-error.js';
import { ExecError } from '../src/workflow/runtime/exec-error.js';
import type {
  ExecResult,
  ProcessRunner,
  ProcessRunRequest,
} from '../src/workflow/runtime/exec-model.js';
import { executeCommand } from '../src/workflow/runtime/exec.js';
import { HarnessError } from '../src/workflow/runtime/harness-error.js';
import type { ErrorKind, HarnessInvocation } from '../src/workflow/runtime/model.js';
import { CancelledError } from '../src/workflow/runtime/fan-out.js';
import { PromptError } from '../src/workflow/prompts/error.js';
import {
  failureOriginSchema,
  stepError,
  type FailureOrigin,
} from '../src/workflow/runtime/step-error.js';

// A second module instance, as `workflow execute` gives workflow and custom-adapter code (ADR 0028).
vi.resetModules();
const secondConfiguration = await import('../src/workflow/runtime/configuration-error.js');
const secondHarness = await import('../src/workflow/runtime/harness-error.js');
const secondPrompt = await import('../src/workflow/prompts/error.js');

function promptFailure(error: typeof PromptError = PromptError): PromptError {
  return new error('Prompt Review (Review.md): undefined value', {
    prompt: 'Review',
    file: 'Review.md',
    kind: 'UndefinedError',
    line: 3,
  });
}

// ADR 0007 outcomes as a pure table: no state directory, store or workflow run.
const defaults: AttemptFailureInput = {
  cause: new Error('boom'),
  aborted: false,
  checkpointProblem: false,
  retryOn: undefined,
  attempt: 1,
  maxAttempts: 3,
  onError: 'throw',
  throwOn: undefined,
  agent: false,
  sessionsSpent: false,
  windowSpent: false,
};

function timeout(): Error {
  return Object.assign(new Error('slow'), { code: 'ETIMEDOUT' });
}

function idle(): Error {
  return Object.assign(new Error('silent'), { code: 'QUIET_CHOIR_IDLE_TIMEOUT' });
}

/** A session whose answer had to come as a report (`answerBy: 'report'`). */
function reported(kind: 'no-report' | 'declined'): InstanceType<typeof secondHarness.HarnessError> {
  return new secondHarness.HarnessError({
    harness: 'custom',
    kind,
    exit: { code: 0, signal: null },
    failure: null,
    reason: 'failed',
    stderr: '',
    stdout: '',
  });
}
function harnessFailure(apiStatus: number): InstanceType<typeof secondHarness.HarnessError> {
  return new secondHarness.HarnessError({
    harness: 'custom',
    exit: { code: 1, signal: null },
    failure: {
      reason: `HTTP ${String(apiStatus)}`,
      subtype: null,
      terminalReason: null,
      apiStatus,
      sessionId: null,
      usage: null,
    },
    reason: 'failed',
    stderr: '',
    stdout: '',
  });
}

function failureOfKind(kind: ErrorKind): Error {
  return new HarnessError({
    harness: 'custom',
    kind,
    exit: { code: 1, signal: null },
    failure: null,
    reason: kind,
    stderr: '',
    stdout: '',
  });
}

function spawnFailure(): Error {
  return Object.assign(new Error('missing'), { code: 'ENOENT', syscall: 'spawn tool' });
}

function abortError(): Error {
  const error = new Error('callback aborted');
  error.name = 'AbortError';
  return error;
}

const commandRequest: ProcessRunRequest = {
  command: ['fixture-tool'],
  cwd: '/',
  env: {},
  inheritEnv: true,
  input: '',
  timeoutMs: 1000,
  maxOutputBytes: 1000,
  capture: 'truncate',
  schema: null,
};
const invocation: HarnessInvocation = {
  signal: new AbortController().signal,
  runId: 'run',
  stepId: 'step',
  attempt: 1,
  trackProcess: () => Promise.resolve({ release: () => Promise.resolve() }),
};

/** The error `executeCommand` raises for what the process runner returns or throws. */
function commandError(
  outcome: Partial<ExecResult> | Error,
  { structured = false, accepted = [0] as readonly number[] | 'any' } = {},
): Promise<unknown> {
  const runner: ProcessRunner = {
    run: () =>
      outcome instanceof Error
        ? Promise.reject(outcome)
        : Promise.resolve({
            code: 0,
            signal: null,
            stdout: '',
            stderr: '',
            truncated: false,
            durationMs: 0,
            ...outcome,
          }),
  };
  return executeCommand<unknown>(
    runner,
    commandRequest,
    invocation,
    accepted,
    structured ? z.object({ n: z.number() }) : null,
  ).then(
    () => {
      throw new Error('the command must fail');
    },
    (error: unknown) => error,
  );
}

/** Another library's error class that shares only the name, so its stack starts with the same text. */
class SdkError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
    Error.captureStackTrace(this, SdkError);
  }
}

/** A user's own configuration error, whose name no text rule knows. */
class TenantError extends ConfigurationError {
  public constructor(message: string) {
    super(message);
    this.name = 'TenantError';
  }
}

const retrying = {
  scoped: false,
  status: 'failed',
  origin: 'other',
  infrastructure: false,
  markFatal: false,
  fatal: false,
  retry: true,
  settle: false,
  suspend: false,
} as const;

const exhausted = { ...retrying, retry: false } as const;

const fatalFailure = {
  scoped: false,
  status: 'failed',
  origin: 'other',
  infrastructure: false,
  markFatal: false,
  fatal: true,
  retry: false,
  settle: false,
  suspend: false,
} as const;

interface Row {
  name: string;
  input: Partial<AttemptFailureInput>;
  expected: AttemptFailure;
}

const rows: Row[] = [
  {
    name: 'external or run cancellation is scoped and never retried or settled',
    input: { aborted: true, onError: 'return' },
    expected: { ...fatalFailure, scoped: true, status: 'cancelled', errorKind: 'cancelled' },
  },
  {
    name: 'sibling cancellation is scoped and never retried or settled',
    input: {
      aborted: true,
      cause: new CancelledError('sibling', new Error('first'), 'map'),
      onError: 'return',
    },
    expected: { ...fatalFailure, scoped: true, status: 'cancelled', errorKind: 'cancelled' },
  },
  {
    name: "a callback's own AbortError fails the step but is still fatal",
    input: { cause: abortError(), onError: 'return' },
    expected: { ...fatalFailure, errorKind: 'cancelled' },
  },
  {
    name: "the run's own checkpoint failure while aborted stays a failure and is infrastructure",
    input: {
      aborted: true,
      checkpointProblem: true,
      cause: new CheckpointError('save', 'disk full', new Error('ENOSPC')),
      onError: 'return',
    },
    expected: { ...fatalFailure, infrastructure: true, errorKind: 'unknown' },
  },
  {
    name: 'a checkpoint failure without an aborted signal is still infrastructure',
    input: {
      checkpointProblem: true,
      cause: new CheckpointError('save', 'disk full', new Error('ENOSPC')),
      onError: 'return',
    },
    expected: { ...fatalFailure, infrastructure: true, errorKind: 'unknown' },
  },
  {
    name: 'a domain error reusing CheckpointError is not infrastructure',
    input: { cause: new CheckpointError('save', 'domain', new Error('x')) },
    expected: { ...retrying, errorKind: 'unknown' },
  },
  {
    name: 'ConfigurationError is fatal, marked, and never retried or settled',
    input: { cause: new ConfigurationError('bad config'), onError: 'return' },
    expected: {
      ...fatalFailure,
      origin: 'configuration',
      infrastructure: true,
      markFatal: true,
      errorKind: 'configuration',
    },
  },
  {
    name: 'ConfigurationError is not retried although retry.on names configuration',
    input: { cause: new ConfigurationError('bad config'), retryOn: ['configuration'] },
    expected: {
      ...fatalFailure,
      origin: 'configuration',
      infrastructure: true,
      markFatal: true,
      errorKind: 'configuration',
    },
  },
  {
    name: "another module instance's ConfigurationError is fatal even with onError return",
    input: {
      cause: new secondConfiguration.ConfigurationError('bad config'),
      onError: 'return',
    },
    expected: {
      ...fatalFailure,
      origin: 'configuration',
      infrastructure: true,
      markFatal: true,
      errorKind: 'configuration',
    },
  },
  {
    name: 'PromptError is fatal and marked, not infrastructure, with retries left and onError return',
    input: { cause: promptFailure(), attempt: 1, maxAttempts: 3, onError: 'return' },
    expected: { ...fatalFailure, markFatal: true, errorKind: 'unknown' },
  },
  {
    name: "another module instance's PromptError is fatal even with retry.on unknown",
    input: {
      cause: promptFailure(secondPrompt.PromptError),
      retryOn: ['unknown'],
      onError: 'return',
    },
    expected: { ...fatalFailure, markFatal: true, errorKind: 'unknown' },
  },
  {
    name: "another module instance's HarnessError 429 retries under retry.on rate-limit",
    input: {
      cause: new secondHarness.HarnessError({
        harness: 'custom',
        exit: { code: 1, signal: null },
        failure: {
          reason: 'Rate limit reached',
          subtype: null,
          terminalReason: null,
          apiStatus: 429,
          sessionId: null,
          usage: null,
        },
        reason: 'rate limited',
        stderr: '',
        stdout: '',
      }),
      retryOn: ['rate-limit'],
      onError: 'return',
    },
    expected: { ...retrying, errorKind: 'rate-limit' },
  },
  {
    name: 'a retryable kind retries when retry.on is omitted',
    input: { cause: timeout() },
    expected: { ...retrying, errorKind: 'timeout' },
  },
  {
    name: 'a retryable kind retries when retry.on includes it',
    input: { cause: timeout(), retryOn: ['timeout'] },
    expected: { ...retrying, errorKind: 'timeout' },
  },
  {
    name: 'a retry.on filter excluding the kind settles under onError return',
    input: { cause: timeout(), retryOn: ['rate-limit'], onError: 'return' },
    expected: { ...exhausted, settle: true, errorKind: 'timeout' },
  },
  {
    name: 'a retry.on filter excluding the kind throws under onError throw',
    input: { cause: timeout(), retryOn: ['rate-limit'], onError: 'throw' },
    expected: { ...exhausted, errorKind: 'timeout' },
  },
  {
    name: 'an empty retry.on disables retry',
    input: { cause: timeout(), retryOn: [] },
    expected: { ...exhausted, errorKind: 'timeout' },
  },
  {
    name: 'transient retries a rate-limit failure',
    input: { cause: harnessFailure(429), retryOn: ['transient'] },
    expected: { ...retrying, errorKind: 'rate-limit' },
  },
  {
    name: 'transient retries an overloaded failure',
    input: { cause: harnessFailure(529), retryOn: ['transient'] },
    expected: { ...retrying, errorKind: 'overloaded' },
  },
  {
    name: 'transient retries a timeout',
    input: { cause: timeout(), retryOn: ['transient'] },
    expected: { ...retrying, errorKind: 'timeout' },
  },
  {
    name: 'an idle timeout retries when retry.on is omitted',
    input: { cause: idle() },
    expected: { ...retrying, errorKind: 'idle-timeout' },
  },
  {
    name: 'an idle timeout retries when retry.on names idle-timeout',
    input: { cause: idle(), retryOn: ['idle-timeout'] },
    expected: { ...retrying, errorKind: 'idle-timeout' },
  },
  {
    name: 'transient retries an idle timeout',
    input: { cause: idle(), retryOn: ['transient'] },
    expected: { ...retrying, errorKind: 'idle-timeout' },
  },
  {
    name: 'a wall-clock timeout filter does not retry an idle timeout',
    input: { cause: idle(), retryOn: ['timeout'], onError: 'return' },
    expected: { ...exhausted, settle: true, errorKind: 'idle-timeout' },
  },
  {
    name: 'an idle-timeout filter does not retry a wall-clock timeout',
    input: { cause: timeout(), retryOn: ['idle-timeout'] },
    expected: { ...exhausted, errorKind: 'timeout' },
  },
  {
    name: 'transient does not retry an invalid request',
    input: { cause: harnessFailure(404), retryOn: ['transient'], onError: 'return' },
    expected: { ...exhausted, settle: true, errorKind: 'invalid-request' },
  },
  {
    name: 'transient does not retry an unknown failure',
    input: { cause: new Error('boom'), retryOn: ['transient'] },
    expected: { ...exhausted, errorKind: 'unknown' },
  },
  {
    name: 'transient does not retry a process failure',
    input: { cause: spawnFailure(), retryOn: ['transient'] },
    expected: { ...exhausted, errorKind: 'process' },
  },
  {
    name: 'transient combines with an explicit kind',
    input: { cause: spawnFailure(), retryOn: ['transient', 'process'] },
    expected: { ...retrying, errorKind: 'process' },
  },
  {
    name: 'transient is still bounded by maxAttempts',
    input: { cause: harnessFailure(503), retryOn: ['transient'], attempt: 3, maxAttempts: 3 },
    expected: { ...exhausted, errorKind: 'overloaded' },
  },
  {
    name: 'throwOn throws a kind it names instead of settling it',
    input: {
      cause: harnessFailure(429),
      retryOn: [],
      onError: 'return',
      throwOn: ['rate-limit', 'overloaded'],
    },
    expected: { ...exhausted, errorKind: 'rate-limit' },
  },
  {
    name: 'throwOn still settles a kind it does not name',
    input: {
      cause: timeout(),
      retryOn: [],
      onError: 'return',
      throwOn: ['rate-limit', 'overloaded'],
    },
    expected: { ...exhausted, settle: true, errorKind: 'timeout' },
  },
  {
    name: 'throwOn applies only after the last retry',
    input: { cause: harnessFailure(529), onError: 'return', throwOn: ['overloaded'] },
    expected: { ...retrying, errorKind: 'overloaded' },
  },
  {
    name: 'transient stands for the same kinds in throwOn as in retry.on',
    input: { cause: idle(), retryOn: [], onError: 'return', throwOn: ['transient'] },
    expected: { ...exhausted, errorKind: 'idle-timeout' },
  },
  {
    name: 'an empty throwOn settles every kind',
    input: { cause: harnessFailure(429), retryOn: [], onError: 'return', throwOn: [] },
    expected: { ...exhausted, settle: true, errorKind: 'rate-limit' },
  },
  {
    name: 'an omitted retry.on does not retry an invalid request',
    input: { cause: harnessFailure(400), onError: 'return' },
    expected: { ...exhausted, settle: true, errorKind: 'invalid-request' },
  },
  {
    name: 'an omitted retry.on still retries an unknown failure',
    input: { cause: new Error('boom') },
    expected: { ...retrying, errorKind: 'unknown' },
  },
  {
    name: 'an omitted retry.on still retries an overloaded failure',
    input: { cause: harnessFailure(500) },
    expected: { ...retrying, errorKind: 'overloaded' },
  },
  {
    name: 'an omitted retry.on still retries a process failure',
    input: { cause: spawnFailure() },
    expected: { ...retrying, errorKind: 'process' },
  },
  ...repeatingAgentKinds.map((kind): Row => ({
    name: `an omitted retry.on does not retry a ${kind} failure of an agent call`,
    input: { cause: failureOfKind(kind), agent: true, onError: 'return' as const },
    expected: { ...exhausted, settle: true, errorKind: kind },
  })),
  {
    name: 'an omitted retry.on retries a schema failure of a local step',
    input: { cause: failureOfKind('schema') },
    expected: { ...retrying, errorKind: 'schema' },
  },
  {
    name: 'an explicit filter still retries a schema failure of an agent call',
    input: { cause: failureOfKind('schema'), agent: true, retryOn: ['schema'] },
    expected: { ...retrying, errorKind: 'schema' },
  },
  ...(['unknown', 'process', 'protocol', 'timeout', 'rate-limit'] as const).map((kind) => ({
    name: `an omitted retry.on still retries a ${kind} failure of an agent call`,
    input: { cause: failureOfKind(kind), agent: true },
    expected: { ...retrying, errorKind: kind },
  })),
  {
    name: 'a step without a session left is not retried, and settles under onError return',
    input: { cause: timeout(), agent: true, sessionsSpent: true, onError: 'return' },
    expected: { ...exhausted, settle: true, errorKind: 'timeout' },
  },
  {
    name: 'a rate limit that closed the window gate suspends instead of retrying',
    input: { cause: failureOfKind('rate-limit'), agent: true, windowSpent: true },
    expected: { ...exhausted, suspend: true, errorKind: 'rate-limit' },
  },
  {
    name: 'a rate limit that closed the window gate suspends the last attempt instead of settling',
    input: {
      cause: failureOfKind('rate-limit'),
      agent: true,
      windowSpent: true,
      attempt: 3,
      onError: 'return',
    },
    expected: { ...exhausted, suspend: true, errorKind: 'rate-limit' },
  },
  {
    name: 'another failure beside a closed window gate does not suspend',
    input: { cause: timeout(), agent: true, windowSpent: true },
    expected: { ...retrying, errorKind: 'timeout' },
  },
  {
    name: 'a closed window gate does not suspend for a step without a session left',
    input: {
      cause: failureOfKind('rate-limit'),
      agent: true,
      windowSpent: true,
      sessionsSpent: true,
    },
    expected: { ...exhausted, errorKind: 'rate-limit' },
  },
  {
    name: 'a cancelled attempt never suspends',
    input: {
      cause: failureOfKind('rate-limit'),
      aborted: true,
      agent: true,
      windowSpent: true,
    },
    expected: { ...fatalFailure, scoped: true, status: 'cancelled', errorKind: 'cancelled' },
  },
  {
    name: 'an explicit invalid-request filter still retries an invalid request',
    input: { cause: harnessFailure(422), retryOn: ['invalid-request'] },
    expected: { ...retrying, errorKind: 'invalid-request' },
  },
  {
    name: 'an omitted retry.on retries a session without a report',
    input: { cause: reported('no-report') },
    expected: { ...retrying, errorKind: 'no-report' },
  },
  {
    name: 'an agent that declined is never retried, whatever retry.on says',
    input: { cause: reported('declined'), retryOn: ['declined'], onError: 'return' },
    expected: { ...exhausted, settle: true, errorKind: 'declined' },
  },
  {
    name: 'throwOn can name an agent that declined',
    input: { cause: reported('declined'), onError: 'return', throwOn: ['declined'] },
    expected: { ...exhausted, errorKind: 'declined' },
  },
  {
    name: 'exhausted attempts throw under onError throw',
    input: { cause: timeout(), attempt: 3, maxAttempts: 3 },
    expected: { ...exhausted, errorKind: 'timeout' },
  },
  {
    name: 'exhausted attempts settle under onError return',
    input: { cause: timeout(), attempt: 3, maxAttempts: 3, onError: 'return' },
    expected: { ...exhausted, settle: true, errorKind: 'timeout' },
  },
  {
    name: 'a single-attempt effect is exhausted on its first failure',
    input: { cause: timeout(), attempt: 1, maxAttempts: 1, onError: 'return' },
    expected: { ...exhausted, settle: true, errorKind: 'timeout' },
  },
  {
    name: 'an undefined onError behaves as throw',
    input: { cause: timeout(), attempt: 3, maxAttempts: 3, onError: undefined },
    expected: { ...exhausted, errorKind: 'timeout' },
  },
];

describe('classifyAttemptFailure (ADR 0007)', () => {
  it.each(rows)('$name', ({ input, expected }) => {
    const full = { ...defaults, ...input };
    const result = classifyAttemptFailure(full);
    expect(result).toEqual(expected);
    // The classified kind matches what the runner persists for the error it actually records.
    const recorded = result.scoped ? new CancelledError(null, full.cause, 'run') : full.cause;
    expect(result.errorKind).toBe(stepError(recorded, 1).kind);
  });
});

describe('the recorded failure origin (#831)', () => {
  const exit = { code: 4, stdout: 'out', stderr: 'err' };
  const json = { structured: true };
  // Causes paired with the kind each already had, which the origin never changes.
  const origins: readonly [
    string,
    () => unknown,
    { origin: FailureOrigin; errorKind: AttemptFailure['errorKind'] },
  ][] = [
    [
      'a missing grant',
      () => new GrantRequiredError('Fixer', 'write'),
      { origin: 'configuration', errorKind: 'configuration' },
    ],
    [
      'a ConfigurationError subclass with its own name',
      () => new TenantError('no tenant'),
      { origin: 'configuration', errorKind: 'configuration' },
    ],
    [
      "another library's error named ConfigurationError",
      () => new SdkError('socket closed'),
      { origin: 'other', errorKind: 'unknown' },
    ],
    [
      'an error that only wraps a ConfigurationError',
      () => new Error('wrapped', { cause: new ConfigurationError('inner') }),
      { origin: 'other', errorKind: 'unknown' },
    ],
    [
      'a missing process runner',
      () =>
        executeCommand(undefined, commandRequest, invocation, [0], null).catch(
          (error: unknown) => error,
        ),
      { origin: 'configuration', errorKind: 'configuration' },
    ],
    [
      'a rejected exit code',
      () => commandError(exit),
      { origin: 'command-exit', errorKind: 'process' },
    ],
    [
      'a rejected exit code that printed schema-valid JSON',
      () => commandError({ code: 2, stdout: '{"n":1}' }, json),
      { origin: 'command-exit', errorKind: 'process' },
    ],
    [
      'a signal',
      () => commandError({ code: null, signal: 'SIGKILL' }),
      { origin: 'command-exit', errorKind: 'process' },
    ],
    [
      'an accepted nonzero exit without JSON',
      () => commandError({ code: 1 }, { ...json, accepted: 'any' }),
      { origin: 'command-no-json', errorKind: 'process' },
    ],
    [
      'exit 0 with stdout that is not JSON',
      () => commandError({ stdout: 'not json' }, json),
      { origin: 'command-schema', errorKind: 'schema' },
    ],
    [
      'JSON that does not match the schema',
      () => commandError({ stdout: '{"n":"x"}' }, json),
      { origin: 'command-schema', errorKind: 'schema' },
    ],
    [
      'JSON that does not match the schema after an accepted nonzero exit',
      () => commandError({ code: 1, stdout: '{"n":"x"}' }, { ...json, accepted: [0, 1] }),
      { origin: 'command-schema', errorKind: 'schema' },
    ],
    [
      'truncated structured output',
      () => commandError({ stdout: '{"n":1}', truncated: true }, json),
      { origin: 'other', errorKind: 'output-limit' },
    ],
    [
      'a spawn failure',
      () => commandError(spawnFailure()),
      { origin: 'other', errorKind: 'process' },
    ],
    [
      "a runner's own ExecError with the text of a rejected exit",
      () =>
        commandError(
          new ExecError('Command exited with 4.', 'process', {
            ...exit,
            signal: null,
            truncated: false,
            durationMs: 0,
          }),
        ),
      { origin: 'other', errorKind: 'process' },
    ],
    [
      "a step callback's own schema failure",
      () => z.string().safeParse(1).error,
      { origin: 'other', errorKind: 'schema' },
    ],
    [
      'a thrown value that is not an error',
      () => 'nope',
      { origin: 'other', errorKind: 'unknown' },
    ],
  ];

  it.each(origins)('%s', async (_name, raise, expected) => {
    const cause = await raise();
    expect(classifyAttemptFailure({ ...defaults, cause })).toMatchObject(expected);
    // Rewording the error, its name and its stack changes nothing.
    if (cause instanceof Error) {
      cause.message = 'ConfigurationError: Command exited with 9.';
      cause.name = 'ConfigurationError';
      cause.stack = 'GrantRequiredError: reworded';
      expect(classifyAttemptFailure({ ...defaults, cause }).origin).toBe(expected.origin);
    }
    // The recorded error of a scope cancellation is the cancellation, whatever it interrupted.
    expect(classifyAttemptFailure({ ...defaults, cause, aborted: true })).toMatchObject({
      status: 'cancelled',
      origin: 'other',
    });
  });

  it('leaves nothing on the public ExecError', async () => {
    const error = await commandError(exit);
    expect(error).toBeInstanceOf(ExecError);
    expect(Reflect.ownKeys(error as object).sort()).toEqual(
      Reflect.ownKeys(new ExecError('Command exited with 4.', 'process')).sort(),
    );
  });

  it('validates exactly the declared origins', () => {
    expectTypeOf<z.infer<typeof failureOriginSchema>>().toEqualTypeOf<FailureOrigin>();
    expect(new Set(origins.map(([, , { origin }]) => origin))).toEqual(
      new Set(failureOriginSchema.options),
    );
  });
});
