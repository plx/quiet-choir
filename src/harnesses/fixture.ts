import { z } from 'zod';
import type {
  AgentUsage,
  ErrorKind,
  Harness,
  HarnessInvocation,
  HarnessRequest,
  HarnessResponse,
  JsonValue,
  ReportPort,
} from '../harness-kit.js';
import { ConfigurationError, HarnessError } from '../harness-kit.js';
import { jsonValue } from '../harness-kit.js';
import { matchesStepGlob } from '../harness-kit.js';
import { synthesizeOutput } from './synthesize.js';
import type { CapturedOutput } from '../workflow/runtime/exec-model.js';
import { capturedOutputSchema } from '../workflow/runtime/exec-schema.js';
import { errorKindSchema } from '../workflow/runtime/step-error.js';
import type {
  DecisionFixtureRequest,
  DecisionFixtureResponse,
} from '../workflow/runtime/decisions.js';

/** One first-match fixture rule; exactly one of output, reports, text, or error must be present. */
export interface FixtureCall {
  /** Step-ID glob: * stays within a segment; ** crosses segments. */
  readonly step: string;
  /** Restrict this rule to one harness. */
  readonly harness?: string;
  /** Restrict this rule to a cumulative one-based attempt. */
  readonly attempt?: number;
  /**
   * Structured output, including null, validated by the workflow's original schema. For a call that
   * answers through the report tool, as a typed call does by default, it is the one report of the
   * session.
   */
  readonly output?: JsonValue;
  /**
   * The reports of one session in order, for a call that answers through the report tool:
   * `[bad, good]` rehearses a correction. A session gets no further report after a final verdict.
   */
  readonly reports?: readonly [JsonValue, ...JsonValue[]];
  /**
   * Raw response text. For a typed call with `answerBy: 'native'` it is parsed as the answer. For one
   * that answers through the report tool, as by default, it is only the agent's last message, so the
   * call fails with kind `no-report`.
   */
  readonly text?: string;
  /** Simulated invocation failure. */
  readonly error?: string;
  /**
   * Failure category for `error`, so `retry.on` and branches on `error.kind` can be rehearsed. The
   * call then rejects with a {@link HarnessError} of this kind; without it the failure is `unknown`.
   * `declined` rehearses an agent that declines, with `error` as its reason. Requires `error`.
   */
  readonly kind?: ErrorKind;
  /** Optional measurements; missing values become null. */
  readonly usage?: Partial<AgentUsage>;
}

/**
 * What the process of a simulated command failure left behind, in
 * {@link FixtureExecCall.diagnostics}. Every field is optional; a missing one is what a failure
 * without a process result reports.
 */
export interface FixtureExecDiagnostics {
  /** Exit code, default null. */
  readonly code?: number | null;
  /** Termination signal, such as `SIGTERM` for a timeout; default null. */
  readonly signal?: string | null;
  /**
   * Captured stdout, default empty: text, or the `{ head, tail, omittedBytes }` of a cut stream.
   * The `ExecError` keeps its start and end, as of real output.
   */
  readonly stdout?: CapturedOutput;
  /** Captured stderr, default empty, like `stdout`. */
  readonly stderr?: CapturedOutput;
  /**
   * Whether the capture was incomplete. The default is whether `stdout` or `stderr` is an excerpt.
   * `workflow fixtures` writes false beside an excerpt when only the record left the middle out.
   */
  readonly truncated?: boolean;
  /** Whether the process started: false for a missing binary. Unknown, so absent, by default. */
  readonly started?: boolean;
  /** `ctx.exec.json` only: stdout parsed as JSON, as `ExecError.parsed` holds it. */
  readonly parsed?: JsonValue;
}

/**
 * One first-match command rule for `ctx.exec` and `ctx.exec.json`; exactly one of `json`, `stdout`
 * or `error` must be present. Every filter that is present must hold, whichever kind of rule it is.
 */
