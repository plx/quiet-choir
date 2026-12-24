import type { CommandWorktree } from './worktree-model.js';
import type { z } from 'zod';
import type {
  EffectResult,
  ErrorMode,
  HarnessInvocation,
  JsonValue,
  RetryPolicy,
  Settled,
  StepError,
} from './model.js';

/** Arguments run directly, or an explicitly requested operator-privileged shell. */
export type Command =
  | readonly [string, ...string[]]
  | {
      /** Explicit shell program, recorded in inspection; never interpolate untrusted values. */
      readonly shell: string;
    };

/** Semantic command inputs and changeable execution limits. */
export interface ExecOptions {
  /**
   * Run in a runtime-owned checkout. `true` or `{ base }` gives each attempt a fresh one from HEAD or
   * another commit, and throws away whatever the command writes there. A `ctx.worktree` handle keeps
   * the changes: it serializes preparation, execution and the snapshot on that shared checkout.
   */
  readonly worktree?: CommandWorktree;
  /** Directory relative to the workflow cwd. */
  readonly cwd?: string;
  /** Fingerprinted overlay; keep rotating credentials in the inherited environment. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Inherit the parent environment by default; false keeps only the `passEnv` variables, the
   * overlay and run metadata.
   */
  readonly inheritEnv?: boolean;
  /**
   * Names of host variables to pass with `inheritEnv: false`, such as `['PATH', 'HOME']`. Each is
   * read from the parent environment at launch, and one that the host lacks is skipped. The `env`
   * overlay and then the `QUIET_CHOIR_*` run metadata apply on top.
   *
   * Use it instead of copying host values into `env`, whose values are hashed into identity. Only
   * the names are recorded and part of the command's identity, sorted and without duplicates, and
   * only when there are any. A resume therefore reuses a completed command on a host with another
   * `PATH`, and an exported fixture rule still matches there, while a changed list under the same
   * ID refuses the resume. Names that are not identifiers, `QUIET_CHOIR_*` names, and any name with
   * the inherited environment, which already has them all, are rejected before the command runs.
   */
  readonly passEnv?: readonly string[];
  /**
   * Opt in to removing host agent-session variables from the inherited environment, with the same
   * patterns `childEnvironment` applies to agent children (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`,
   * `CODEX_THREAD_ID`, `TRACEPARENT` and the rest; authentication and configuration such as
   * `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and `CODEX_HOME` are kept). Use it for commands
   * that launch `claude`, `codex` or a wrapper around them. `true` applies the built-in patterns; an
   * array applies them plus those exact names. Omitted or `false` inherits the parent environment
   * unchanged, the default.
   *
   * The explicit `env` overlay applies after the scrub, so it can restore a scrubbed name, and the
   * `QUIET_CHOIR_*` run metadata is still delivered. Enabled, the scrub and its extra names (never
   * the host's values or the removed names) are part of the command's identity, so toggling it on a
   * completed step under the same ID refuses the resume. Rejected with `inheritEnv: false`, which
   * leaves nothing to scrub.
   */
  readonly scrubEnv?: boolean | readonly string[];
  /** UTF-8 stdin, delivered after durable process registration. Only its digest is recorded. */
  readonly input?: string;
  /** Accepted exits, default [0]. 'any' treats nonzero exits as data, but still rejects signals. */
  readonly okExitCodes?: readonly number[] | 'any';
  /** Deadline in milliseconds, default 300000. Policy, not replay identity. */
  readonly timeoutMs?: number;
  /** Per-stream retained bytes, default 1048576; `overflow` decides what happens past them. */
  readonly maxOutputBytes?: number;
  /**
   * What happens to a stream longer than `maxOutputBytes`. `truncate`, the default of plain exec,
   * keeps its first and its last half; `head` keeps only its start and `tail` only its end. The
   * command finishes, and the stream is an {@link OutputExcerpt} in the result. `fail` stops the
   * command and fails the attempt with kind `output-limit`, as `exec.json` always does; `exec.json`
   * refuses the other modes.
   *
   * Use `fail` when partial output would mislead: the result's streams are then plain strings, and
   * the step stays unfinished, so a resume with a larger `maxOutputBytes` runs the command again. A
   * cut result completes the step and replays as it is. With `onError: 'return'` the failure
   * settles and replays too, so a larger cap then needs a new step ID, or a fork that invalidates
   * the step.
   *
   * Policy, not replay identity, like the cap: changing it never reruns a completed command. A step
   * that completed with incomplete output rejects under `fail`, because it has no complete text to
   * return; use a new step ID, or fork the run and invalidate the step.
   */
  readonly overflow?: 'truncate' | 'head' | 'tail' | 'fail';
  /** Explicit retries for commands safe to repeat. */
  readonly retry?: RetryPolicy;
  /**
   * Throw failures by default, or save the final failure as an {@link ExecStepError} and return
   * it as `Settled`, so resume replays the same branch. Policy-free: not part of the summary.
   */
  readonly onError?: ErrorMode | undefined;
  /**
   * JSON labels recorded on the step, like `StepDefinition.meta`: `inspect` shows a step with a
   * string `integration` label as `integration.op`. Never part of identity or policy, so changing
   * a label never refuses a resume. Integration helpers use `{ integration, op }`. An exec fixture
   * rule can match a command by its `op`.
   */
  readonly meta?: Readonly<Record<string, JsonValue>>;
  /**
   * Run the real process even under a `--dry-run` rehearsal, which otherwise synthesizes the
   * command or answers it from an exec fixture rule. Declare it only for a read-only command, such
   * as `git rev-parse HEAD` or a listing that the workflow fans out over: nothing checks that the
   * command changes nothing. Outside a rehearsal it has no effect, and exec fixture rules still
   * apply. Refused with `worktree`, because a rehearsal makes no checkout. Neither identity nor
   * policy, and not recorded.
   */
  readonly live?: boolean;
}

