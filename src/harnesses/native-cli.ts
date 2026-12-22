import { resolveIsolation, validateAgentOptions } from '../harness-kit.js';
import { isAbsolute, resolve } from 'node:path';
import type {
  AgentUsage,
  AgyOptions,
  Harness,
  HarnessRequestInput,
  BuiltinHarnessRequestInput,
  ClaudeOptions,
  CodexOptions,
  HarnessResponse,
  HarnessMetadata,
  HarnessInvocation,
  ProjectInstructions,
} from '../harness-kit.js';
import type { ExecutionPolicy } from '../harness-kit.js';
import { attachHarnessEvidence, boundedResponse, HarnessError } from '../harness-kit.js';
import { runProcess } from '../harness-kit.js';
import { ConfigurationError } from '../harness-kit.js';
import type { ProcessResult } from '../harness-kit.js';
import { invocationRequest, materializeInvocation, planInvocation } from './invocation.js';
import type { CliArgumentPlan } from './invocation.js';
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
  agyInstructionWarning,
  detectAgyProjectInstructionSources,
  detectAgyUserInstructionSources,
} from './agy-instructions.js';
import { claudeConfigDirOf, detectClaudeUserInstructionSources } from './claude-instructions.js';
import { userHomeOf } from './instruction-files.js';
import {
  childEnvironment,
  validateScrubEnvironment,
  type ScrubEnvironment,
} from './environment.js';

type NativeRequest = HarnessRequestInput<ClaudeOptions | CodexOptions | AgyOptions>;

