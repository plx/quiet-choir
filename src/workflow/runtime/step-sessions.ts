/**
 * Pure rules for how many sessions one agent step may start, following
 * [ADR 0025](../../../docs/decisions/0025-attempt-usage-and-run-budgets.md).
 *
 * A session is one attempt in which an agent ran. The rules read only the step's saved attempts and
 * the code changes that the run accepted, so a retry, a resume, `workflow tick` and the advice after a
 * failure all count alike:
 *
 * - Only attempts with the same definition count: the same fingerprint, requested model and effort.
 * - Raising the limit that ended the last session starts a new count.
 * - An attempt counts unless no agent ran, the run was cancelled or another failure stopped it, or
 *   the provider refused it, for load or for its login, or could not be reached, before the agent
 *   did any work.
 * - A step stops at the limit, or at its call's `retry.maxAttempts` when that is higher.
 * - It also stops after two equal failures in a row, unless the limit was raised above the default.
 *   A session from before the last accepted code change does not count here, because the rule that it
 *   broke may have changed without changing the definition, as a refinement does. It does count toward
 *   the limit, which still ends a loop of edits and resumes. A time or turn limit in a session that
 *   went on with another is no such failure either: it may have made progress.
 *
 * ESLint keeps this module free of runtime imports other than the transient kinds and the rules for
 * saved reports.
 */
import { usableReport } from './saved-report.js';
import { isTransientErrorKind } from './step-error.js';
import type { ErrorKind } from './model.js';
import type { AttemptRecord, RunRecord } from './record.js';
import type { RootCause } from './fan-out.js';
import type { RecoveryCause } from './recovery-hint.js';
import type { RunBudgetPolicy, RunBudgetStop } from './run-budget.js';

/** Sessions one agent step may start with an unchanged definition, unless the run says otherwise. @internal */
export const DEFAULT_STEP_AGENT_ATTEMPTS = 3;

/** The limit in force for a run: null means off, and an older record without one has the default. @internal */
export function stepAgentAttemptLimit(
  policy: { readonly maxStepAgentAttempts?: number | null | undefined } | undefined,
): number | null {
  const limit = policy?.maxStepAgentAttempts;
  return limit === undefined ? DEFAULT_STEP_AGENT_ATTEMPTS : limit;
}

/** What identifies the sessions of one definition, and the limits the next one would get. @internal */
export type SessionDefinition = Pick<
  AttemptRecord,
  'fingerprint' | 'requestedModel' | 'effort' | 'policy'
>;

/** The sessions a step has already had with one definition. @internal */
export interface StepSessions {
  /** How many sessions count. */
  readonly count: number;
  /** How each one ended, oldest first: a failure kind, or `interrupted`. */
  readonly ends: readonly (ErrorKind | 'interrupted')[];
  /** Their reported cost, or null when none reported one. */
  readonly costUsd: number | null;
  /** How many reported no cost. */
  readonly unknownCosts: number;
  /**
   * The last failure in a few words when the two latest failures since the last accepted code change
   * are equal, else null.
   */
  readonly repeated: string | null;
}

/** Why a step may not start another session. @internal */
export interface StepSessionRefusal {
  /** `limit`: the step has had as many as it may. `repeated`: the last two failed in the same way. */
  readonly reason: 'limit' | 'repeated';
  /** The number of sessions the step could have had. */
  readonly limit: number;
  /** The smallest `--max-step-agent-attempts` value that admits another session. */
  readonly nextLimit: number;
  /** The sessions counted. */
  readonly sessions: StepSessions;
}

/** Failures that say "not now" about the provider, the network or the login, and nothing about the step. */
const notNowKinds: readonly (ErrorKind | undefined)[] = [
  'rate-limit',
  'overloaded',
  'network',
  'authentication',
];

/** The policy fields whose limit ended a session of each kind. */
const limitFields: Readonly<Partial<Record<ErrorKind, readonly string[]>>> = {
  timeout: ['timeoutMs'],
  'idle-timeout': ['idleTimeoutMs'],
  'turn-limit': ['maxTurns'],
  'budget-limit': ['maxBudgetUsd'],
  'output-limit': ['maxRetainedBytes', 'maxStreamBytes'],
};

