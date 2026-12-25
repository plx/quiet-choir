import { resolveIsolation, validateAgentOptions } from '../harness-kit.js';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  AgentDiagnostics,
  AgentUsage,
  Harness,
  HarnessRequestInput,
  BuiltinHarnessRequestInput,
  ClaudeOptions,
  CodexOptions,
  HarnessResponse,
  HarnessMetadata,
  HarnessInvocation,
  JsonValue,
  ProjectInstructions,
  ReportServer,
  SessionFiles,
} from '../harness-kit.js';
import type { ExecutionPolicy } from '../harness-kit.js';
import { attachHarnessEvidence, boundedResponse, HarnessError } from '../harness-kit.js';
import { runProcess } from '../harness-kit.js';
import { ConfigurationError, serveReport } from '../harness-kit.js';
import type { ProcessResult } from '../harness-kit.js';
import { invocationRequest, materializeInvocation, planInvocation } from './invocation.js';
import type { CliArgumentPlan } from './invocation.js';
import {
  checkClaudeReviewer,
  claudeReviewArguments,
  claudeReviewPrompt,
  claudeReviewScrub,
  ClaudeReview,
  reviewStopped,
} from './claude-review.js';
import { codexReviewOutcome } from './codex-review.js';
import type { ProtocolOutcome } from './protocol.js';
import {
  claudeSessionFiles,
  codexSessionFiles,
  codexUsageSince,
  earlierTotals,
} from './session-files.js';
import { HarnessStream } from './stream.js';
import {
  gradeHarnessVersion,
  testedHarnessVersions,
  untestedVersionWarning,
} from './tested-versions.js';
import {
  codexHomeOf,
  codexInstructionWarning,
  detectCodexProjectInstructionSources,
  detectCodexUserInstructionSources,
} from './codex-instructions.js';
import {
  claudeConfigDirOf,
  detectClaudeInstructionSources,
  loadsAddedClaudeMd,
} from './claude-instructions.js';
import { userHomeOf } from './instruction-files.js';
import { claudeUsage } from './usage.js';
import {
  childEnvironment,
  claudeCallScrub,
  validateScrubEnvironment,
  type ScrubEnvironment,
} from './environment.js';

type NativeRequest = HarnessRequestInput<ClaudeOptions | CodexOptions>;

