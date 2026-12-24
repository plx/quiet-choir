import type { CapturedOutput, Command, ExecResult, ExecSummary } from './exec-model.js';
import { retainedBytes } from './exec-output.js';
import type { ErrorKind } from './model.js';

/** Most inner commands one parent attempt records; later ones are counted in `omitted`. @internal */
export const MAX_INNER_COMMANDS = 256;
/**
 * Most UTF-8 bytes of stdout plus stderr one parent attempt records across its inner commands.
 * @internal
 */
export const MAX_INNER_COMMAND_BYTES = 1_048_576;
/**
 * Most UTF-8 bytes of stdout plus stderr one run records across the inner commands of all its
 * steps, reused ones included. Sixteen parents can record their full share. @internal
 */
export const MAX_RUN_INNER_COMMAND_BYTES = 16 * 1_048_576;
/** Longest recorded message of an inner command that produced no result. @internal */
export const MAX_INNER_COMMAND_MESSAGE = 4096;

/** The raw process result an inner command got, before `okExitCodes` and schema checks. */
export interface InnerCommandResult {
  /** Exit code, or null when terminated by a signal. */
  readonly code: number | null;
  /** Termination signal, or null on ordinary exit. */
  readonly signal: string | null;
  /** Captured UTF-8 stdout, or its separate ends when it was longer than the cap. */
  readonly stdout: CapturedOutput;
  /** Captured UTF-8 stderr, like `stdout`. */
  readonly stderr: CapturedOutput;
  /** Whether output is missing, as {@link ExecResult.truncated} says. */
  readonly truncated: boolean;
}

/**
 * One command a step callback or poll observer ran through `context.exec`, in
 * {@link InnerCommands.commands}. Environment values and stdin are never stored, only the digests
 * that the command's identity and exec fixture rules use. Exactly one of `result` and `error` is
 * present.
 */
export interface InnerCommand {
  /** The argv list or `{ shell }` command, as prepared. */
  readonly command: Command;
  /** sha256 of the explicit environment edits, as in {@link ExecSummary.envSha256}. */
  readonly envSha256: string;
  /** sha256 of stdin, as in {@link ExecSummary.inputSha256}. */
  readonly inputSha256: string;
  /** Whether the command was an `exec.json` call. */
  readonly structured: boolean;
  /** Present and true for a poll observer's `live: true` command. */
  readonly live?: true;
  /** The raw process result, when the process runner returned one. */
  readonly result?: InnerCommandResult;
  /** Why the process runner returned no result: a spawn failure, timeout or cancellation. */
  readonly error?: InnerCommandError;
}

/** Why an inner command got no process result, in {@link InnerCommand.error}. */
export interface InnerCommandError {
  /** The failure's category, such as `process` for a spawn failure or `timeout`. */
  readonly kind: ErrorKind;
  /** The runner's error message, at most 4096 characters. */
  readonly message: string;
  /** Whether the process started; absent when the runner's error does not say. */
  readonly started?: boolean;
}

/**
 * The inner commands of a step's latest settled callback attempt, or of a wait's terminal poll
 * observation, in the step field `innerCommands`. Only `workflow fixtures` reads it, to export
 * exec rules; it is never an identity, replay or reuse input.
 */
export interface InnerCommands {
  /** The parent attempt that ran the commands (always 1 for a wait). */
  readonly attempt: number;
  /** A contiguous prefix of the commands, in the order they reached the process runner. */
  readonly commands: readonly InnerCommand[];
  /**
   * How many later commands were not recorded because the prefix reached 256 commands or 1 MiB of
   * stdout plus stderr, or the run reached 16 MiB of them over all its steps. Absent when every
   * command was recorded.
   */
  readonly omitted?: number;
}

interface Slot {
  readonly command: Omit<InnerCommand, 'result' | 'error'>;
  outcome?: Pick<InnerCommand, 'result' | 'error'>;
  bytes: number;
}

/**
 * Collects one parent attempt's inner commands within the bounds. A slot is reserved when a command
 * reaches the process runner, so the record keeps arrival order, which is the order exec fixture
 * rules count calls in. Recording stops at the first command that would pass a bound, so the kept
 * commands stay a contiguous prefix; content past the cut is dropped as soon as it is known.
 * @internal
 */
export class InnerCommandRecorder {
  readonly #slots: Slot[] = [];
  /** Commands reserved in all, including those past the cut. */
  #total = 0;
  /** Index of the first command not kept; only ever decreases. */
  #cut = MAX_INNER_COMMANDS;