/** Whether `policy` allows more of what ended `ended` than its own policy did. */
function raisedLimit(ended: AttemptRecord, policy: SessionDefinition['policy']): boolean {
  const fields = ended.errorKind === undefined ? undefined : limitFields[ended.errorKind];
  return (fields ?? []).some((field) => {
    const before: unknown = Reflect.get(ended.policy, field);
    const after: unknown = Reflect.get(policy, field);
    return typeof before === 'number' && (typeof after !== 'number' || after > before);
  });
}

function positive(value: unknown): boolean {
  return typeof value === 'number' && value > 0;
}

/** Whether the agent did any work that its harness reported: cost, output, a tool call or an item. */
function worked(attempt: AttemptRecord): boolean {
  const { usage, diagnostics } = attempt;
  return [
    usage?.costUsd,
    usage?.outputTokens,
    diagnostics?.['toolUses'],
    diagnostics?.['finishedItems'],
  ].some(positive);
}

/** Whether an attempt is a session that counts against its step. */
function counts(attempt: AttemptRecord): boolean {
  if (attempt.endedBy !== undefined) return attempt.endedBy === 'interruption';
  // Saved before the reason was: a cancelled session may be another step's fault, so it is free.
  if (attempt.status === 'cancelled' || attempt.errorKind === 'configuration') return false;
  return (
    !(attempt.status === 'failed' && notNowKinds.includes(attempt.errorKind)) || worked(attempt)
  );
}

/** Whether a word has a digit, then a letter, then a digit, as UUIDs and hashes have. */
function looksLikeId(word: string): boolean {
  const first = word.search(/\d/u);
  const letter = first < 0 ? -1 : word.slice(first).search(/[a-z]/iu);
  return letter >= 0 && /\d/u.test(word.slice(first + letter));
}

