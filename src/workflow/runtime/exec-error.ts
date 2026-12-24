import { brandError, isBranded } from './error-brand.js';
import type { ErrorKind, JsonValue } from './model.js';
import type { ExecDiagnostics, ExecResult } from './exec-model.js';

/** Characters of the end of each output stream that an `ExecError` and its recorded diagnostics keep. @internal */
export const EXEC_TAIL_LIMIT = 1024;

/** Most characters of the start of a stream kept beside its tail, when the tail misses it. @internal */
export const EXEC_HEAD_LIMIT = 1024;

/** The start of a stream that its tail does not reach, or undefined when the tail is all of it. */
function streamHead(text: string): string | undefined {
  const missed = text.length - EXEC_TAIL_LIMIT;
  return missed > 0 ? text.slice(0, Math.min(EXEC_HEAD_LIMIT, missed)) : undefined;
}

/**
 * Where `executeCommand` rejected a result the process runner returned: an exit outside
 * `okExitCodes` (or a signal), an accepted nonzero exit without JSON, or stdout that did not parse
 * after exit 0 or did not match the schema. The same result is rejected there again. @internal
 */
export type CommandFailureOrigin = 'command-exit' | 'command-no-json' | 'command-schema';

// Kept beside the error, not on it: ExecError is public, so a property or a constructor option
// would show in workflow code and let a custom ProcessRunner's own ExecError claim a rejection.
const commandFailures = new WeakMap<object, CommandFailureOrigin>();

/** Mark `error` as raised at `origin`, and return it to throw. @internal */
export function commandFailure(origin: CommandFailureOrigin, error: ExecError): ExecError {
  commandFailures.set(error, origin);
  return error;
}

/** Where `executeCommand` raised `error`, or undefined when it did not. @internal */
export function commandFailureOrigin(error: unknown): CommandFailureOrigin | undefined {
  return typeof error === 'object' && error !== null ? commandFailures.get(error) : undefined;
}

/**
 * Whether an error is a launch failure: the process never started. A process runner marks it with
 * `phase: 'spawn'`, as `NodeProcessRunner`'s own errors do; its message and errno code say nothing.
 * @internal
 */
export function isLaunchFailure(error: unknown): boolean {
  return error instanceof Error && 'phase' in error && error.phase === 'spawn';
}

/** What a command's failure says about whether its process started; undefined when nothing. @internal */
export function commandStarted(error: unknown): boolean | undefined {
  if (error instanceof ExecError) return error.diagnostics.started;
  return isLaunchFailure(error) ? false : undefined;
}

/** Structured command failure; runtime attempt history retains its bounded diagnostics. */
export class ExecError extends Error {
  static {
    brandError(this, 'ExecError');
  }

  /** Recognize an instance from any quiet-choir module instance, such as a CLI workflow's own import. */
  public static override [Symbol.hasInstance](value: unknown): value is ExecError {
    return isBranded(this, value);
  }

  /** Retry classification. */
  public readonly kind: ErrorKind;
  /** Available process exit/output diagnostics. */
  public readonly diagnostics: ExecDiagnostics;
  /**
   * `exec.json` only: the failed command's stdout parsed as JSON, when it was complete, at most
   * 16384 UTF-8 bytes and valid JSON whose numbers can be saved without loss. Not validated against
   * the success schema.
   */
  public readonly parsed?: JsonValue;

  /**
   * Bound the process result to its diagnostics. `options.started` sets
   * {@link ExecDiagnostics.started}: by default it is false when `options.cause` is a launch
   * failure (an error with `phase: 'spawn'`), true when there is a process result, and otherwise
   * left out. Null leaves it out in every case.
   */
  public constructor(
    message: string,
    kind: ErrorKind,
    result?: ExecResult,
    options?: ErrorOptions & {
      readonly parsed?: JsonValue | undefined;
      readonly started?: boolean | null | undefined;
    },
  ) {
    super(message, options);
    this.name = 'ExecError';
    this.kind = kind;
    if (options?.parsed !== undefined) this.parsed = options.parsed;
    // A launch failure can come with an empty process result, so its marker is read first.
    const started =
      options?.started !== undefined
        ? options.started
        : isLaunchFailure(options?.cause)
          ? false
          : result === undefined
            ? null
            : true;
    const stdoutHead = streamHead(result?.stdout ?? '');
    const stderrHead = streamHead(result?.stderr ?? '');
    this.diagnostics = {
      code: result?.code ?? null,
      signal: result?.signal ?? null,
      ...(stdoutHead === undefined ? {} : { stdoutHead }),
      stdoutTail: result?.stdout.slice(-EXEC_TAIL_LIMIT) ?? '',
      ...(stderrHead === undefined ? {} : { stderrHead }),
      stderrTail: result?.stderr.slice(-EXEC_TAIL_LIMIT) ?? '',
      truncated: result?.truncated ?? false,
      durationMs: result?.durationMs ?? 0,
      ...(started === null ? {} : { started }),
    };
  }
}

/**
 * The failure of a command's attempt that came from around the command: the runtime runs Git in its
 * worktree before and after it, and that Git fails with an `ExecError` too. The result has the same
 * message and kind, says whether the command itself `ran`, and has none of Git's process fields,
 * which would read as the command's; Git's error is its `cause`. Any other error is returned as it
 * is. @internal
 */
export function failureAroundCommand(error: unknown, ran: boolean): unknown {
  return error instanceof ExecError
    ? new ExecError(error.message, error.kind, undefined, { cause: error, started: ran })
    : error;
}