/**
 * Saved failure of a settled command. The process fields come from the command's
 * {@link ExecDiagnostics} and are absent when the failure carried none (for example a custom
 * `ProcessRunner`'s plain error, or a record saved before these fields existed).
 *
 * With a `worktree`, the runtime's Git and `setup` run before the command, and on a handle Git again
 * after it. When one of those fails, `started` is false before the command and true after it,
 * `message` has the reason, and the other process fields are empty: Git's exit code and output are
 * not the command's.
 */
export interface ExecStepError extends StepError {
  /** Observed exit code, or null when the process did not exit normally. */
  readonly code?: number | null;
  /** Termination signal, or null on ordinary exit. */
  readonly signal?: string | null;
  /**
   * Start of the captured stdout, at most 1024 characters, present only when `stdoutTail` misses
   * it. The two never overlap.
   */
  readonly stdoutHead?: string;
  /** Last 1024 characters of stdout. */
  readonly stdoutTail?: string;
  /**
   * How many bytes of stdout are missing between its head and its tail. Absent when the two hold
   * all of it.
   */
  readonly stdoutOmittedBytes?: number;
  /** Start of the captured stderr that `stderrTail` misses, like `stdoutHead`. */
  readonly stderrHead?: string;
  /** Last 1024 characters of stderr. */
  readonly stderrTail?: string;
  /** How many bytes of stderr are missing, like `stdoutOmittedBytes`. */
  readonly stderrOmittedBytes?: number;
  /** Whether output capture was incomplete, so the heads and tails may miss output. */
  readonly truncated?: boolean;
  /**
   * How long the final attempt's process ran, with its cleanup: not the step's duration. Zero when
   * it was not measured, as for a command an exec fixture answered.
   */
  readonly durationMs?: number;
  /**
   * False when the process never started: a missing executable or working directory, a permission
   * error, or an argv the system refuses. True when it ran and then exited, was signalled, timed
   * out or printed too much. Absent when the failure does not say, as for a record saved before
   * this field, an exec fixture's error rule without it, or a custom runner's plain error.
   */
  readonly started?: boolean;
  /**
   * `exec.json` only: stdout parsed as JSON, when the output was complete, at most 16384 UTF-8
   * bytes and valid JSON whose numbers can be saved without loss. Not validated against the success
   * schema.
   */
  readonly parsed?: JsonValue;
}

/**
 * What is left of a stream longer than its cap: its two ends, as separate values, and how much is
 * missing between them. They are not one text, so show the gap when you put them together, as
 * `std.text.excerpt` does.
 */
