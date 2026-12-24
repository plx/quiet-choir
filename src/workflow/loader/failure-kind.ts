import type { ErrorKind } from '../runtime/model.js';
import type { AttemptRecord, FailureOrigin } from '../runtime/record.js';
import type { RunRecord, StepRecord } from '../runtime/store.js';
import { isTransientErrorKind } from '../runtime/step-error.js';

/** A run's root cause with its error kind always present. @internal */
export interface RootCauseSummary {
  readonly stepId: string | null;
  readonly error: string;
  readonly errorKind: ErrorKind | null;
}

/** One attempt's recorded error kind, or null for a missing attempt or a missing kind. @internal */
export function attemptErrorKind(
  attempt: Pick<AttemptRecord, 'errorKind'> | undefined,
): ErrorKind | null {
  return attempt?.errorKind ?? null;
}

/** A step's error kind: the kind of its last recorded attempt, or null without one. @internal */
export function stepErrorKind(step: Pick<StepRecord, 'attemptHistory'>): ErrorKind | null {
  return attemptErrorKind(step.attemptHistory?.at(-1));
}

/**
 * The recorded origin of a failed step's latest failure, which its last attempt holds, or undefined
 * when that attempt predates schema revision 22 or is missing. Earlier attempts never answer for
 * it: a step resumed from an older record can mix both. @internal
 */
export function stepFailureOrigin(
  step: Pick<StepRecord, 'attemptHistory'>,
): FailureOrigin | undefined {
  return step.attemptHistory?.at(-1)?.failureOrigin;
}

/**
 * The root cause's error kind. Records written since the kind was stored return it directly. An
 * older record falls back to the root step's last attempt, which is null when the step is missing
 * or has no attempt, and for a body failure. Nothing is rewritten. @internal
 */
export function rootCauseErrorKind(run: Pick<RunRecord, 'rootCause' | 'steps'>): ErrorKind | null {
  const cause = run.rootCause;
  if (!cause) return null;
  if (cause.errorKind !== undefined) return cause.errorKind;
  if (cause.stepId === null) return null;
  const step = run.steps[cause.stepId];
  return step ? stepErrorKind(step) : null;
}

/** The run's root cause with `errorKind` normalized through {@link rootCauseErrorKind}. @internal */
export function rootCauseSummary(
  run: Pick<RunRecord, 'rootCause' | 'steps'>,
): RootCauseSummary | null {
  const cause = run.rootCause;
  if (!cause) return null;
  return { stepId: cause.stepId, error: cause.error, errorKind: rootCauseErrorKind(run) };
}

/**
 * What a failure document says about the run cap that refused an agent step: the cap, the step, what
 * was compared and the limit. Empty when no cap ended the run. @internal
 */
export function budgetStopDetails(run: Pick<RunRecord, 'budgetStop' | 'recoveryCause'>): {
  readonly metric?: string;
  readonly stepId?: string;
  readonly observed?: number;
  readonly limit?: number;
} {
  if (run.recoveryCause?.kind !== 'budget' || !run.budgetStop) return {};
  const { metric, stepId, observed, limit } = run.budgetStop;
  return { metric, stepId, observed, limit };
}

/** The failure-document pair for a kind: `retryable` means membership in the transient set. @internal */
export function failureKind(kind: ErrorKind | null): {
  readonly errorKind: ErrorKind | null;
  readonly retryable: boolean;
} {
  return { errorKind: kind, retryable: isTransientErrorKind(kind) };
}