  public constructor(private readonly attempt: number) {}

  /**
   * Reserve the next slot for a prepared command; call synchronously as the command reaches the
   * runner. Returns how to record its outcome.
   */
  public reserve(
    summary: Pick<ExecSummary, 'command' | 'envSha256' | 'inputSha256' | 'structured'>,
    live: boolean,
  ): {
    readonly resolved: (result: ExecResult) => void;
    readonly rejected: (kind: ErrorKind, message: string, started?: boolean) => void;
  } {
    const index = this.#total++;
    if (index >= this.#cut) return { resolved: () => undefined, rejected: () => undefined };
    const slot: Slot = {
      command: {
        command: structuredClone(summary.command),
        envSha256: summary.envSha256,
        inputSha256: summary.inputSha256,
        structured: summary.structured,
        ...(live ? { live: true as const } : {}),
      },
      bytes: 0,
    };
    this.#slots.push(slot);
    return {
      resolved: (result) => {
        if (index >= this.#cut) return;
        slot.outcome = {
          result: {
            code: result.code,
            signal: result.signal,
            stdout: result.stdout,
            stderr: result.stderr,
            truncated: result.truncated,
          },
        };
        slot.bytes = retainedBytes(result.stdout) + retainedBytes(result.stderr);
        this.#trim();
      },
      rejected: (kind, message, started) => {
        if (index >= this.#cut) return;
        slot.outcome = {
          error: {
            kind,
            message: message.slice(0, MAX_INNER_COMMAND_MESSAGE),
            ...(started === undefined ? {} : { started }),
          },
        };
      },
    };
  }

  /** Move the cut to the first command whose output passes the byte bound, counting known output. */
  #trim(): void {
    let bytes = 0;
    for (let index = 0; index < this.#slots.length; index++) {
      bytes += this.#slots[index]?.bytes ?? 0;
      if (bytes > MAX_INNER_COMMAND_BYTES) {
        this.#cut = index;
        this.#slots.length = index;
        return;
      }
    }
  }

  /**
   * The recorded commands, or undefined when the attempt issued none. A slot still unsettled (its
   * runner never answered) ends the prefix like a bound.
   */
  public records(): InnerCommands | undefined {
    if (this.#total === 0) return undefined;
    const commands: InnerCommand[] = [];
    for (const slot of this.#slots) {
      if (!slot.outcome) break;
      commands.push({ ...slot.command, ...slot.outcome });
    }
    const omitted = this.#total - commands.length;
    return { attempt: this.attempt, commands, ...(omitted > 0 ? { omitted } : {}) };
  }
}

/** Output bytes by record, which never changes once it is on a step; summed again at each save. */
const recordedBytes = new WeakMap<InnerCommands, number>();

function outputBytes({ result }: InnerCommand): number {
  return result === undefined ? 0 : retainedBytes(result.stdout) + retainedBytes(result.stderr);
}

function innerCommandBytes(inner: InnerCommands): number {
  let bytes = recordedBytes.get(inner);
  if (bytes === undefined) {
    bytes = inner.commands.reduce((sum, entry) => sum + outputBytes(entry), 0);
    recordedBytes.set(inner, bytes);
  }
  return bytes;
}

/**
 * Put what a parent's commands did on its step, or remove the field when it ran none. The step gets
 * the longest prefix that fits in what the other steps leave of the run's bound, and the rest count
 * as omitted. The bound is summed from the steps, so it also holds after a resume, for a retry that
 * replaces its record and for a step a fork copied. A record from an older build can already be past
 * it: nothing more is then kept. @internal
 */
export function recordInnerCommands(
  steps: Readonly<Record<string, { readonly innerCommands?: InnerCommands }>>,
  step: { innerCommands?: InnerCommands },
  inner: InnerCommands | undefined,
): void {
  if (inner === undefined) {
    delete step.innerCommands;
    return;
  }
  let left = MAX_RUN_INNER_COMMAND_BYTES;
  for (const other of Object.values(steps))
    if (other !== step && other.innerCommands) left -= innerCommandBytes(other.innerCommands);
  if (innerCommandBytes(inner) <= left) {
    step.innerCommands = inner;
    return;
  }
  let kept = 0;
  for (const entry of inner.commands) {
    left -= outputBytes(entry);
    if (left < 0) break;
    kept++;
  }
  step.innerCommands = {
    ...inner,
    commands: inner.commands.slice(0, kept),
    omitted: (inner.omitted ?? 0) + inner.commands.length - kept,
  };
}