export type OutputExcerpt = Readonly<{
  /** The start of the stream; empty under `overflow: 'tail'`. */
  head: string;
  /** The end of the stream; empty under `overflow: 'head'`. */
  tail: string;
  /**
   * How many bytes the command printed that neither end has. A character that the cut splits is
   * left out of its end and counted here.
   */
  omittedBytes: number;
}>;

/** A captured stream: its text, or the ends of one that was longer than its cap. */
export type CapturedOutput = string | OutputExcerpt;

/**
 * Captured command result, checkpointed by plain exec. With `overflow: 'fail'` it is an
 * `ExecResult<string>`: nothing is missing and both streams are plain text. Otherwise check
 * `typeof result.stdout === 'string'` before you read one, or render it with `std.text.excerpt`.
 */
export interface ExecResult<TOutput extends CapturedOutput = CapturedOutput> {
  /** Exit code, or null when terminated by a signal. */
  readonly code: number | null;
  /** Termination signal, or null on ordinary exit. */
  readonly signal: string | null;
  /** UTF-8 output: the complete text, or its ends when it was longer than the cap. */
  readonly stdout: TOutput;
  /** UTF-8 diagnostics, like `stdout`. */
  readonly stderr: TOutput;
  /**
   * Whether output is missing: a stream was longer than its cap, or a process that outlived the
   * command kept a pipe open. In that last case the stream is a string without its end.
   */
  readonly truncated: boolean;
  /** Monotonic wall time including child cleanup. */
  readonly durationMs: number;
}

/** Callable durable command API. */
export interface ExecFunction {
  /** Return complete output only, and settle a failure, which output past the cap is. */
  (
    id: string,
    command: Command,
    options: ExecOptions & { readonly overflow: 'fail'; readonly onError: 'return' },
  ): Promise<Settled<ExecResult<string>, ExecStepError>>;
  /** Return complete output only; output past the cap fails the step. */
  <TMode extends ErrorMode = 'throw'>(
    id: string,
    command: Command,
    options: ExecOptions & {
      readonly overflow: 'fail';
      readonly onError?: TMode | undefined;
    },
  ): Promise<EffectResult<ExecResult<string>, TMode, ExecStepError>>;
  /** Run once per durable ID and settle a failure; the saved outcome replays without the adapter. */
  (
    id: string,
    command: Command,
    options: ExecOptions & { readonly onError: 'return' },
  ): Promise<Settled<ExecResult, ExecStepError>>;
  /** Run once per durable ID; completed results replay without invoking the adapter. */
  <TMode extends ErrorMode = 'throw'>(
    id: string,
    command: Command,
    options?: ExecOptions & { readonly onError?: TMode | undefined },
  ): Promise<EffectResult<ExecResult, TMode, ExecStepError>>;
  /** Parse and validate stdout, settling a failure as an {@link ExecStepError}. */
  json<T>(
    id: string,
    command: Command,
    options: ExecOptions & { readonly schema: z.ZodType<T>; readonly onError: 'return' },
  ): Promise<Settled<T, ExecStepError>>;
  /** Parse stdout, validate it, and checkpoint only the parsed value. */
  json<T, TMode extends ErrorMode = 'throw'>(
    id: string,
    command: Command,
    options: ExecOptions & { readonly schema: z.ZodType<T>; readonly onError?: TMode | undefined },
  ): Promise<EffectResult<T, TMode, ExecStepError>>;
}

/**
 * Options for a command a local step callback issues through `context.exec`: the options of
 * {@link ExecOptions} without `worktree`, `retry` and `live`. The command is not a durable effect:
 * it is never replayed or reused, so `onError: 'return'` resolves to a failure value that a rerun
 * of the parent produces again. The runtime does keep the command and its raw result on the
 * parent's step record for fixture export; see {@link StepExecFunction}. `meta` is not recorded: it
 * only labels the command for exec fixture rules, which can match its `op`.
 */
export type StepExecOptions = Omit<ExecOptions, 'worktree' | 'retry' | 'live'>;

/** Options for a command a poll observer issues through `context.exec`. */
export interface PollExecOptions extends StepExecOptions {
  /**
   * Run the real process even under a `--dry-run` rehearsal, which otherwise synthesizes the
   * command or answers it from an exec fixture rule. Keep it to read-only observations, such as the
   * initial check of a wait. Outside a rehearsal it changes nothing: exec fixture rules still apply.
   */
  readonly live?: boolean;
}

