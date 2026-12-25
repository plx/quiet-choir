/**
 * Pure rules for finishing an unfinished agent step with what its last session handed in, following
 * [ADR 0071](../../../docs/decisions/0071-answer-through-a-report-tool.md).
 *
 * A resume, `workflow inspect`, `check-resume` and the advice after a failure all ask here:
 *
 * - Only the step's last session counts, and only when its agent did not decline. A later attempt that
 *   started no session says nothing about it.
 * - An accepted report counts until it is used or spent. An attempt that fails after its report spends
 *   it, because its files could not be captured, say, or the agent had a tool refused that it must not
 *   need. A record or transcript that quiet-choir could not write does not.
 * - A refused report is offered to the current schema, which may have become less strict.
 * - With `onPermissionDenied: 'fail'`, a report counts only when the program had said that it refused
 *   no tool. An unknown number is not none.
 * - The report of a call in a checkout counts only while the checkout is as the session left it.
 * - The step must be defined as it was, apart from its schema.
 *
 * Whether the current schema accepts the value, and whether the checkout is still on disk, is for
 * the caller to find out. ESLint keeps this module free of runtime imports.
 */
import type { StepIdentity } from './identity.js';
import type { AttemptPolicy, JsonValue } from './model.js';
import type { AttemptRecord, RunRecord, StepRecord } from './record.js';
import type { WorktreeLedger } from './worktree-schema.js';

/** The last report of a step's last session. @internal */
export interface SavedReport {
  /** The attempt whose agent handed it in. */
  readonly attempt: AttemptRecord;
  /** The answer, as reported. */
  readonly value: JsonValue;
  /** Whether the schema of that session accepted it. */
  readonly accepted: boolean;
}

/** The last report of an unfinished step, or undefined when its last session left none. @internal */
export function savedReport(step: StepRecord): SavedReport | undefined {
  const attempt = step.attemptHistory?.findLast(({ endedBy }) => endedBy !== 'no-session');
  // Also a step that a completed run no longer reached: it is over.
  if (!attempt || ['completed', 'settled-failed', 'superseded'].includes(step.status))
    return undefined;
  return lastReport(attempt);
}

/** The last report of one session that can still count, or undefined. @internal */
export function lastReport(attempt: AttemptRecord): SavedReport | undefined {
  const { report } = attempt;
  if (!report || report.declined) return undefined;
  if (report.accepted) {
    const { value, spent } = report.accepted;
    return value === undefined || spent ? undefined : { attempt, value, accepted: true };
  }
  // The response of an attempt whose last report was refused is that report.
  if (report.rejected === 0 || attempt.responseTruncated || !attempt.response) return undefined;
  try {
    return { attempt, value: JSON.parse(attempt.response) as JsonValue, accepted: false };
  } catch {
    return undefined;
  }
}

/** The attempt whose checkout `attempt` was in: the first of the sessions that it goes on with. */
function preparedFor(history: readonly AttemptRecord[], attempt: AttemptRecord): number {
  const before = history.find((one) => one.attempt === attempt.continues?.attempt);
  return before && before.attempt < attempt.attempt
    ? preparedFor(history, before)
    : attempt.attempt;
}

/**
 * The checkout that `attempt` left, if nothing has prepared it for other work or removed it since. An
 * attempt that goes on with an earlier session is in that session's checkout. @internal
 */
export function keptCheckout(
  { steps, worktrees }: Pick<RunRecord, 'steps' | 'worktrees'>,
  stepId: string,
  attempt: AttemptRecord,
): WorktreeLedger['caches'][string] | undefined {
  const cache = Object.values(worktrees?.caches ?? {}).find(
    ({ path }) => path === attempt.worktree?.path,
  );
  return cache?.state === 'ready' &&
    cache.stepId === stepId &&
    cache.attempt === preparedFor(steps[stepId]?.attemptHistory ?? [], attempt) &&
    cache.preparing !== true
    ? cache
    : undefined;
}

/** Why nothing can go on in the checkout of an attempt. @internal */
export const lostCheckout = 'its checkout is gone or was used again';
/** The same, for a call that may only read. @internal */
export const changedReadCheckout = 'its read-only checkout was changed';

/** Why the record alone says that `report` cannot finish its step, or undefined. @internal */
export function reportObstacle(
  run: Pick<RunRecord, 'steps' | 'worktrees'>,
  stepId: string,
  { attempt }: SavedReport,
): string | undefined {
  // The identity has this component only for `fail`.
  if (
    run.steps[stepId]?.identity?.['onPermissionDenied'] !== undefined &&
    attempt.diagnostics?.['permissionDenials'] !== 0
  )
    return "onPermissionDenied is 'fail', and its program had not said that it refused no tool";
  return attempt.worktree && !keptCheckout(run, stepId, attempt) ? lostCheckout : undefined;
}

