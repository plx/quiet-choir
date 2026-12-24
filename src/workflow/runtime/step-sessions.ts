/**
 * Pure rules for how many sessions one agent step may start, following
 * [ADR 0025](../../../docs/decisions/0025-attempt-usage-and-run-budgets.md).
 *
 * A session is one attempt in which an agent ran. The rules read only the step's saved attempts, so
 * a retry, a resume, `workflow tick` and the advice after a failure all count alike:
 *
 * - Only attempts with the same definition count: the same fingerprint, requested model and effort.
 * - Raising the limit that ended the last session starts a new count.
 * - An attempt counts unless no agent ran, the run was cancelled or another failure stopped it, or
 *   the provider refused it for load before the agent did any work.
 * - A step stops at the limit, or at its call's `retry.maxAttempts` when that is higher.
 * - It also stops after two equal failures in a row, unless the limit was raised above the default.
 *
 * ESLint keeps this module free of runtime imports other than the transient kinds.
 */
import { isTransientErrorKind } from './step-error.js';
import type { ErrorKind } from './model.js';
import type { AttemptRecord, StepRecord } from './record.js';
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
  readonly ends: readonly string[];
  /** Their reported cost, or null when none reported one. */
  readonly costUsd: number | null;
  /** How many reported no cost. */
  readonly unknownCosts: number;
  /** The last failure in a few words when the two latest failures are equal, else null. */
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

/** Failures that say "not now" about the provider, and nothing about the step. */
const loadKinds: readonly (ErrorKind | undefined)[] = ['rate-limit', 'overloaded'];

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
  return !(attempt.status === 'failed' && loadKinds.includes(attempt.errorKind)) || worked(attempt);
}

/** A failure message without what differs between two sessions: IDs, paths and numbers. */
function plain(text: string): string {
  return text
    .slice(0, 4096)
    .replace(/[^\s'"`()<>,;]*[\\/][^\s'"`()<>,;]*/gu, '<path>')
    .replace(/\b(?=[\w-]*\d[\w-]*[a-z][\w-]*\d)[\w-]{8,}\b/giu, '<id>')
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
 * cannot repeat: the provider was busy, the attempt was cancelled, or it has no recorded failure.
 */
function failureFingerprint(attempt: AttemptRecord): string | null {
  const { errorKind: kind, validationIssues: issues } = attempt;
  if (attempt.status !== 'failed' || kind === undefined || kind === 'cancelled') return null;
  if (loadKinds.includes(kind)) return null;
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

/** Count the sessions that `history` holds for the definition `next` would run. @internal */
export function stepSessions(
  history: readonly AttemptRecord[],
  next: SessionDefinition,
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
  const failures = sessions.map(failureFingerprint).filter((value) => value !== null);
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
 * Decide whether a step may start another session, from its saved attempts and the definition and
 * policy the session would run with. Undefined admits it. `limit` null switches both rules off, and
 * a limit above the default switches off the rule about equal failures, because it asks for more
 * sessions than a step normally gets. @internal
 */
export function stepSessionRefusal(
  history: readonly AttemptRecord[] | undefined,
  next: SessionDefinition,
  limit: number | null,
): StepSessionRefusal | undefined {
  if (limit === null || !history?.length) return undefined;
  const sessions = stepSessions(history, next);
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
  'invalid-request',
  'permission',
  'turn-limit',
  'budget-limit',
  'output-limit',
  'timeout',
  'idle-timeout',
];

/** What a person has to do about each kind of failure before the same session can do better. */
function remedy(kind: ErrorKind | null, stepId: string): string {
  switch (kind) {
    case 'schema':
      return `Change the prompt or schema of ${stepId}`;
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
      return `Raise timeoutMs or change the prompt of ${stepId}`;
    case 'idle-timeout':
      return `Raise idleTimeoutMs or change the prompt of ${stepId}`;
    case 'rate-limit':
    case 'overloaded':
      return `Wait until the provider of ${stepId} accepts work again`;
    default:
      return `Find and fix what stopped ${stepId}`;
  }
}

/**
 * The step that a failed run's advice is about: the effect that failed, or the step that had no
 * session left. Null for every other cause. @internal
 */
export function recoveryStep(
  run: { readonly rootCause?: RootCause | null; readonly budgetStop?: RunBudgetStop },
  cause: RecoveryCause | undefined,
): string | null {
  if (cause?.kind === 'effect') return run.rootCause?.stepId ?? null;
  return cause?.kind === 'budget' && run.budgetStop?.metric === 'maxStepAgentAttempts'
    ? run.budgetStop.stepId
    : null;
}

/** Advice for the agent step that ended a run. @internal */
export interface StepAdvice {
  /** The step. */
  readonly stepId: string;
  /** How its last attempt failed, or null when it recorded no kind. */
  readonly errorKind: ErrorKind | null;
  /** What to do before the next session, such as `Change the prompt or schema of plan`. */
  readonly change: string;
  /** Whether that change starts a new count of the step's sessions. */
  readonly newCount: boolean;
  /** Set when a resume without a change is refused: why, and the flag value that admits one. */
  readonly refusal?: StepSessionRefusal;
}

/** Advice for a failed run, or undefined when its cause and step need none of their own. @internal */
export function failedStepAdvice(
  run: Parameters<typeof recoveryStep>[0] & Parameters<typeof stepAdvice>[0],
  cause: RecoveryCause | undefined,
): StepAdvice | undefined {
  const stepId = recoveryStep(run, cause);
  return stepId === null ? undefined : stepAdvice(run, stepId);
}

/**
 * What to do about the agent step that ended a run, from its saved attempts. Undefined for any other
 * step, and while a plain resume is good advice: the failure can pass, and the step has sessions
 * left. @internal
 */
export function stepAdvice(
  run: {
    readonly steps: Readonly<Record<string, StepRecord>>;
    readonly runBudget?: RunBudgetPolicy;
  },
  stepId: string,
): StepAdvice | undefined {
  const step = Object.hasOwn(run.steps, stepId) ? run.steps[stepId] : undefined;
  const last = step?.attemptHistory?.at(-1);
  if (step === undefined || !last?.request) return undefined;
  const limit = stepAgentAttemptLimit(run.runBudget);
  const refusal = stepSessionRefusal(step.attemptHistory, last, limit);
  const errorKind = last.endedBy === undefined ? (last.errorKind ?? null) : null;
  if (refusal === undefined && (step.status !== 'failed' || isTransientErrorKind(errorKind)))
    return undefined;
  return {
    stepId,
    errorKind,
    change: remedy(errorKind, stepId),
    newCount: ownCauses.includes(errorKind),
    ...(refusal === undefined ? {} : { refusal }),
  };
}
