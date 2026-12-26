/**
 * Pure rules for going on with the last session of an agent step instead of starting a new one,
 * following [ADR 0074](../../../docs/decisions/0074-continue-the-last-session.md).
 *
 * A retry, a resume and `workflow tick` all ask here:
 *
 * - An attempt after the first continues the step's last session. An attempt that started none says
 *   nothing. One that left nothing of its own stands for the session it was to continue, when the
 *   conversation was not the cause: something stopped it, the model provider was not ready or could
 *   not be reached, the login had expired, or its program ended before a session began.
 * - Only the schema may have changed since: the same prompt, tools, model, effort and program, and
 *   the same folder with the program's conversations.
 * - A conversation that was refused, by the provider or by its program, is not sent again.
 * - A session in a checkout goes on only there, as it left the files. So a checkout that something
 *   else has used since, such as another step on the same handle, starts a new session.
 * - A call keeps its conversation, and so can continue it, unless it has transcripts off, asks for
 *   fresh sessions, or runs where its harness cannot continue it.
 *
 * Whether the conversation and the checkout are still on disk, and whether the program is gone, is for
 * the caller to find out. ESLint keeps this module free of runtime imports other than the rules for
 * saved reports.
 */
import {
  changedReadCheckout,
  keptCheckout,
  lostCheckout,
  sameButForSchema,
  usableReport,
} from './saved-report.js';
import type { AttemptPolicy, ErrorKind, JsonValue } from './model.js';
import type { AttemptRecord, RunRecord } from './record.js';
import type { StepIdentity } from './identity.js';

/** What decides whether a call leaves its conversation on disk. @internal */
export interface KeptSessionInput {
  /** The call's resolved policy. */
  readonly policy: AttemptPolicy['policy'];
  /** Whether its harness can continue a session of this call. */
  readonly able: boolean;
}

/** Why a call leaves no conversation behind, or undefined when it does. @internal */
export function whyNotKept({ policy, able }: KeptSessionInput): string | undefined {
  if (policy.retry.session === 'fresh') return "retry.session is 'fresh'";
  if (policy.transcripts === 'off') return "transcripts is 'off'";
  return able ? undefined : 'its harness cannot continue a session of this call';
}

/** The call that starts an attempt, as it is defined now. @internal */
export interface ContinuingCall
  extends KeptSessionInput, Pick<AttemptPolicy, 'requestedModel' | 'effort'> {
  readonly identity: StepIdentity;
  /** Whether a program of the step may still be running, because nobody saw it end. */
  readonly stillRunning: boolean;
}

/** The last session of a step, and the attempts whose conversation can be continued. @internal */
export interface LastSession {
  /** The attempt that ended last. */
  readonly last: AttemptRecord;
  /**
   * Newest first: the first one whose conversation is on disk is the one to continue. It also says
   * why its session ended and what its answer broke, because the later ones left nothing.
   */
  readonly candidates: readonly AttemptRecord[];
  /** Set when none may be continued. */
  readonly obstacle?: string;
}

/**
 * The diagnostic of an attempt whose answer was good, but whose files could not be captured. Its error
 * is then the capture's. @internal
 */
export const captureFailed = 'captureFailed';
const uncaptured = ({ diagnostics }: AttemptRecord): boolean =>
  diagnostics?.[captureFailed] === true;

/** The IDs under which an attempt's program may have written its conversation. @internal */
export function sessionIds({ sessionId, requestedSessionId }: AttemptRecord): string[] {
  return [...new Set([sessionId, requestedSessionId])].filter((id) => typeof id === 'string');
}

/** Failures that say "not now" about the provider, the network or the login, and nothing about the step. */
const notNowKinds: readonly ErrorKind[] = ['rate-limit', 'overloaded', 'network', 'authentication'];

/** Whether a failure of this kind says nothing about the step or its conversation. @internal */
export function isNotNowKind(kind: ErrorKind | undefined): boolean {
  return kind !== undefined && notNowKinds.includes(kind);
}

/** Whether something outside the session ended it: a crash, a cancellation or another failure. */
const stopped = ({ status, endedBy }: AttemptRecord): boolean =>
  endedBy !== undefined || status === 'interrupted' || status === 'running';

/**
 * Whether an attempt ended for a reason that the conversation has no part in, so that the one it was
 * to continue is still good. A program that names no session ended before it began one, such as over
 * its own configuration.
 */