export interface FixtureExecCall {
  /** Step-ID glob: * stays within a segment; ** crosses segments. */
  readonly step: string;
  /** Leading argv elements, compared exactly; a rule with a prefix never matches a shell command. */
  readonly argvPrefix?: readonly [string, ...string[]];
  /**
   * The command's `op` label, compared exactly: `meta.op` in the options of `ctx.exec`, of
   * `context.exec` or of a command poll's command. `quiet-choir/github` labels its reads and the
   * reads of its waits, so `op: 'pr.head'` finds that read without spelling its GraphQL query. A
   * command without the label never matches.
   */
  readonly op?: string;
  /** SHA-256 of the explicit environment overlay, as recorded in the step's exec summary. */
  readonly envSha256?: string;
  /** SHA-256 of stdin, as recorded in the step's exec summary. */
  readonly inputSha256?: string;
  /** Restrict this rule to a cumulative one-based attempt. */
  readonly attempt?: number;
  /**
   * Restrict this rule to the nth distinct step ID (one-based) that meets its step, argv, op and
   * digest filters in this process. Retries of one step keep their occurrence. A step ID is the parent's
   * for a command a callback or observer issues through `context.exec`, so all of one parent's
   * commands share an occurrence: use {@link FixtureExecCall.call} to choose among them.
   */
  readonly occurrence?: number;
  /**
   * Restrict this rule to the nth command (one-based) of one parent. For a command a callback or
   * observer issues through `context.exec`, it is the command's position among those that meet
   * this rule's step, argv, op and digest filters for the same parent ID and attempt, in this
   * process. The count is per rule, so it never depends on the rules before it, and `argvPrefix` or
   * `op` makes it count only the matching commands. A retry reruns the callback, so its first command is call 1
   * again; poll observations always run as attempt 1, so a wait's count keeps growing across its
   * checks in one process. A `ctx.exec` effect runs exactly one command per attempt, so its call is
   * always 1: `call: 1` matches it and `call: 2` never does. Steps replayed from a checkpoint are
   * not counted, concurrent commands count in the order they reach the process runner, and a poll
   * that suspends and resumes in a new process starts again at call 1. Combines with `occurrence`
   * (which parent) and `attempt`.
   */
  readonly call?: number;
  /** Structured stdout, serialized as JSON and parsed by the step's own schema. */
  readonly json?: JsonValue;
  /** Raw stdout: text, or the `{ head, tail, omittedBytes }` of a stream longer than its cap. */
  readonly stdout?: CapturedOutput;
  /** Raw stderr, default empty, like `stdout`. */
  readonly stderr?: CapturedOutput;
  /** Exit code, default 0; checked against the step's `okExitCodes` like a real exit. */
  readonly code?: number;
  /**
   * Whether the captured output was cut, as `ExecResult.truncated` reports it. The default is
   * whether `stdout` or `stderr` is an excerpt. A truncated result fails `exec.json` and
   * `overflow: 'fail'` with kind `output-limit`, as a real one does. `workflow fixtures` writes it
   * for a command whose output was cut, and writes false beside the excerpt of a failed command
   * whose output was complete, because its record keeps only the ends.
   */
  readonly truncated?: boolean;
  /**
   * Simulated command failure, such as a missing binary or a timeout: the command rejects with an
   * `ExecError` whose message is this text verbatim (no step prefix), immediately, as a real
   * spawn failure does. Its diagnostics have a zero duration and what `diagnostics` says, or else a
   * null exit code and signal and no output. The rule's own `stderr`, `code` and `truncated` do not
   * apply.
   */
  readonly error?: string;
  /**
   * Failure category for `error`, so `retry.on` and branches on `error.kind` can be rehearsed. The
   * default is `process`, the kind the real runner gives every failure it cannot classify more
   * precisely (unlike an agent rule, whose default is `unknown`). Requires `error`.
   */
  readonly kind?: ErrorKind;
  /**
   * What the failed process left behind, for a workflow that reads the signal or the partial
   * output of a timeout. `workflow fixtures` writes it for the failures it exports. Requires
   * `error`.
   */
  readonly diagnostics?: FixtureExecDiagnostics;
}

/**
 * Canned outcome of one `ctx.decide` step, keyed by its fully qualified step ID in
 * {@link HarnessFixtures.decisions}: either answers in the recorded shape, which the step validates
 * against its questions like a live response (a stale entry fails with kind `schema`), or `error`
 * for a simulated provider failure. Every attempt of the step gets the same entry.
 */
export type FixtureDecision =
  | {
      /**
       * Answers by question name, as the step records them: `{ noul }`,
       * `{ choice, probabilities, confidence }` or `{ score, probabilities, legend, confidence }`.
       */
      readonly answers: Readonly<Record<string, JsonValue>>;
      /** The served model to record; absent or null records none. */
      readonly model?: string | null;
      /** Token counts reported for the attempt; missing values are unknown. */
      readonly usage?: {
        /** Input tokens, or null when unknown. */
        readonly inputTokens?: number | null;
        /** Output tokens, or null when unknown. */
        readonly outputTokens?: number | null;
      };
    }
  | {
      /** Simulated provider failure: the attempt fails with a `DecisionError` of this message. */
      readonly error: string;
      /**
       * Failure category, so `retry.on` and branches on `error.kind` can be rehearsed; without it
       * the failure is `unknown`. `configuration` is refused: configuration failures are fatal and
       * never settled or retried, while an entry replays an ordinary failure.
       */
      readonly kind?: ErrorKind;
    };

