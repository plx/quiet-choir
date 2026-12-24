/**
 * Pure classification of one failed effect attempt, following
 * [ADR 0007](../../../docs/decisions/0007-durable-failure-outcomes.md).
 *
 * The function is pure: no I/O, no clock, no store. The runner gathers the facts, calls it once
 * per failed attempt, and performs every side effect (saves, events, cancellation errors,
 * backoff) from the result. ESLint keeps this module free of runtime imports.
 */
import type { ErrorKind, ErrorKindFilter, ErrorMode } from './model.js';
import { PromptError } from '../prompts/error.js';
import { ConfigurationError } from './configuration-error.js';
import { errorKind, failureOrigin, namesErrorKind, type FailureOrigin } from './step-error.js';

/** Facts about one failed attempt, all gathered by the runner before classification. @internal */
export interface AttemptFailureInput {
  /** The error the attempt threw, after any transcript-close storage failure replaced it. */
  readonly cause: unknown;
  /** Whether the effect's scope signal is aborted. */
  readonly aborted: boolean;
  /** Whether `cause` is one of this run's own recorded checkpoint failures. */
  readonly checkpointProblem: boolean;
  /**
   * The retry filter: `undefined` retries every kind except `invalid-request`, `[]` retries none,
   * and `'transient'` stands for `rate-limit`, `overloaded`, `timeout` and `idle-timeout`.
   */
  readonly retryOn: readonly ErrorKindFilter[] | undefined;
  /** The one-based number of the attempt that just failed. */
  readonly attempt: number;
  /** The most attempts the effect may make. */
  readonly maxAttempts: number;
  /** The effect's failure mode; `undefined` behaves as `'throw'`. */
  readonly onError: ErrorMode | undefined;
  /** The kinds that `onError: 'return'` throws instead of settling; `undefined` names none. */
  readonly throwOn: readonly ErrorKindFilter[] | undefined;
}

/** What the runner should do about a failed attempt. @internal */
export interface AttemptFailure {
  /** The failure is a scope cancellation: the signal aborted for a reason other than this run's storage. */
  readonly scoped: boolean;
  /** The status recorded on the step and the attempt. */
  readonly status: 'cancelled' | 'failed';
  /** The failure kind used for retry filtering: `'cancelled'` for a scope cancellation. */
  readonly errorKind: ErrorKind;
  /**
   * The origin recorded on the attempt for fixture export: `'other'` for a scope cancellation,
   * whose recorded error is the cancellation. It decides nothing here.
   */
  readonly origin: FailureOrigin;
  /** The failure is this run's own storage failure or a configuration failure. */
  readonly infrastructure: boolean;
  /**
   * The error must never become settled map data: a configuration failure or a prompt authoring
   * error (ADR 0064).
   */
  readonly markFatal: boolean;
  /** The failure is never retried and never settled. */
  readonly fatal: boolean;
  /** Another attempt follows after backoff. */
  readonly retry: boolean;
  /** The failure becomes a settled `onError: 'return'` result. */
  readonly settle: boolean;
}

/**
 * Classify a failed attempt.
 *
 * - Only an aborted signal that is not this run's own checkpoint failure is a scope cancellation.
 * - A callback's own `AbortError` fails the step with its message (`failed`, kind `cancelled`) but
 *   is still fatal: never retried or settled.
 * - Cancellation, this run's checkpoint failures and `ConfigurationError` are fatal. A domain
 *   error that merely reuses `CheckpointError` is not infrastructure.
 * - A `PromptError` (ADR 0064) is a fatal authoring error, marked like a configuration failure
 *   but not infrastructure: a step callback that renders a bad prompt is never retried or settled.
 * - `retry.on` omitted retries every kind except `invalid-request`, and `[]` retries none, bounded
 *   by `maxAttempts`. The `'transient'` filter expands to `rate-limit`, `overloaded`, `timeout`
 *   and `idle-timeout`; an explicit `invalid-request` entry still retries that kind. `declined` is
 *   never retried, whatever `retry.on` says.
 * - Settling happens only for a failure that is not fatal, not retried, has `onError: 'return'` and
 *   is of no kind in `throwOn`. One that `throwOn` names is an ordinary failed step, which a resume
 *   runs again.
 *
 * @internal
 */
export function classifyAttemptFailure(input: AttemptFailureInput): AttemptFailure {
  const { cause, aborted, checkpointProblem, retryOn, attempt, maxAttempts, onError, throwOn } =
    input;
  const scoped = aborted && !checkpointProblem;
  const kind = scoped ? 'cancelled' : errorKind(cause);
  const configuration = cause instanceof ConfigurationError;
  const authoring = cause instanceof PromptError;
  const markFatal = configuration || authoring;
  const infrastructure = checkpointProblem || configuration;
  // fatal deliberately reads errorKind(cause), not the scope-adjusted kind.
  const fatal = scoped || errorKind(cause) === 'cancelled' || infrastructure || authoring;
  const retry = !fatal && attempt < maxAttempts && retries(retryOn, kind);
  const settle = !fatal && !retry && onError === 'return' && !namesErrorKind(throwOn, kind);
  return {
    scoped,
    status: scoped ? 'cancelled' : 'failed',
    errorKind: kind,
    origin: scoped ? 'other' : failureOrigin(cause),
    infrastructure,
    markFatal,
    fatal,
    retry,
    settle,
  };
}

function retries(retryOn: AttemptFailureInput['retryOn'], kind: ErrorKind): boolean {
  // The agent said that it cannot do the task; the same request would only get the same answer.
  if (kind === 'declined') return false;
  return retryOn === undefined ? kind !== 'invalid-request' : namesErrorKind(retryOn, kind);
}