const blameless = (attempt: AttemptRecord): boolean =>
  stopped(attempt) || attempt.sessionId == null || isNotNowKind(attempt.errorKind);

/** The attempts that may have the conversation to go on with after `last`, newest first. */
function candidatesAfter(history: readonly AttemptRecord[], last: AttemptRecord): AttemptRecord[] {
  const found: AttemptRecord[] = [];
  let next: AttemptRecord | undefined = last;
  while (next && !found.includes(next)) {
    found.push(next);
    const before: number | undefined = blameless(next) ? next.continues?.attempt : undefined;
    next = history.find(({ attempt }) => attempt === before);
  }
  return found.filter(
    (attempt) => attempt.conversation !== undefined && sessionIds(attempt).length,
  );
}

/** Why the record alone says that nothing goes on after `last`, or undefined. */
function recordObstacle(
  run: Pick<RunRecord, 'steps' | 'worktrees'>,
  stepId: string,
  { last, candidates }: LastSession,
): string | undefined {
  const conversation = `the conversation of attempt ${String(last.attempt)}`;
  if (last.errorKind === 'invalid-request') return `${conversation} was refused`;
  if (last.worktree !== undefined) {
    // Before the conversation, which goes with its checkout.
    const checkout = keptCheckout(run, stepId, last);
    if (checkout === undefined) return lostCheckout;
    // Only this check of the capture has this kind. What the session did wrong is still there.
    if (uncaptured(last) && last.errorKind === 'permission') return changedReadCheckout;
  }
  return candidates.length ? undefined : `attempt ${String(last.attempt)} left no conversation`;
}

/** A value that the two attempts report differently. One that is not known is no difference. */
const differs = (before: JsonValue | undefined, now: JsonValue | undefined): boolean =>
  before != null && now != null && before !== now;

/** The last of these attempts that started a session, and those that have its conversation. */
function lastOf(attempts: readonly AttemptRecord[]): LastSession | undefined {
  const sessions = attempts.filter(({ endedBy }) => endedBy !== 'no-session');
  const last = sessions.at(-1);
  return last && { last, candidates: candidatesAfter(sessions, last) };
}

/**
 * What attempt `current` of step `stepId` can go on with, or undefined when no session came before
 * it. Asked twice for a call with a checkout, whose directory depends on the answer. The first time
 * nobody knows the program of `current` yet, nor where its own conversation will be, and what is not
 * known is no obstacle. @internal
 */
export function lastSession(
  run: Pick<RunRecord, 'steps' | 'worktrees'>,
  stepId: string,
  current: AttemptRecord,
  call: ContinuingCall,
): LastSession | undefined {
  const step = run.steps[stepId];
  const found = lastOf((step?.attemptHistory ?? []).filter((attempt) => attempt !== current));
  if (step === undefined || found === undefined) return undefined;
  const { last } = found;
  const program = (attempt: AttemptRecord): string =>
    ['binary', 'cliVersion']
      .map((key) => attempt.diagnostics?.[key])
      .filter((value) => typeof value === 'string')
      .join(' ');
  const obstacle =
    whyNotKept(call) ??
    (sameButForSchema(step, last, call) ? undefined : 'its definition has changed') ??
    recordObstacle(run, stepId, found) ??
    (['binary', 'cliVersion'].some((key) =>
      differs(last.diagnostics?.[key], current.diagnostics?.[key]),
    )
      ? `the program has changed from ${program(last)} to ${program(current)}`
      : // A program finds only what is in its own folder, wherever the old conversation still is.
        differs(last.conversation?.directory, current.conversation?.directory)
        ? 'the program keeps its conversations in another folder now'
        : call.stillRunning
          ? `the program of attempt ${String(last.attempt)} may still be running`
          : undefined);
  return { ...found, ...(obstacle === undefined ? {} : { obstacle }) };
}

/**
 * Whether a resume can go on with the last session of an agent step, as far as the record tells. Its
 * conversation is on disk. @internal
 */
export function goesOn(run: Pick<RunRecord, 'steps' | 'worktrees'>, stepId: string): boolean {
  const step = Object.hasOwn(run.steps, stepId) ? run.steps[stepId] : undefined;
  if (step === undefined || !['running', 'failed', 'cancelled'].includes(step.status)) return false;
  const found = lastOf(step.attemptHistory ?? []);
  return found !== undefined && recordObstacle(run, stepId, found) === undefined;
}