/**
 * Canned output of one local step, file effect or poll, keyed by its fully qualified step or wait
 * ID in {@link HarnessFixtures.steps}. The step's own schema validates it, and every attempt gets
 * the same output.
 */
export interface FixtureStep {
  /** What the callback, the file effect or the poll's terminal observation would return. */
  readonly output: JsonValue;
}

/** Portable, versioned agent fixtures, exportable from completed run records. */
export interface HarnessFixtures {
  /** Fixture file version. */
  readonly version: 1;
  /** Rules in first-match order. */
  readonly calls: readonly FixtureCall[];
  /** Missing calls fail by default, or receive a deterministic schema sample. */
  readonly unmatched?: 'error' | 'synthesize';
  /** Command rules in first-match order, for `ctx.exec` effects. */
  readonly exec?: readonly FixtureExecCall[];
  /**
   * `fixture` fails a command that no exec rule matches, at its step, instead of synthesizing it
   * (under `--dry-run`) or running it (under `--harness fixture`).
   */
  readonly commands?: 'fixture';
  /**
   * Canned `ctx.decide` outcomes by exact fully qualified step ID (not a glob). Under
   * `--harness fixture` a decision without an entry is a configuration error unless `unmatched` is
   * `synthesize`; under `--dry-run` it is synthesized. No decision ever calls its provider.
   */
  readonly decisions?: Readonly<Record<string, FixtureDecision>>;
  /**
   * Canned outputs of local steps, file effects and polls by exact fully qualified ID (not a glob),
   * for `--dry-run` only: a run without it refuses the file. An entry stubs its step as
   * `--stub-steps` does, so the callback or observer does not run.
   */
  readonly steps?: Readonly<Record<string, FixtureStep>>;
}

const stepGlob = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9*][a-zA-Z0-9._:/*-]*$/u);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
/** An exact step ID: the step glob without `*`, so `__proto__` and globs are refused. */
const exactStepId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/u);

/**
 * A record that refuses an own `__proto__` key, which `z.record` would otherwise drop silently
 * (and an object literal could not hold as data).
 */
function recordWithoutProto<T extends z.ZodType>(schema: T) {
  return z
    .unknown()
    .superRefine((value, context) => {
      if (typeof value === 'object' && value !== null && Object.hasOwn(value, '__proto__'))
        context.addIssue({ code: 'custom', message: 'The key __proto__ is not allowed.' });
    })
    .pipe(schema);
}

const tokenCount = z.number().nonnegative().nullable().optional();
// A `configuration` failure is fatal, never settled or retried, while an entry replays an ordinary
// one, so it cannot claim that kind.
const decisionErrorKind = errorKindSchema.exclude(['configuration']);
const decisionEntry = z.union([
  z.strictObject({
    answers: recordWithoutProto(z.record(z.string(), z.json())),
    model: z.string().min(1).nullable().optional(),
    usage: z.strictObject({ inputTokens: tokenCount, outputTokens: tokenCount }).optional(),
  }),
  z.strictObject({ error: z.string().min(1), kind: decisionErrorKind.optional() }),
]);