/** The identity that the step had when `attempt` ran, if the record still has it. @internal */
export function identityOf(step: StepRecord, attempt: AttemptRecord): StepIdentity | undefined {
  return [step, ...(step.redefinitions ?? [])].find(
    ({ fingerprint }) => fingerprint === attempt.fingerprint,
  )?.identity;
}

/**
 * Whether `attempt` ran under the definition that the step has now, apart from the schema: the same
 * identity components, requested model and effort. @internal
 */
export function sameButForSchema(
  step: StepRecord,
  attempt: AttemptRecord,
  now: Pick<AttemptPolicy, 'requestedModel' | 'effort'> & { readonly identity: StepIdentity },
): boolean {
  const ran = identityOf(step, attempt);
  return (
    ran !== undefined &&
    attempt.requestedModel === now.requestedModel &&
    attempt.effort === now.effort &&
    Object.keys({ ...ran, ...now.identity }).every(
      (key) => key === 'schema' || ran[key] === now.identity[key],
    )
  );
}

/** The attempt failed for good, so an accepted report of it cannot finish the step. @internal */
export function spendReport({ report }: AttemptRecord): void {
  if (report?.accepted) report.accepted.spent = true;
}

/**
 * Take up the attempt of a report again, to finish the step with it: what it recorded about its end
 * goes, and its times stay. It moves behind any later attempt, none of which started a session,
 * because the last attempt says how its step ended. Returns the warning that tells how the step was
 * finished. @internal
 */
export function takeUpReport(step: StepRecord, { attempt, value, accepted }: SavedReport): string {
  const { error, report } = attempt;
  const by = `attempt ${String(attempt.attempt)}`;
  const note = accepted
    ? `Finished with the report of ${by}, which was accepted before the run stopped. No new session was started.`
    : `Finished with the last report of ${by}, which its schema had refused and the current one accepts. No new session was started.${error === null ? '' : ` The attempt had ended with: ${error}`}`;
  attempt.status = 'running';
  attempt.error = null;
  attempt.errorStack = null;
  delete attempt.errorKind;
  delete attempt.failureOrigin;
  delete attempt.validationIssues;
  delete attempt.endedBy;
  attempt.report = {
    rejected: report?.rejected ?? 0,
    accepted: { at: report?.accepted?.at ?? new Date().toISOString(), value },
  };
  step.attemptHistory = [...(step.attemptHistory ?? []).filter((one) => one !== attempt), attempt];
  // It counts there again if its files cannot be captured.
  if (step.failedAttempts)
    step.failedAttempts = step.failedAttempts.filter((entry) => entry.attempt !== attempt.attempt);
  return note;
}

/** The report that may finish step `stepId` of `run`, as far as the record can tell. @internal */
export function usableReport(
  run: Pick<RunRecord, 'steps' | 'worktrees'>,
  stepId: string,
): SavedReport | undefined {
  const step = Object.hasOwn(run.steps, stepId) ? run.steps[stepId] : undefined;
  const report = step && savedReport(step);
  return report && reportObstacle(run, stepId, report) === undefined ? report : undefined;
}

/** An unfinished step whose last session left a report, for a reader of the record. @internal */
export interface SavedReportNotice {
  /** The step. */
  readonly stepId: string;
  /** Whether the report was accepted; a refused one counts only under another schema. */
  readonly accepted: boolean;
}

/** The unfinished steps of `run` that a resume may finish without a new session. @internal */
export function savedReports(run: Pick<RunRecord, 'steps' | 'worktrees'>): SavedReportNotice[] {
  return Object.keys(run.steps).flatMap((stepId) => {
    const report = usableReport(run, stepId);
    return report ? [{ stepId, accepted: report.accepted }] : [];
  });
}

/** What to add to the advice for one step whose last report was refused. @internal */
export const refusedReportAdvice =
  ' If only its schema changes and accepts the last report, the step finishes without a new session.';

/** Most step IDs that one sentence names. */
const named = 5;

/**
 * What a resume does with the saved reports, in one or two sentences that start with a space, or an
 * empty string. @internal
 */
export function describeSavedReports(reports: readonly SavedReportNotice[]): string {
  const list = (accepted: boolean): string | undefined => {
    const ids = reports.filter((report) => report.accepted === accepted).map((r) => r.stepId);
    if (!ids.length) return undefined;
    const more = ids.length - named;
    return `step${ids.length > 1 ? 's' : ''} ${ids.slice(0, named).join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`;
  };
  const accepted = list(true);
  const refused = list(false);
  return [
    ...(accepted === undefined
      ? []
      : [
          ` An accepted report is saved for ${accepted}: a resume finishes such a step with it, without a new session, unless its definition changed.`,
        ]),
    ...(refused === undefined
      ? []
      : [
          ` The last report of ${refused} was refused: if only the schema of such a step changes and accepts it, a resume with --accept-code-change finishes the step without a new session.`,
        ]),
  ].join('');
}