/** The unfinished agent steps whose last session a resume can go on with. @internal */
export function keptSessions(run: Pick<RunRecord, 'steps' | 'worktrees'>): string[] {
  // An accepted report finishes the step without its session.
  return Object.keys(run.steps).filter((id) => goesOn(run, id) && !usableReport(run, id)?.accepted);
}

/** Most step IDs that one sentence names. */
const named = 5;

/** What a resume does with {@link keptSessions}: a sentence that starts with a space, or nothing. @internal */
export function describeKeptSessions(ids: readonly string[]): string {
  if (!ids.length) return '';
  const more = ids.length - named;
  return ` A resume goes on with the last session of step${ids.length > 1 ? 's' : ''} ${ids.slice(0, named).join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}, unless more than the schema changed.`;
}

/** Why a session is over, in the agent's words. */
function whyEnded(session: AttemptRecord): string {
  switch (session.endedBy) {
    case 'interruption':
      return 'it was interrupted';
    case 'cancellation':
      return 'the run was cancelled';
    case 'other-failure':
      return 'something else in the run failed';
    case 'no-session':
    case undefined:
  }
  if (stopped(session)) return 'quiet-choir itself was stopped';
  if (uncaptured(session)) return 'the files of its checkout could not be captured';
  switch (session.errorKind) {
    case 'timeout':
      return 'time limit';
    case 'idle-timeout':
      return 'no output for too long';
    case 'turn-limit':
      return 'turn limit';
    case 'budget-limit':
      return 'dollar limit';
    case 'output-limit':
      return 'too much output';
    case 'rate-limit':
      return 'usage limit of the model provider';
    case 'overloaded':
      return 'the model was overloaded';
    case 'network':
      return 'the connection to the model provider was lost';
    case 'authentication':
      return 'the login had expired';
    case 'permission':
      return 'a tool was refused';
    case 'schema':
      return 'broken rules';
    case 'no-report':
      return 'no report';
    case 'declined':
      return 'you declined the task';
    default:
      return 'the program failed';
  }
}

/** What {@link continueMessage} tells. @internal */
export interface ContinueMessageInput {
  /** The attempt whose session goes on. An attempt after it left nothing that the agent knows of. */
  readonly session: AttemptRecord;
  /** How the call takes its answer now. `text` is a call without a schema. */
  readonly answer: 'report' | 'native' | 'text';
  /** The rules that the last answer breaks, one per line; absent when there is none to correct. */
  readonly rules?: string | undefined;
  /** The JSON Schema of the answer, when it is not the one that the conversation has. */
  readonly schema?: JsonValue | undefined;
}

/**
 * What a continued session is told: why it ended, what to do now, and what was wrong with its last
 * answer. The text is fixed, but for the error of a capture. It must name the real reason, because
 * Codex writes into a conversation that was cut off that the user interrupted it on purpose. @internal
 */
export function continueMessage({ session, answer, rules, schema }: ContinueMessageInput): string {
  const awaited =
    answer === 'report'
      ? 'a report was accepted'
      : answer === 'native' || uncaptured(session)
        ? 'its answer was accepted'
        : 'its final answer';
  const byUs =
    stopped(session) ||
    ['timeout', 'idle-timeout', 'output-limit'].includes(session.errorKind ?? '');
  const accepted = session.report?.accepted !== undefined;
  // How the session answered, which need not be how the call answers now.
  const last = session.report === undefined ? 'answer' : 'report';
  // An accepted report that counts breaks no rule of its own time.
  const why = accepted && rules !== undefined ? 'the rules have changed' : whyEnded(session);
  const then = answer === 'report' ? 'call report' : 'give your final answer';
  return [
    accepted
      ? `Your last report cannot be used (reason: ${why}).`
      : `${byUs ? 'quiet-choir stopped this session' : 'This session ended'} before ${awaited} (reason: ${why}).`,
    ...(session.errorKind === 'declined' ? ['You are asked to try once more.'] : []),
    `Files may have changed since then. Check what is already done, do only what is missing, then ${then}.`,
    ...(uncaptured(session)
      ? [
          `The capture failed with this error. If its cause is in the files, correct that first:\n${String(session.error).trim()}`,
        ]
      : []),
    ...(rules === undefined ? [] : [`Your last ${last} breaks these rules:\n${rules}`]),
    ...(schema === undefined
      ? []
      : [
          `The result must now match this JSON Schema, which replaces the earlier one:\n${JSON.stringify(schema)}`,
        ]),
  ].join('\n');
}