const rule = z
  .object({
    step: stepGlob,
    harness: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,31}$/u)
      .optional(),
    provider: z.enum(['claude', 'codex']).optional(),
    attempt: z.number().int().positive().optional(),
    output: z.json().optional(),
    reports: z.tuple([z.json()], z.json()).optional(),
    text: z.string().optional(),
    error: z.string().min(1).optional(),
    kind: errorKindSchema.optional(),
    usage: z
      .object({
        inputTokens: z.number().nonnegative().nullable().optional(),
        outputTokens: z.number().nonnegative().nullable().optional(),
        costUsd: z.number().nonnegative().nullable().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.harness === undefined ||
      value.provider === undefined ||
      value.harness === value.provider,
    'Conflicting harness and legacy provider names.',
  )
  .transform(({ provider, ...value }) => ({
    ...value,
    ...(value.harness === undefined && provider !== undefined ? { harness: provider } : {}),
  }))
  .refine(
    (value) =>
      ['output', 'reports', 'text', 'error'].filter((key) => Object.hasOwn(value, key)).length ===
      1,
    'Exactly one of output, reports, text, or error is required.',
  )
  .refine((value) => value.kind === undefined || value.error !== undefined, 'kind requires error.');

const execDiagnostics = z.strictObject({
  code: z.number().int().nullable().optional(),
  signal: z.string().nullable().optional(),
  stdout: capturedOutputSchema.optional(),
  stderr: capturedOutputSchema.optional(),
  truncated: z.boolean().optional(),
  started: z.boolean().optional(),
  parsed: z.json().optional(),
});

const execRule = z
  .object({
    step: stepGlob,
    argvPrefix: z.tuple([z.string()], z.string()).optional(),
    op: z.string().min(1).optional(),
    envSha256: sha256.optional(),
    inputSha256: sha256.optional(),
    attempt: z.number().int().positive().optional(),
    occurrence: z.number().int().positive().optional(),
    call: z.number().int().positive().optional(),
    json: z.json().optional(),
    stdout: capturedOutputSchema.optional(),
    stderr: capturedOutputSchema.optional(),
    code: z.number().int().min(0).max(255).optional(),
    truncated: z.boolean().optional(),
    error: z.string().min(1).optional(),
    kind: errorKindSchema.optional(),
    diagnostics: execDiagnostics.optional(),
  })
  .strict()
  .refine(
    (value) => ['json', 'stdout', 'error'].filter((key) => Object.hasOwn(value, key)).length === 1,
    'Exactly one of json or stdout is required, or error alone for a simulated failure.',
  )
  .refine((value) => value.kind === undefined || value.error !== undefined, 'kind requires error.')
  .refine(
    (value) =>
      value.error === undefined ||
      [value.stderr, value.code, value.truncated].every((field) => field === undefined),
    'stderr, code and truncated require json or stdout; an error rule takes them in diagnostics.',
  )
  .refine(
    (value) => value.diagnostics === undefined || value.error !== undefined,
    'diagnostics requires error.',
  );

/** Validate untrusted fixture data before importing or executing workflow code. */
export function parseHarnessFixtures(value: unknown): HarnessFixtures {
  return z
    .object({
      version: z.literal(1),
      calls: z.array(rule),
      unmatched: z.enum(['error', 'synthesize']).optional(),
      exec: z.array(execRule).optional(),
      commands: z.literal('fixture').optional(),
      decisions: recordWithoutProto(z.record(exactStepId, decisionEntry)).optional(),
      steps: recordWithoutProto(
        z.record(exactStepId, z.strictObject({ output: z.json() })),
      ).optional(),
    })
    .strict()
    .parse(jsonValue(value)) as HarnessFixtures;
}

/** Free harness that routes on durable call identity and returns normal adapter responses. */
export class FixtureHarness implements Harness {
  /** Recorded provenance; changing to native execution requires explicit authorization. */
  public readonly kind: string = 'fixture';
  private readonly fixtures: HarnessFixtures;
  /** Indices of the agent rules and IDs of the decision and step entries that matched so far. */
  private readonly usedCalls = new Set<number>();
  private readonly usedDecisions = new Set<string>();
  private readonly usedSteps = new Set<string>();
  /** Copy and validate fixture rules so later caller mutation cannot change routing. */
  public constructor(fixtures: HarnessFixtures) {
    this.fixtures = parseHarnessFixtures(fixtures);
  }
  /**
   * Find the first rule for a named attempt and count it as used; exposed for rehearsal
   * output-source diagnostics.
   */
  protected match(
    request: HarnessRequest,
  ): { readonly fixture: FixtureCall; readonly index: number } | undefined {
    const index = this.fixtures.calls.findIndex(
      (entry) =>
        matchesStepGlob(entry.step, request.call.stepId) &&
        (entry.harness === undefined || entry.harness === request.harness) &&
        (entry.attempt === undefined || entry.attempt === request.call.attempt),
    );
    const fixture = this.fixtures.calls[index];
    if (fixture === undefined) return undefined;
    this.usedCalls.add(index);
    return { fixture, index };
  }
  /** The decision entry for exactly this step ID, counted as used, or undefined. */
  protected matchDecision(stepId: string): FixtureDecision | undefined {
    const { decisions } = this.fixtures;
    if (decisions === undefined || !Object.hasOwn(decisions, stepId)) return undefined;
    this.usedDecisions.add(stepId);
    return decisions[stepId];
  }
  /** The step entry for exactly this step or wait ID, counted as used, or undefined. */
  protected matchStep(stepId: string): FixtureStep | undefined {
    const { steps } = this.fixtures;
    if (steps === undefined || !Object.hasOwn(steps, stepId)) return undefined;
    this.usedSteps.add(stepId);
    return steps[stepId];
  }
  /**
   * Agent rules that have matched no call so far, with their indices. The state is per process, so
   * a rule for a step replayed from a checkpoint is always here.
   *
   * @internal
   */
  public staleCalls(): { readonly fixture: FixtureCall; readonly index: number }[] {
    return this.fixtures.calls
      .map((fixture, index) => ({ fixture, index }))
      .filter(({ index }) => !this.usedCalls.has(index));
  }
  /**
   * Step IDs of the decision entries that have answered no attempt so far.
   *
   * @internal
   */
  public staleDecisions(): string[] {
    return Object.keys(this.fixtures.decisions ?? {}).filter((key) => !this.usedDecisions.has(key));
  }
  /**
   * IDs of the step entries that have stubbed no step so far.
   *
   * @internal
   */
  public staleSteps(): string[] {
    return Object.keys(this.fixtures.steps ?? {}).filter((key) => !this.usedSteps.has(key));
  }
  /**
   * Answer one `ctx.decide` attempt for the runtime's decision fixture hook: the step's own entry,
   * otherwise answers synthesized from the step schema's one-hot defaults when `unmatched` is
   * `synthesize`, otherwise a {@link ConfigurationError} naming the step, provider and attempt.
   *
   * @internal
   */
  public decide(request: DecisionFixtureRequest): DecisionFixtureResponse {
    const entry = this.matchDecision(request.stepId);
    if (entry !== undefined) return entry;
    if (this.fixtures.unmatched === 'synthesize') return synthesizedDecision(request);
    throw new ConfigurationError(
      `No decision fixture matches step ${request.stepId} (provider ${request.provider}, attempt ${String(request.attempt)}).`,
    );
  }
  /** Resolve a fixture without subprocesses; the runtime still parses, validates, and checkpoints it. */
  public invoke(request: HarnessRequest, invocation: HarnessInvocation): Promise<HarnessResponse> {
    invocation.signal.throwIfAborted();
    return this.answer(request, invocation.report);
  }
  private async answer(
    request: HarnessRequest,
    report: ReportPort | undefined,
  ): Promise<HarnessResponse> {
    const match = this.match(request);
    const fixture = match?.fixture;
    // A missing fixture is misconfiguration: never settle or retry it (see ConfigurationError).
    if (!fixture && this.fixtures.unmatched !== 'synthesize')
      throw new ConfigurationError(
        `No fixture matches step ${request.call.stepId} (${request.harness}, attempt ${String(request.call.attempt)}).`,
      );
    if (fixture?.reports !== undefined && !report)
      throw new ConfigurationError(
        `The fixture for step ${request.call.stepId} lists reports, but the call makes none: it has no schema, or answerBy: 'native'.`,
      );
    if (report && fixture?.kind === 'declined') await report.decline(fixture.error ?? '');
    else if (fixture?.error !== undefined) {
      const message = `Step ${request.call.stepId}: ${fixture.error}`;
      if (fixture.kind === undefined) throw new Error(message);
      const error = new HarnessError({
        harness: request.harness,
        kind: fixture.kind,
        exit: { code: 0, signal: null },
        failure: null,
        reason: fixture.error,
        stderr: '',
        stdout: '',
      });
      // The same text as a kindless rule, so settled messages and their export stay identical.
      error.message = message;
      throw error;
    }
    const output =
      fixture && Object.hasOwn(fixture, 'output')
        ? fixture.output
        : fixture === undefined
          ? request.outputSchema === null
            ? `[dry-run ${request.harness} ${request.call.stepId}]`
            : synthesizeOutput(request.outputSchema, request.call.stepId, 'calls')
          : undefined;
    if (report)
      for (const result of fixture?.reports ?? (output === undefined ? [] : [output]))
        if ((await report.submit(result)).final) break;
    return {
      text:
        fixture?.text ??
        (report
          ? ''
          : request.outputSchema === null && typeof output === 'string'
            ? output
            : JSON.stringify(output)),
      sessionId: null,
      usage: {
        inputTokens: fixture?.usage?.inputTokens ?? null,
        outputTokens: fixture?.usage?.outputTokens ?? null,
        costUsd: fixture?.usage?.costUsd ?? null,
      },
    };
  }
}

/** Answers synthesized from a decision step's schema, with no served model. */
function synthesizedDecision(request: DecisionFixtureRequest): DecisionFixtureResponse {
  const result = synthesizeOutput(request.schema, request.stepId, 'decisions');
  const answers =
    typeof result === 'object' && result !== null && !Array.isArray(result)
      ? result['answers']
      : undefined;
  return {
    answers:
      typeof answers === 'object' && answers !== null && !Array.isArray(answers) ? answers : {},
    model: null,
  };
}