function assertBuiltinRequest(
  request: HarnessRequestInput,
): asserts request is BuiltinHarnessRequestInput {
  if (request.harness !== 'claude' && request.harness !== 'codex' && request.harness !== 'agy')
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
  /** Antigravity CLI executable, resolved through PATH by default. */
  readonly agyBinary?: string;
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
  /** Prompt (or JSONL stream-json input frame for Antigravity) sent through stdin. */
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

/** Invoke installed Claude Code, Codex, and Antigravity CLIs with native auth and bounded processes. */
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

  #binary(harness: 'claude' | 'codex' | 'agy'): string {
    return harness === 'claude'
      ? (this.options.claudeBinary ?? 'claude')
      : harness === 'codex'
        ? (this.options.codexBinary ?? 'codex')
        : (this.options.agyBinary ?? 'agy');
  }

  /** Adapter-owned defaults exposed to the runtime for accurate per-attempt policy records. */
  public policyDefaults(harness: string): ExecutionPolicy {
    if (harness !== 'claude' && harness !== 'codex' && harness !== 'agy')
      throw new Error(`CliHarness does not support harness ${harness}.`);
    return {
      timeoutMs: defaultTimeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      maxRetainedBytes: this.maxOutputBytes,
      maxStreamBytes: this.maxStreamBytes,
      killGraceMs: this.killGraceMs,
      binary: this.#binary(harness),
      ...(harness === 'claude'
        ? { maxTurns: defaultMaxTurns, maxBudgetUsd: defaultMaxBudgetUsd }
        : {}),
    };
  }

  /** Validate and describe the exact invocation without filesystem writes or child processes. */
  public plan(
    request: NativeRequest,
    context?: Pick<HarnessInvocation, 'sessionId' | 'policy'>,
  ): CliHarnessPlan {
    assertBuiltinRequest(request);
    // Validation before launch rejects as configuration, never as a settled effect failure;
    // planInvocation applies the same rule to option and output-schema validation.
    if (!isAbsolute(request.cwd))
      throw new ConfigurationError('Harness cwd must be an absolute path.');
    return {
      ...planInvocation(request, context?.sessionId),
      binary: this.#binary(request.harness),
      cwd: request.cwd,
      stdin:
        request.harness === 'agy'
          ? `${JSON.stringify({ event: 'user', message: { content: request.options.prompt } })}\n`
          : request.options.prompt,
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
    const binary = this.#binary(request.harness);
    const environment = childEnvironment(request.options.env, this.options.scrubEnv);
    // Codex and Antigravity load user-level files in every isolation mode, so detection never
    // depends on it. Project files depend on cwd and are reported by projectInstructions instead.
    const codexInstructions =
      request.harness === 'codex'
        ? await detectCodexUserInstructionSources({
            codexHome: codexHomeOf(environment.env),
            home: userHomeOf(environment.env),
            cwd: request.cwd,
            signal,
          })
        : undefined;
    const agyInstructions =
      request.harness === 'agy'
        ? await detectAgyUserInstructionSources({
            home: userHomeOf(environment.env),
            cwd: request.cwd,
            signal,
          })
        : undefined;
    const instructions = codexInstructions ?? agyInstructions;
    const instructionWarning =
      (codexInstructions && codexInstructionWarning(codexInstructions)) ??
      (agyInstructions && agyInstructionWarning(agyInstructions));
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
   * process: for Codex and Antigravity, the project instruction/rule/skill files for `request.cwd`;
   * for an inherit-mode Claude call, the user CLAUDE.md in its configuration directory (and
   * $HOME/.claude/CLAUDE.md when HOME is an ancestor of the cwd). A restricted Claude call reports
   * nothing. Read problems become warnings; only an abort rejects.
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
    else if (request.harness === 'agy')
      detected = await detectAgyProjectInstructionSources({
        cwd: request.cwd,
        home: userHomeOf(environment),
        signal: context.signal,
      });
    else if (resolveIsolation(request.options).isolation === 'inherit')
      detected = await detectClaudeUserInstructionSources({
        configDir: claudeConfigDirOf(environment),
        cwd: request.cwd,
        home: userHomeOf(environment),
        signal: context.signal,
      });
    else return undefined;
    const { sources, warnings } = detected;
    return { sources, ...(warnings.length ? { warnings: [...warnings] } : {}) };
  }

  /** Execute a fresh headless session, rejecting cancellation, limits, and protocol failures. */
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
    const stream = new HarnessStream(
      request.harness,
      request.outputSchema !== null,
      plan.maxRetainedBytes,
      context,
      request.options.model ?? null,
    );
    const environment = childEnvironment(request.options.env, this.options.scrubEnv).env;
    // A private home copies auth.json from the home this child would otherwise use.
    const invocation = await materializeInvocation(plan, input, {
      codexHome: resolve(plan.cwd, codexHomeOf(environment)),
    });
    let processResult: ProcessResult | undefined;
    try {
      const result = await runProcess({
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
      processResult = result;
      // The child has exited, so a private home's refreshed credentials can be written back.
      const warnings = [...result.warnings, ...(await invocation.settle())];
      const outcome = await stream.finish(result.stderr);
      const diagnostics = stream.diagnostics(result.stderr, result.warnings);
      if (result.code === 0 && result.signal === null && outcome.kind === 'success')
        return {
          ...outcome.response,
          sessionId: outcome.response.sessionId ?? stream.protocol.sessionId,
          diagnostics,
          text: invocation.decode(outcome.response.text),
          ...((outcome.response.warnings?.length ?? 0) + warnings.length
            ? { warnings: [...(outcome.response.warnings ?? []), ...warnings] }
            : {}),
        };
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
        rawText: stream.protocol.text,
        sessionId: stream.protocol.sessionId,
        ...(stream.protocol.usage === null ? {} : { usage: stream.protocol.usage }),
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
      if (error instanceof Error && 'code' in error && error.code === 'QUIET_CHOIR_PROTOCOL') {
        const cleanup = await invocation.settle();
        const failure = new HarnessError({
          harness: request.harness,
          exit: { code: captured?.code ?? null, signal: captured?.signal ?? null },
          failure: null,
          reason: error.message,
          stderr: captured?.stderr ?? '',
          stdout: stream.stdoutTail,
          sessionId: stream.protocol.sessionId,
          ...(stream.protocol.usage === null ? {} : { usage: stream.protocol.usage }),
          diagnostics: stream.diagnostics(captured?.stderr ?? '', captured?.warnings),
          rawText: stream.protocol.text,
        });
        if (cleanup.length) failure.message += ` Cleanup: ${cleanup.join(' ')}`;
        throw failure;
      }
      attachHarnessEvidence(error, {
        sessionId: stream.protocol.sessionId,
        usage: stream.protocol.usage,
        diagnostics: stream.diagnostics(captured?.stderr ?? '', captured?.warnings),
        ...boundedResponse(stream.protocol.text),
      });
      throw error;
    } finally {
      await invocation.dispose();
    }
  }
}