/**
 * Non-durable command API of a local step callback or poll observer (`context.exec`). A call takes
 * no step ID and is not an effect: it is never replayed or reused, and every rerun of the parent
 * runs it again, so commands run at least once. Its child is owned by the parent step or wait and
 * attempt, so orphan recovery covers it, and it carries the parent's run metadata, including
 * `QUIET_CHOIR_IDEMPOTENCY_KEY`. Under a rehearsal they are synthesized or answered by exec fixture
 * rules, like `ctx.exec`. A command still running when the callback or observation settles is
 * terminated.
 *
 * The commands are still recorded, for `workflow fixtures` only. The parent's step or wait record
 * keeps `innerCommands`: each command's argv or shell source, the `envSha256` and `inputSha256`
 * digests (never environment values or stdin) and the raw process result (exit code, signal,
 * stdout and stderr, up to 1 MiB per attempt and 16 MiB per run), even when the call succeeds,
 * fails or is schema-parsed by `json`. A secret a command prints is therefore stored in the
 * checkpoint and journal, and a schema does not filter it out. Keep secrets out of command output.
 */
export interface StepExecFunction<TOptions extends StepExecOptions = StepExecOptions> {
  /** Return complete output only, and a failure, which output past the cap is, as a value. */
  (
    command: Command,
    options: TOptions & { readonly overflow: 'fail'; readonly onError: 'return' },
  ): Promise<Settled<ExecResult<string>, ExecStepError>>;
  /** Return complete output only; output past the cap throws an `ExecError`. */
  <TMode extends ErrorMode = 'throw'>(
    command: Command,
    options: TOptions & {
      readonly overflow: 'fail';
      readonly onError?: TMode | undefined;
    },
  ): Promise<EffectResult<ExecResult<string>, TMode, ExecStepError>>;
  /** Run a command and return a failure as a value instead of throwing it. It is not replayed. */
  (
    command: Command,
    options: TOptions & { readonly onError: 'return' },
  ): Promise<Settled<ExecResult, ExecStepError>>;
  /** Run a command; a failure throws an `ExecError` into the parent attempt. */
  <TMode extends ErrorMode = 'throw'>(
    command: Command,
    options?: TOptions & { readonly onError?: TMode | undefined },
  ): Promise<EffectResult<ExecResult, TMode, ExecStepError>>;
  /** Parse and validate stdout, returning a failure as a value. The raw stdout is still recorded. */
  json<T>(
    command: Command,
    options: TOptions & { readonly schema: z.ZodType<T>; readonly onError: 'return' },
  ): Promise<Settled<T, ExecStepError>>;
  /** Parse stdout as JSON and validate it with the schema. */
  json<T, TMode extends ErrorMode = 'throw'>(
    command: Command,
    options: TOptions & { readonly schema: z.ZodType<T>; readonly onError?: TMode | undefined },
  ): Promise<EffectResult<T, TMode, ExecStepError>>;
}

/** Normalized live request. Environment and input must never be copied into a checkpoint. */
export interface ProcessRunRequest {
  /** Explicit argv or shell command. */
  readonly command: Command;
  /** Absolute canonical working directory. */
  readonly cwd: string;
  /** Explicit environment overlay, excluding engine-supplied run metadata. */
  readonly env: Readonly<Record<string, string>>;
  /** Whether the adapter should inherit its parent environment. */
  readonly inheritEnv: boolean;
  /**
   * Present only when {@link ExecOptions.scrubEnv} is enabled (with `inheritEnv` true): extra exact
   * names to remove, sorted, on top of the built-in host agent-session patterns (empty for `true`).
   * A custom runner must honor it like `inheritEnv`: build the inherited part of the child's
   * environment without the scrubbed host names, then apply `env` and the run metadata.
   * `NodeProcessRunner` uses `childEnvironment` for this.
   */
  readonly scrubEnv?: readonly string[];
  /**
   * Present only when {@link ExecOptions.passEnv} names variables (with `inheritEnv` false): their
   * names, sorted. A custom runner must honor it like `inheritEnv`: start from these host
   * variables, skipping those the host lacks, then apply `env` and the run metadata. One that
   * ignores it would start the command without them, such as without `PATH`. Never record values.
   */
  readonly passEnv?: readonly string[];
  /** Text to send after process registration. */
  readonly input: string;
  /** Enforced wall-clock deadline. */
  readonly timeoutMs: number;
  /** Per-stream byte cap. */
  readonly maxOutputBytes: number;
  /**
   * What to do with a stream longer than `maxOutputBytes`. `truncate`, `head` and `tail` keep both
   * ends, only the start or only the end, and return it as an {@link OutputExcerpt}; `error` stops
   * the command and fails with kind `output-limit`, for structured output and `overflow: 'fail'`.
   */
  readonly capture: 'truncate' | 'head' | 'tail' | 'error';
  /** Output schema for deterministic/rehearsal adapters; null for plain exec. */
  readonly schema: JsonValue | null;
  /**
   * True for a command a step callback or poll observer issued through `context.exec`. The
   * invocation's `stepId` and `attempt` are then the parent step's or wait's. Omitted for a
   * `ctx.exec` effect.
   */
  readonly nested?: boolean;
  /**
   * True for a command declared `live: true`. Under a rehearsal such a command comes to
   * `RunOptions.processRunner`, to run for real; otherwise it says nothing. Omitted without it.
   */
  readonly live?: boolean;
  /**
   * The command's {@link ExecOptions.meta} labels, omitted without any. They say what the command is
   * for, so that exec fixture rules can match its `op`; a runner needs none of them to run it.
   */
  readonly meta?: Readonly<Record<string, JsonValue>>;
}