function assertBuiltinRequest(
  request: HarnessRequestInput,
): asserts request is BuiltinHarnessRequestInput {
  if (request.harness !== 'claude' && request.harness !== 'codex')
    throw new Error(
      `CliHarness does not support harness ${request.harness}; register a named adapter.`,
    );
  // Option validation happens before launch, so it rejects as configuration (never settled).
  try {
    validateAgentOptions(request.harness, request.options);
  } catch (error) {
    throw new ConfigurationError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

/**
 * How a program can still fail when its review has already arrived. A failure without one of these
 * codes, such as a program that could not be stopped or a checkpoint that was not written, stands.
 */
const lateFailures: ReadonlySet<unknown> = new Set([
  'ETIMEDOUT',
  'QUIET_CHOIR_IDLE_TIMEOUT',
  'QUIET_CHOIR_OUTPUT_LIMIT',
  'QUIET_CHOIR_PROTOCOL',
  reviewStopped,
]);

/** What the program reads: a review starts from its target, not from the call's prompt. */
function standardInput({ harness, options, review }: BuiltinHarnessRequestInput): string {
  if (!review) return options.prompt;
  // Codex has the instructions and the target in its arguments.
  return harness === 'codex' ? '' : claudeReviewPrompt(claudeReviewArguments(review, options));
}

const defaultTimeoutMs = 300_000;
const defaultMaxTurns = 10;
const defaultMaxBudgetUsd = 0.5;

/** Executable overrides and resource limits for headless harness processes. */
export interface CliHarnessOptions {
  /** Extend the default host-session scrub list, or explicitly disable it with false. */
  readonly scrubEnv?: ScrubEnvironment;
  /** Claude executable, resolved through PATH by default. */
  readonly claudeBinary?: string;
  /** Codex executable, resolved through PATH by default. */
  readonly codexBinary?: string;
  /** Legacy alias for maxRetainedBytes. */
  readonly maxOutputBytes?: number;
  /** Retained parser state and single-line limit; defaults to 8 MiB. */
  readonly maxRetainedBytes?: number;
  /** Combined raw stdout/stderr safety cap; defaults to 1 GiB. */
  readonly maxStreamBytes?: number;
  /** Milliseconds to wait after SIGTERM before SIGKILL; defaults to 3000. */
  readonly killGraceMs?: number;
}

/** Pure, serializable process plan; planning never probes binaries or creates files. */
export interface CliHarnessPlan extends CliArgumentPlan {
  /** Selected executable. */
  readonly binary: string;
  /** Absolute working directory. */
  readonly cwd: string;
  /** Prompt sent through stdin. */
  readonly stdin: string;
  /** Resolved per-call deadline in milliseconds. */
  readonly timeoutMs: number;
  /** Resolved idle deadline (no stdout/stderr for this long), or null when unset. */
  readonly idleTimeoutMs: number | null;
  /** Legacy alias for maxRetainedBytes. */
  readonly maxOutputBytes: number;
  /** Retained parser state and single-line byte limit. */
  readonly maxRetainedBytes: number;
  /** Combined raw stdout/stderr safety cap. */
  readonly maxStreamBytes: number;
  /** Grace period before forced termination. */
  readonly killGraceMs: number;
}

/** What planning a call needs of its invocation. */
export type CliPlanContext = Pick<
  HarnessInvocation,
  'sessionId' | 'policy' | 'report' | 'keepSession' | 'continueFrom'
>;

/** What Codex prints when a server that it must have did not start. */
const missingServer = 'required MCP servers failed to initialize';

/** How long a report waits for the program's own line about the call, which normally comes first. */
const callerWaitMs = 5000;

/**
 * Whether the main agent made a call of the report tool. Without any word about the caller it is
 * the main agent's, unless a subagent has worked in this session. @internal
 */
export async function madeByMainAgent(
  stream: Pick<HarnessStream, 'reporter' | 'sawSubagent'>,
  meta: Readonly<Record<string, JsonValue>>,
  ended: () => boolean,
  waitMs: number = callerWaitMs,
): Promise<boolean> {
  const end = performance.now() + waitMs;
  for (;;) {
    const caller = stream.reporter(meta);
    if (caller !== undefined) return caller === 'main';
    if (ended() || performance.now() >= end) return !stream.sawSubagent;
    await delay(50);
  }
}

/** The codes of a process that its deadline, or its deadline for output, stopped. */
const timeLimits: ReadonlySet<unknown> = new Set(['ETIMEDOUT', 'QUIET_CHOIR_IDLE_TIMEOUT']);

function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${name} must be a positive safe integer.`);
  return value;
}

function timerDuration(value: number, name: string): number {
  positive(value, name);
  if (value > 2_147_483_647) throw new Error(`${name} must not exceed 2147483647ms.`);
  return value;
}

/** Invoke installed Claude Code and Codex CLIs with subscription authentication and bounded processes. */
export class NativeCliHarness implements Harness {
  /** Native CLI execution provenance. */
  public readonly kind = 'cli';
  private readonly options: CliHarnessOptions;
  private readonly maxOutputBytes: number;
  private readonly maxStreamBytes: number;
  private readonly killGraceMs: number;

  /** Configure executable paths or retain the CLIs found on PATH. */
  public constructor(options: CliHarnessOptions = {}) {
    validateScrubEnvironment(options.scrubEnv);
    this.options = {
      ...options,
      ...(options.scrubEnv !== undefined && options.scrubEnv !== false
        ? { scrubEnv: [...options.scrubEnv] }
        : {}),
    };
    if (options.maxOutputBytes !== undefined) positive(options.maxOutputBytes, 'maxOutputBytes');
    this.maxOutputBytes = positive(
      options.maxRetainedBytes ?? options.maxOutputBytes ?? 8 * 1024 * 1024,
      'maxRetainedBytes',
    );
    if (this.maxOutputBytes > 2_147_483_647)
      throw new Error('maxRetainedBytes must not exceed 2147483647.');
    this.maxStreamBytes = positive(options.maxStreamBytes ?? 1024 ** 3, 'maxStreamBytes');
    this.killGraceMs = timerDuration(options.killGraceMs ?? 3000, 'killGraceMs');
  }

  /** Adapter-owned defaults exposed to the runtime for accurate per-attempt policy records. */
  public policyDefaults(harness: string): ExecutionPolicy {
    if (harness !== 'claude' && harness !== 'codex')
      throw new Error(`CliHarness does not support harness ${harness}.`);
    return {
      timeoutMs: defaultTimeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      maxRetainedBytes: this.maxOutputBytes,
      maxStreamBytes: this.maxStreamBytes,
      killGraceMs: this.killGraceMs,
      binary:
        harness === 'claude'
          ? (this.options.claudeBinary ?? 'claude')
          : (this.options.codexBinary ?? 'codex'),
      ...(harness === 'claude'
        ? { maxTurns: defaultMaxTurns, maxBudgetUsd: defaultMaxBudgetUsd }
        : {}),
    };
  }

  /** Validate and describe the exact invocation without filesystem writes or child processes. */
  public plan(request: NativeRequest, context?: CliPlanContext): CliHarnessPlan {
    assertBuiltinRequest(request);
    // Validation before launch rejects as configuration, never as a settled effect failure;
    // planInvocation applies the same rule to option and output-schema validation.
    if (!isAbsolute(request.cwd))
      throw new ConfigurationError('Harness cwd must be an absolute path.');
    return {
      ...planInvocation(
        context?.report ? { ...request, outputSchema: null } : request,
        context?.sessionId,
        context?.report?.directory,
        context,
      ),
      binary:
        request.harness === 'claude'
          ? (this.options.claudeBinary ?? 'claude')
          : (this.options.codexBinary ?? 'codex'),
      cwd: request.cwd,
      stdin: context?.continueFrom?.message ?? standardInput(request),
      timeoutMs: request.options.timeoutMs ?? defaultTimeoutMs,
      idleTimeoutMs: request.options.idleTimeoutMs ?? null,
      maxOutputBytes:
        context?.policy?.maxRetainedBytes ?? context?.policy?.maxOutputBytes ?? this.maxOutputBytes,
      maxRetainedBytes:
        context?.policy?.maxRetainedBytes ?? context?.policy?.maxOutputBytes ?? this.maxOutputBytes,
      maxStreamBytes: positive(
        context?.policy?.maxStreamBytes ?? this.maxStreamBytes,
        'maxStreamBytes',
      ),
      killGraceMs: this.killGraceMs,
    };
  }

  /** Read the selected executable version without inference; failures become diagnostics. */
  public async metadata(
    request: NativeRequest,
    context: HarnessInvocation,
  ): Promise<HarnessMetadata> {
    assertBuiltinRequest(request);
    const { signal } = context;
    const binary =
      request.harness === 'claude'
        ? (this.options.claudeBinary ?? 'claude')
        : (this.options.codexBinary ?? 'codex');
    const environment = childEnvironment(request.options.env, this.options.scrubEnv);
    // Codex loads these files in every isolation mode, so detection never depends on it. Project
    // files depend on the call's cwd and are reported by projectInstructions instead.
    const instructions =
      request.harness === 'codex'
        ? await detectCodexUserInstructionSources({
            codexHome: codexHomeOf(environment.env),
            home: userHomeOf(environment.env),
            cwd: request.cwd,
            signal,
          })
        : undefined;
    const instructionWarning = instructions && codexInstructionWarning(instructions);
    const instructionFields = (warnings: readonly string[]): Partial<HarnessMetadata> => {
      const all = [...warnings, ...(instructionWarning ? [instructionWarning] : [])];
      if (instructions) all.push(...instructions.warnings);
      return {
        ...(all.length ? { warnings: all } : {}),
        ...(instructions ? { instructionSources: instructions.sources } : {}),
      };
    };
    try {
      const result = await runProcess({
        binary,
        args: ['--version'],
        cwd: request.cwd,
        input: '',
        timeoutMs: 10_000,
        maxOutputBytes: 16_384,
        killGraceMs: this.killGraceMs,
        signal,
        trackProcess: (child) => context.trackProcess(child),
        env: environment.env,
        inheritEnv: false,
      });
      const version =
        result.code === 0
          ? /\b[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?\b/u.exec(result.stdout)?.[0]
          : undefined;
      const warnings = [...result.warnings];
      if (version === undefined || result.stderr.trim())
        warnings.push(
          `${binary} version discovery: ${result.stderr.trim().slice(-1024) || 'unrecognized version output'}`,
        );
      if (
        version !== undefined &&
        gradeHarnessVersion(version, testedHarnessVersions[request.harness]) !== 'pass'
      )
        warnings.push(untestedVersionWarning(request.harness, binary, version));
      return {
        binary,
        version: version ?? null,
        environment: environment.summary,
        ...instructionFields(warnings),
      };
    } catch (error) {
      signal.throwIfAborted();
      return {
        binary,
        version: null,
        environment: environment.summary,
        ...instructionFields([
          `${binary} version discovery failed: ${error instanceof Error ? error.message : String(error)}`,
        ]),
      };
    }
  }

  /**
   * Detect the instruction files one call loads that depend on the call, without spawning a
   * process: for Codex, the project AGENTS and skill files for `request.cwd`; for an inherit-mode
   * Claude call, the user, project and added-directory files it reads. A restricted Claude call
   * reports nothing, unless the child environment makes it read CLAUDE.md files from its `addDirs`.
   * Read problems become warnings; only an abort rejects.
   */
  public async projectInstructions(
    request: NativeRequest,
    context: Pick<HarnessInvocation, 'signal'>,
  ): Promise<ProjectInstructions | undefined> {
    assertBuiltinRequest(request);
    const environment = childEnvironment(request.options.env, this.options.scrubEnv).env;
    let detected: {
      readonly sources: ProjectInstructions['sources'];
      readonly warnings: readonly string[];
    };
    if (request.harness === 'codex')
      detected = await detectCodexProjectInstructionSources({
        cwd: request.cwd,
        home: userHomeOf(environment),
        signal: context.signal,
      });
    else {
      const inherit = resolveIsolation(request.options).isolation === 'inherit';
      const { addDirs = [] } = request.options;
      const addedClaudeMd = loadsAddedClaudeMd(environment);
      if (!inherit && !(addedClaudeMd && addDirs.length)) return undefined;
      detected = await detectClaudeInstructionSources({
        inherit,
        configDir: claudeConfigDirOf(environment),
        cwd: request.cwd,
        home: userHomeOf(environment),
        addDirs,
        addedClaudeMd,
        signal: context.signal,
      });
    }
    const { sources, warnings } = detected;
    return { sources, ...(warnings.length ? { warnings: [...warnings] } : {}) };
  }

  /**
   * Where the program keeps the conversation of a call, or null for one that cannot be continued: a
   * review, and a Codex call whose home folder is temporary.
   */
  public sessionFiles(request: NativeRequest): SessionFiles | null {
    assertBuiltinRequest(request);
    const { env } = childEnvironment(request.options.env, this.options.scrubEnv);
    if (request.review) return null;
    if (request.harness === 'claude')
      return claudeSessionFiles(resolve(request.cwd, claudeConfigDirOf(env)));
    return request.options.instructions === 'none'
      ? null
      : codexSessionFiles(resolve(request.cwd, codexHomeOf(env)));
  }

  /**
   * What a call used, from its conversation, for one that was stopped before it printed a count.
   * Codex counts there after every request. Claude Code does so only when a session ends by itself.
   */
  public sessionUsage(
    request: NativeRequest,
    path: string,
    since: string,
  ): Promise<AgentUsage | null> {
    return request.harness === 'codex'
      ? codexUsageSince(path, since, request.options.model ?? null)
      : Promise.resolve(null);
  }

  /** Execute one headless session, rejecting cancellation, limits, and protocol failures. */
  public async invoke(
    request: NativeRequest,
    context: HarnessInvocation,
  ): Promise<
    HarnessResponse & {
      /** Native adapters always return normalized usage, including explicit unknown measurements. */
      readonly usage: AgentUsage;
    }
  > {
    assertBuiltinRequest(request);
    const { signal } = context;
    signal.throwIfAborted();
    // Reject a relative cwd as configuration before any image is snapshotted against it.
    if (!isAbsolute(request.cwd))
      throw new ConfigurationError('Harness cwd must be an absolute path.');
    const input = await invocationRequest(request, signal);
    const plan = this.plan(input, context);
    const report = request.outputSchema === null ? undefined : context.report;
    const model = request.options.model ?? null;
    let claudeReview: ClaudeReview | undefined;
    if (input.harness === 'claude' && input.review) {
      checkClaudeReviewer(context.cliVersion);
      claudeReview = new ClaudeReview(input.review, input.options);
    }
    const earlier =
      context.continueFrom && (await earlierTotals(request.harness, context.continueFrom.path));
    const stream = new HarnessStream(
      request.harness,
      request.outputSchema !== null && report === undefined && !input.review,
      plan.maxRetainedBytes,
      context,
      model,
      report !== undefined,
      claudeReview &&
        ((event) => {
          claudeReview.feed(event);
        }),
      earlier,
    );
    const { scrubEnv } = this.options;
    const overriding =
      input.harness !== 'claude'
        ? []
        : claudeReview
          ? claudeReviewScrub
          : claudeCallScrub(input.options);
    const environment = childEnvironment(
      request.options.env,
      scrubEnv === false ? false : [...(scrubEnv ?? []), ...overriding],
    ).env;
    const databases = environment['CODEX_SQLITE_HOME'];
    // A private home copies auth.json from the home this child would otherwise use.
    const invocation = await materializeInvocation(
      plan,
      report === undefined ? input : { ...input, outputSchema: null },
      {
        codexHome: resolve(plan.cwd, codexHomeOf(environment)),
        ...(databases ? { codexDatabases: resolve(plan.cwd, databases) } : {}),
      },
    );
    // What the stream says a failed call used. Codex prints zero tokens for every review, which is no
    // count.
    const streamUsage = (): { readonly usage?: AgentUsage } => {
      const { usage } = stream.protocol;
      return (input.review && request.harness === 'codex') || usage === null ? {} : { usage };
    };
    const claudeReviewOutcome = (
      review: ClaudeReview,
      program: ProtocolOutcome,
    ): Promise<ProtocolOutcome> =>
      review.outcome(program, {
        sessionId: stream.protocol.sessionId,
        usage: stream.protocol.usage ?? claudeUsage({}, model),
      });
    /** The response to return, with what the cleanup of the call had to say. */
    const answered = (
      { response }: Extract<ProtocolOutcome, { readonly kind: 'success' }>,
      diagnostics: AgentDiagnostics,
      warnings: readonly string[],
    ): HarnessResponse & { readonly usage: AgentUsage } => ({
      ...response,
      sessionId: response.sessionId ?? stream.protocol.sessionId,
      diagnostics,
      text: invocation.decode(response.text),
      ...((response.warnings?.length ?? 0) + warnings.length
        ? { warnings: [...(response.warnings ?? []), ...warnings] }
        : {}),
    });
    let processResult: ProcessResult | undefined;
    let reports: ReportServer | undefined;
    let ended = false;
    try {
      if (report !== undefined && request.outputSchema !== null)
        reports = await serveReport(report, {
          schema: request.outputSchema,
          // Codex shortens input schemas and keeps descriptions; Claude Code does the opposite.
          describeSchema: request.harness === 'codex',
          fromMainAgent: (meta) => madeByMainAgent(stream, meta, () => ended),
        });
      const running = runProcess({
        binary: plan.binary,
        args: invocation.args,
        cwd: plan.cwd,
        input: plan.stdin,
        timeoutMs: plan.timeoutMs,
        ...(plan.idleTimeoutMs === null ? {} : { idleTimeoutMs: plan.idleTimeoutMs }),
        maxOutputBytes: plan.maxOutputBytes,
        stream: {
          maxBytes: plan.maxStreamBytes,
          stdout: (chunk) => stream.stdout(chunk),
          stderr: (chunk) => stream.stderr(chunk),
        },
        killGraceMs: plan.killGraceMs,
        signal,
        trackProcess: (child) => context.trackProcess(child),
        env: {
          ...environment,
          ...invocation.env,
          QUIET_CHOIR_RUN_ID: context.runId,
          QUIET_CHOIR_STEP_ID: context.stepId,
          QUIET_CHOIR_ATTEMPT: String(context.attempt),
          QUIET_CHOIR_IDEMPOTENCY_KEY: `${context.runId}/${context.stepId}`,
        },
        inheritEnv: false,
      });
      const result = await running.finally(async () => {
        ended = true;
        // A report that the program saved just before it ended still counts.
        await reports?.close();
      });
      processResult = result;
      // The child has exited, so a private home's refreshed credentials can be written back.
      const warnings = [...result.warnings, ...(await invocation.settle())];
      const finished = await stream.finish(result.stderr);
      const home = invocation.env?.['CODEX_HOME'];
      const outcome = claudeReview
        ? await claudeReviewOutcome(claudeReview, finished)
        : input.review && home !== undefined
          ? await codexReviewOutcome(finished, {
              review: input.review,
              home,
              sessionId: stream.protocol.sessionId,
              requestedModel: model,
            })
          : finished;
      const diagnostics = stream.diagnostics(result.stderr, result.warnings);
      if (
        reports?.listed() === false &&
        (result.code === 0 || result.stderr.includes(missingServer))
      )
        throw new ConfigurationError(
          `${request.harness} did not start the report tool, so the agent had no way to answer. ${result.stderr.trim().slice(-1024)}`.trim(),
        );
      // A Claude review succeeds when its list has arrived, also when the closing reply failed.
      const usable = claudeReview !== undefined || (result.code === 0 && result.signal === null);
      if (usable && outcome.kind === 'success') return answered(outcome, diagnostics, warnings);
      const failure = new HarnessError({
        harness: request.harness,
        exit: { code: result.code, signal: result.signal },
        failure: outcome.kind === 'failure' ? outcome.failure : null,
        reason:
          outcome.kind === 'unparseable'
            ? !stream.sawStdout && (result.code !== 0 || result.signal !== null)
              ? `exited with ${result.signal ?? `code ${String(result.code)}`} (no protocol output)`
              : outcome.reason
            : 'process failed after a successful protocol result',
        stderr: result.stderr,
        stdout: stream.stdoutTail,
        diagnostics,
        rawText: claudeReview?.text ?? stream.protocol.text,
        sessionId: stream.protocol.sessionId,
        ...streamUsage(),
        ...(outcome.kind === 'success'
          ? {
              kind: 'process',
              ...(outcome.response.turns === undefined ? {} : { turns: outcome.response.turns }),
              ...(outcome.response.permissionDenials === undefined
                ? {}
                : { permissionDenials: outcome.response.permissionDenials }),
              usage: outcome.response.usage,
              sessionId: outcome.response.sessionId,
            }
          : {}),
      });
      if (warnings.length) failure.message += ` Cleanup: ${warnings.join(' ')}`;
      throw failure;
    } catch (error) {
      const captured =
        processResult ??
        (error instanceof Error && 'processResult' in error
          ? (error.processResult as ProcessResult)
          : undefined);
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      // What the review came to, when it had ended before the program was stopped.
      const ended =
        claudeReview &&
        claudeReview.text !== null &&
        error instanceof Error &&
        !signal.aborted &&
        lateFailures.has(code)
          ? await claudeReviewOutcome(claudeReview, { kind: 'unparseable', reason: error.message })
          : undefined;
      if (ended?.kind === 'success')
        return answered(
          ended,
          stream.diagnostics(captured?.stderr ?? '', captured?.warnings),
          captured?.warnings ?? [],
        );
      // Codex waits for the network until a time limit stops it, and that says nothing about the work.
      const unreachable = stream.waitingForNetwork && timeLimits.has(code);
      if (
        error instanceof Error &&
        (unreachable || code === 'QUIET_CHOIR_PROTOCOL' || code === reviewStopped)
      ) {
        const cleanup = await invocation.settle();
        const failure = new HarnessError({
          harness: request.harness,
          exit: { code: captured?.code ?? null, signal: captured?.signal ?? null },
          // A review that had failed says why, and what the agent did after it does not.
          failure: ended?.kind === 'failure' ? ended.failure : null,
          ...(code === reviewStopped && !ended ? { kind: 'schema' } : {}),
          ...(unreachable ? { kind: 'network' } : {}),
          reason: unreachable
            ? `${error.message} ${request.harness} was waiting for the network.`
            : error.message,
          stderr: captured?.stderr ?? '',
          // What an agent wrote before it was stopped is in the reason.
          stdout: code === reviewStopped ? '' : stream.stdoutTail,
          sessionId: stream.protocol.sessionId,
          ...streamUsage(),
          diagnostics: stream.diagnostics(captured?.stderr ?? '', captured?.warnings),
          rawText: claudeReview?.text ?? stream.protocol.text,
        });
        if (ended) failure.message += ` Then the program was stopped: ${error.message}`;
        if (cleanup.length) failure.message += ` Cleanup: ${cleanup.join(' ')}`;
        throw failure;
      }
      attachHarnessEvidence(error, {
        sessionId: stream.protocol.sessionId,
        usage: streamUsage().usage ?? null,
        diagnostics: stream.diagnostics(captured?.stderr ?? '', captured?.warnings),
        ...boundedResponse(claudeReview?.text ?? stream.protocol.text),
      });
      throw error;
    } finally {
      // Already closed, and its failure reported above, unless no process was started.
      await reports?.close().catch(() => undefined);
      await invocation.dispose();
    }
  }
}