/** A failure message without what differs between two sessions: IDs, paths and numbers. */
function plain(text: string): string {
  // One pass per pattern, with the test inside the callback: a pattern that looks ahead for a digit,
  // a letter and a digit takes cubic time on text such as `1-1-1-…`.
  return text
    .slice(0, 4096)
    .replace(/[^\s'"`()<>,;]+/gu, (part) => (/[\\/]/u.test(part) ? '<path>' : part))
    .replace(/[\w-]{8,}/gu, (part) => (looksLikeId(part) ? '<id>' : part))
    .replace(/\d+(?:[.,]\d+)*/gu, '#')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** One broken schema rule as `path: message`, with `*` for a list position. */
function brokenRule(issue: unknown): string {
  const { path, message } = (issue ?? {}) as { path?: unknown; message?: unknown };
  const at = Array.isArray(path)
    ? path.map((part) => (typeof part === 'number' ? '*' : String(part))).join('.')
    : '';
  return `${at || 'the answer'}: ${plain(typeof message === 'string' ? message : '')}`;
}

/**
 * What a failed session has in common with another that failed in the same way, or null when it
 * cannot repeat: the provider refused it or was out of reach, the attempt was cancelled, it met a
 * limit in a continued session, or it has no recorded failure.
 */
function failureFingerprint(attempt: AttemptRecord): string | null {
  const { errorKind: kind, validationIssues: issues } = attempt;
  if (attempt.status !== 'failed' || kind === undefined || kind === 'cancelled') return null;
  if (notNowKinds.includes(kind)) return null;
  // The session went further than the one before it, even if it met the same limit.
  if (attempt.continues && (kind === 'timeout' || kind === 'turn-limit')) return null;
  // An agent words its reason or its last message differently each time.
  if (kind === 'declined' || kind === 'no-report') return kind;
  return kind === 'schema' && issues?.length
    ? `${kind}\n${[...new Set(issues.map(brokenRule))].sort().join('\n')}`
    : `${kind}\n${plain(attempt.error ?? '')}`;
}

/** The first line of a fingerprint's detail, short enough for a message. */
function shown(fingerprint: string): string {
  const [kind = '', first = '', ...rest] = fingerprint.split('\n');
  const text = first.length > 160 ? `${first.slice(0, 159)}…` : first;
  const more = rest.length ? ` and ${String(rest.length)} more` : '';
  return kind === 'schema' && text ? `${text}${more}` : `${kind}${text ? `: ${text}` : ''}`;
}

/** The accepted code changes of a run, oldest first. */
type CodeChanges = RunRecord['codeChanges'];

/**
 * Whether `attempt` started after the last code change that a resume accepted. An entry for a map
 * says only that this map took up its new mapper, in the middle of an execution.
 */
function sinceCodeChange(attempt: AttemptRecord, changes: CodeChanges): boolean {
  const last = changes?.findLast(({ map }) => map === undefined);
  return last === undefined || attempt.startedAt >= last.at;
}

/** Count the sessions that `history` holds for the definition `next` would run. @internal */
export function stepSessions(
  history: readonly AttemptRecord[],
  next: SessionDefinition,
  codeChanges: CodeChanges,
): StepSessions {
  let sessions: AttemptRecord[] = [];
  const same = history.filter(
    (attempt) =>
      attempt.fingerprint === next.fingerprint &&
      attempt.requestedModel === next.requestedModel &&
      attempt.effort === next.effort,
  );
  for (const attempt of same) {
    const last = sessions.at(-1);
    if (last && raisedLimit(last, attempt.policy)) sessions = [];
    if (counts(attempt)) sessions.push(attempt);
  }
  const last = sessions.at(-1);
  if (last && raisedLimit(last, next.policy)) sessions = [];
  const costs = sessions.flatMap(({ usage }) => (usage?.costUsd == null ? [] : [usage.costUsd]));
  const failures = sessions
    .filter((attempt) => sinceCodeChange(attempt, codeChanges))
    .map(failureFingerprint)
    .filter((value) => value !== null);
  const latest = failures.at(-1);
  return {
    count: sessions.length,
    ends: sessions.map(({ endedBy, errorKind }) =>
      endedBy === undefined ? (errorKind ?? 'interrupted') : 'interrupted',
    ),
    costUsd: costs.length ? costs.reduce((total, cost) => total + cost, 0) : null,
    unknownCosts: sessions.length - costs.length,
    repeated: latest !== undefined && latest === failures.at(-2) ? shown(latest) : null,
  };
}

/**
 * Decide whether a step may start another session, from its saved attempts, the definition and policy
 * the session would run with, and the code changes accepted so far. Undefined admits it. `limit` null
 * switches both rules off, and a limit above the default switches off the rule about equal failures,
 * because it asks for more sessions than a step normally gets. @internal
 */
export function stepSessionRefusal(
  history: readonly AttemptRecord[] | undefined,
  next: SessionDefinition,
  limit: number | null,
  codeChanges: CodeChanges,
): StepSessionRefusal | undefined {
  if (limit === null || !history?.length) return undefined;
  const sessions = stepSessions(history, next, codeChanges);
  const { count, repeated } = sessions;
  const allowed = Math.max(limit, next.policy.retry.maxAttempts);
  const reason =
    count >= allowed
      ? 'limit'
      : repeated !== null && limit <= DEFAULT_STEP_AGENT_ATTEMPTS
        ? 'repeated'
        : undefined;
  if (reason === undefined) return undefined;
  // After two equal failures only a limit above the default admits another session.
  const nextLimit = Math.max(count, repeated === null ? 0 : DEFAULT_STEP_AGENT_ATTEMPTS) + 1;
  return { reason, limit: allowed, nextLimit, sessions };
}

/** `$22.50`, `cost unknown`, or `$7.50 and 2 of unknown cost`. */
function cost({ costUsd, unknownCosts }: StepSessions): string {
  if (costUsd === null) return 'cost unknown';
  return `$${costUsd.toFixed(2)}${unknownCosts ? ` and ${String(unknownCosts)} of unknown cost` : ''}`;
}

/** Say why a step gets no further session, and what it cost so far. @internal */
export function describeStepSessions(stepId: string, refusal: StepSessionRefusal): string {
  const { sessions, reason } = refusal;
  const total = `${String(sessions.count)} session${sessions.count === 1 ? '' : 's'}`;
  return reason === 'repeated'
    ? `Step ${stepId} failed twice in the same way (${String(sessions.repeated)}). ${total}, ${cost(sessions)}.`
    : `Step ${stepId} has had ${total} (${cost(sessions)}): ${sessions.ends.join(', ')}. Not starting another.`;
}

/**
 * Failures whose cause lies in the step's definition or limits, so that fixing them starts a new
 * count. Any other cause lies outside: the runtime cannot see it fixed, so the limit has to rise.
 */
const ownCauses: readonly (ErrorKind | null)[] = [
  'schema',
  'no-report',
  'declined',
  'invalid-request',
  'permission',
  'turn-limit',
  'budget-limit',
  'output-limit',
  'timeout',
  'idle-timeout',
];

/**
 * What a person has to do about each kind of failure before the same session can do better. After a
 * refusal it is also what admits that session without a higher limit: `anything` when every accepted
 * code change does, and `definition` when only a change of the step's own definition or limits does.
 */
function remedy(
  kind: ErrorKind | null,
  stepId: string,
  admits?: 'anything' | 'definition',
): string {
  switch (kind) {
    case 'schema':
      return `Change the prompt or schema of ${stepId}${
        // A refinement is in no JSON Schema, so the definition stays the same without it.
        admits === 'definition' ? ' (a changed refinement alone starts no new count)' : ''
      }`;
    case 'no-report':
      return `Change the prompt of ${stepId}, so that its agent hands in an answer`;
    case 'declined':
      return admits === undefined
        ? `Give ${stepId} what its agent said it was missing, or change its prompt`
        : `Change the prompt or tools of ${stepId}, so that its agent has what it said it was missing`;
    case 'invalid-request':
      return `Change the model or options of ${stepId}`;
    case 'authentication':
      return `Sign in to the harness that ${stepId} uses`;
    case 'permission':
      return `Change the tools or permissions of ${stepId}`;
    case 'turn-limit':
      return `Raise maxTurns or change the prompt of ${stepId}`;
    case 'budget-limit':
      return `Raise maxBudgetUsd or change the prompt of ${stepId}`;
    case 'output-limit':
      return `Raise maxRetainedBytes or change the prompt of ${stepId}`;
    case 'timeout':
      // A program has time limits of its own too, and its message says so. They are variables of its
      // environment, and the run sees a change there only in the call.
      return admits === undefined
        ? `Raise timeoutMs, or the limit that the error names, or change the prompt of ${stepId}`
        : `Raise timeoutMs, set the limit that the error names in env.set of ${stepId}, or change its prompt`;
    case 'idle-timeout':
      return `Raise idleTimeoutMs or change the prompt of ${stepId}`;
    case 'rate-limit':
    case 'overloaded':
      return `Wait until the provider of ${stepId} accepts work again`;
    case 'network':
      return `Check the network connection to the provider of ${stepId}`;
    default:
      return `Find and fix what stopped ${stepId}`;
  }
}

/** What {@link failedStepAdvice} and {@link resumeAdvice} read of a run. */
interface AdvisedRun extends Pick<RunRecord, 'workflow' | 'steps' | 'worktrees' | 'codeChanges'> {
  readonly runBudget?: RunBudgetPolicy;
  readonly rootCause?: RootCause | null;
  readonly budgetStop?: RunBudgetStop;
}

/** Advice for an agent step that a plain resume does not help. @internal */
export interface StepAdvice {
  /** The step. */
  readonly stepId: string;
  /** How its last session failed, or null when it was interrupted or recorded no kind. */
  readonly errorKind: ErrorKind | null;
  /** What to do before the next session, such as `Change the prompt or schema of plan`. */
  readonly change: string;
  /**
   * Whether the cause lies in the step's definition or limits, so that the change admits a session,
   * and a session without it would probably fail in the same way.
   */
  readonly newCount: boolean;
  /** Set when a resume without a change is refused: the flag value that admits one. */
  readonly nextLimit?: number;
  /** Set with `nextLimit` when every accepted code change admits a session, not only `change`. */
  readonly anyCodeChange?: true;
  /**
   * Set when the last session's last report was refused and is saved: if only the schema changes and
   * accepts it, a resume finishes the step without a session (`saved-report.ts`).
   */
  readonly refusedReport?: true;
}

function adviceFor(
  { workflow }: Pick<AdvisedRun, 'workflow'>,
  stepId: string,
  errorKind: ErrorKind | null,
  refusal?: Pick<StepSessionRefusal, 'reason' | 'nextLimit'>,
): StepAdvice {
  // An embedding application that passes neither `source` nor `fingerprint` has no edit to accept.
  const anything = refusal?.reason === 'repeated' && workflow.identity?.code != null;
  return {
    stepId,
    errorKind,
    change: remedy(errorKind, stepId, refusal && (anything ? 'anything' : 'definition')),
    newCount: ownCauses.includes(errorKind),
    ...(refusal === undefined ? {} : { nextLimit: refusal.nextLimit }),
    ...(anything ? { anyCodeChange: true } : {}),
  };
}

/** Advice for a step that may start no further session, from the sessions that count. @internal */
export function refusalAdvice(
  run: Pick<AdvisedRun, 'workflow'>,
  stepId: string,
  refusal: StepSessionRefusal,
): StepAdvice {
  const end = refusal.sessions.ends.at(-1) ?? 'interrupted';
  return adviceFor(run, stepId, end === 'interrupted' ? null : end, refusal);
}

/**
 * Advice for a failed run, or undefined when its cause and step need none of their own. After a
 * refusal it follows the saved stop: the refused definition need not be that of the last attempt.
 * @internal
 */
export function failedStepAdvice(
  run: AdvisedRun,
  cause: RecoveryCause | undefined,
): StepAdvice | undefined {
  const { budgetStop: stop, rootCause } = run;
  if (cause?.kind === 'budget')
    return stop?.metric === 'maxStepAgentAttempts'
      ? {
          ...adviceFor(run, stop.stepId, stop.errorKind ?? null, {
            reason: stop.observed < stop.limit ? 'repeated' : 'limit',
            nextLimit: stop.nextLimit ?? stop.observed + 1,
          }),
          ...refusedReport(run, stop.stepId),
        }
      : undefined;
  return cause?.kind === 'effect' && rootCause?.stepId != null
    ? stepAdvice(run, rootCause.stepId)
    : undefined;
}

/**
 * Advice for a suspended or stale run in which an unfinished agent step has no session left, so that
 * a plain resume is refused once it reaches that step. Of several such steps it is about the one
 * that needs the highest limit. @internal
 */
export function resumeAdvice(run: AdvisedRun): StepAdvice | undefined {
  let highest: StepAdvice | undefined;
  for (const [stepId, { status }] of Object.entries(run.steps)) {
    if (status !== 'running' && status !== 'failed' && status !== 'cancelled') continue;
    const advice = stepAdvice(run, stepId);
    if ((advice?.nextLimit ?? 0) > (highest?.nextLimit ?? 0)) highest = advice;
  }
  return highest;
}

/** The mark of an advice whose step has a refused report. */
function refusedReport(run: AdvisedRun, stepId: string): Pick<StepAdvice, 'refusedReport'> {
  return usableReport(run, stepId)?.accepted === false ? { refusedReport: true } : {};
}

/**
 * What to do about an unfinished agent step, from its saved attempts and the definition of the last
 * one. Undefined for any other step, and while a plain resume is good advice: a saved report finishes
 * the step, or it has sessions left and the failure can pass or the session goes on with a new limit.
 */
function stepAdvice(run: AdvisedRun, stepId: string): StepAdvice | undefined {
  const step = Object.hasOwn(run.steps, stepId) ? run.steps[stepId] : undefined;
  const last = step?.attemptHistory?.at(-1);
  if (step === undefined || !last?.request) return undefined;
  if (usableReport(run, stepId)?.accepted) return undefined;
  const limit = stepAgentAttemptLimit(run.runBudget);
  const refusal = stepSessionRefusal(step.attemptHistory, last, limit, run.codeChanges);
  if (refusal !== undefined)
    return { ...refusalAdvice(run, stepId, refusal), ...refusedReport(run, stepId) };
  const errorKind = last.endedBy === undefined ? (last.errorKind ?? null) : null;
  const goesOn =
    last.conversation !== undefined && (errorKind === 'turn-limit' || errorKind === 'budget-limit');
  return step.status !== 'failed' || goesOn || isTransientErrorKind(errorKind)
    ? undefined
    : { ...adviceFor(run, stepId, errorKind), ...refusedReport(run, stepId) };
}