/** Replaceable process integration, independent of agent admission and permissions. */
export interface ProcessRunner {
  /**
   * Enforce limits, register children before stdin, reap groups, and preserve failures as ExecError.
   * For a process that never started, throw an error with `phase: 'spawn'`, or an ExecError with
   * such a `cause`, so that a settled failure reports `started: false`.
   */
  run(request: ProcessRunRequest, invocation: HarnessInvocation): Promise<ExecResult>;
}

/** Safe-to-record command description, including an explicit shell marker. */
export interface ExecSummary {
  /** Complete command; do not put secrets in argv or shell source. */
  readonly command: Command;
  /** Canonical working directory. */
  readonly cwd: string;
  /** SHA-256 of the explicit environment overlay; values are not stored. */
  readonly envSha256: string;
  /** Whether the parent environment is inherited. */
  readonly inheritEnv: boolean;
  /**
   * Present only when the host agent-session scrub is enabled: the requested extra names, sorted
   * and deduplicated (empty for `scrubEnv: true`). Host values and removed names are not stored.
   */
  readonly scrubEnv?: readonly string[];
  /**
   * Present only when host variables are passed by name: the names, sorted and deduplicated. Their
   * values are not stored, and `envSha256` does not cover them.
   */
  readonly passEnv?: readonly string[];
  /** SHA-256 of stdin; input is not stored. */
  readonly inputSha256: string;
  /** Exit-code branch contract. */
  readonly okExitCodes: readonly number[] | 'any';
  /** Whether stdout is parsed as JSON. */
  readonly structured: boolean;
}

/** Bounded failed-attempt diagnostics, separate from checkpointed output. */
export interface ExecDiagnostics {
  /** Observed exit code, if available. */
  readonly code: number | null;
  /** Observed signal, if available. */
  readonly signal: string | null;
  /**
   * Start of the captured stdout, at most 1024 characters, present only when `stdoutTail` misses
   * it. The two never overlap.
   */
  readonly stdoutHead?: string;
  /** Last 1024 characters of stdout, empty when `overflow: 'head'` kept only its start. */
  readonly stdoutTail: string;
  /**
   * How many bytes of stdout are missing between its head and its tail. Absent when the two hold
   * all of it.
   */
  readonly stdoutOmittedBytes?: number;
  /** Start of the captured stderr that `stderrTail` misses, like `stdoutHead`. */
  readonly stderrHead?: string;
  /** Last 1024 characters of stderr, empty when `overflow: 'head'` kept only its start. */
  readonly stderrTail: string;
  /** How many bytes of stderr are missing, like `stdoutOmittedBytes`. */
  readonly stderrOmittedBytes?: number;
  /** Whether output capture was incomplete. */
  readonly truncated: boolean;
  /** Process wall time, or zero when it was not measured. */
  readonly durationMs: number;
  /**
   * Whether the process started: false for a launch failure, true when it exited, was signalled,
   * timed out or printed too much, and absent when unknown.
   */
  readonly started?: boolean;
}
