/**
 * Pure rules for going on with the last session of an agent step instead of starting a new one,
 * following [ADR 0074](../../../docs/decisions/0074-continue-the-last-session.md).
 *
 * A retry, a resume and `workflow tick` all ask here:
 *
 * - An attempt after the first continues the step's last session. An attempt that started none says
 *   nothing. One that was stopped before its program had added anything stands for the one it
 *   continued.
 * - Only the schema may have changed since: the same prompt, tools, model, effort and program.
 * - A conversation that the provider refused is not sent again.
 * - A call keeps its conversation, and so can continue it, unless it has transcripts off, asks for
 *   fresh sessions, has a checkout of its own, or runs where its harness cannot continue it.
 *
 * Whether the conversation is still on disk, and whether its program is gone, is for the caller to
 * find out. ESLint keeps this module free of runtime imports other than the rules for saved reports.
 */
import { sameButForSchema, usableReport } from './saved-report.js';
import type { AttemptPolicy, JsonValue } from './model.js';
import type { AttemptRecord, RunRecord, StepRecord } from './record.js';
import type { StepIdentity } from './identity.js';

/** What decides whether a call leaves its conversation on disk. @internal */
export interface KeptSessionInput {
  /** The call's resolved policy. */
  readonly policy: AttemptPolicy['policy'];
  /** Whether the call has a checkout of its own. */
  readonly isolated: boolean;
  /** Whether its harness can continue a session of this call. */
  readonly able: boolean;
}

/** Why a call leaves no conversation behind, or undefined when it does. @internal */
export function whyNotKept({ policy, isolated, able }: KeptSessionInput): string | undefined {
  if (policy.retry.session === 'fresh') return "retry.session is 'fresh'";
  if (policy.transcripts === 'off') return "transcripts is 'off'";
  if (isolated) return 'a call with a worktree starts again in its checkout';
  return able ? undefined : 'its harness cannot continue a session of this call';
}

/** The call that starts an attempt, as it is defined now. @internal */
export interface ContinuingCall
  extends KeptSessionInput, Pick<AttemptPolicy, 'requestedModel' | 'effort'> {
  readonly identity: StepIdentity;
}

/** The last session of a step, and the attempts whose conversation can be continued. @internal */
export interface LastSession {
  /** The attempt that ended last; it says why the step is not finished. */
  readonly last: AttemptRecord;
  /** Newest first: the first one whose conversation is on disk is the one to continue. */
  readonly candidates: readonly AttemptRecord[];
  /** Set when none may be continued. */
  readonly obstacle?: string;
}

/** Whether something outside the session ended it: a crash, a cancellation or another failure. */
const stopped = ({ status, endedBy }: AttemptRecord): boolean =>
  endedBy !== undefined || status === 'interrupted' || status === 'running';

/** A value that the two attempts report differently. One that is not known is no difference. */
const differs = (before: JsonValue | undefined, now: JsonValue | undefined): boolean =>
  before != null && now != null && before !== now;

/**
 * What attempt `current` of `step` can go on with, or undefined when no session came before it.
 * `current` has to know its program, if anything does. @internal
 */
export function lastSession(
  step: StepRecord,
  current: AttemptRecord,
  call: ContinuingCall,
): LastSession | undefined {
  const earlier = (step.attemptHistory ?? []).filter(
    (attempt) => attempt !== current && attempt.endedBy !== 'no-session',
  );
  const last = earlier.at(-1);
  if (last === undefined) return undefined;
  const number = `attempt ${String(last.attempt)}`;
  const program = (attempt: AttemptRecord): string =>
    ['binary', 'cliVersion']
      .map((key) => attempt.diagnostics?.[key])
      .filter((value) => typeof value === 'string')
      .join(' ');
  const obstacle =
    whyNotKept(call) ??
    (!sameButForSchema(step, last, call)
      ? 'its definition has changed'
      : last.errorKind === 'invalid-request'
        ? `the provider refused the conversation of ${number}`
        : ['binary', 'cliVersion'].some((key) =>
              differs(last.diagnostics?.[key], current.diagnostics?.[key]),
            )
          ? `the program has changed from ${program(last)} to ${program(current)}`
          : last.conversation === undefined
            ? `${number} left no conversation`
            : undefined);
  const candidates: AttemptRecord[] = [];
  let next: AttemptRecord | undefined = last;
  while (next && !candidates.includes(next)) {
    candidates.push(next);
    const before: number | undefined = stopped(next) ? next.continues?.attempt : undefined;
    next = earlier.find(({ attempt }) => attempt === before);
  }
  return { last, candidates, ...(obstacle === undefined ? {} : { obstacle }) };
}

/**
 * The unfinished agent steps whose last session a resume can go on with, as far as the record tells.
 * Their conversations are on disk. @internal
 */
export function keptSessions(run: Pick<RunRecord, 'steps' | 'worktrees'>): string[] {
  return Object.entries(run.steps)
    .filter(
      ([id, { status, attemptHistory }]) =>
        ['running', 'failed', 'cancelled'].includes(status) &&
        attemptHistory?.findLast(({ endedBy }) => endedBy !== 'no-session')?.conversation !==
          undefined &&
        // An accepted report finishes the step without its session.
        !usableReport(run, id)?.accepted,
    )
    .map(([id]) => id);
}

/** Most step IDs that one sentence names. */
const named = 5;

/** What a resume does with {@link keptSessions}: a sentence that starts with a space, or nothing. @internal */
export function describeKeptSessions(ids: readonly string[]): string {
  if (!ids.length) return '';
  const more = ids.length - named;
  return ` A resume goes on with the last session of step${ids.length > 1 ? 's' : ''} ${ids.slice(0, named).join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}, unless more than the schema changed.`;
}

/** Why the last session is over, in the agent's words. */
function whyEnded(last: AttemptRecord): string {
  switch (last.endedBy) {
    case 'interruption':
      return 'it was interrupted';
    case 'cancellation':
      return 'the run was cancelled';
    case 'other-failure':
      return 'something else in the run failed';
    case 'no-session':
    case undefined:
  }
  if (stopped(last)) return 'quiet-choir itself was stopped';
  switch (last.errorKind) {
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
  /** The attempt that ended last. */
  readonly last: AttemptRecord;
  /** How the call takes its answer now. `text` is a call without a schema. */
  readonly answer: 'report' | 'native' | 'text';
  /** The rules that the last answer breaks, one per line; absent when there is none to correct. */
  readonly rules?: string | undefined;
  /** The JSON Schema of the answer, when it is not the one that the conversation has. */
  readonly schema?: JsonValue | undefined;
}

/**
 * What a continued session is told: why it ended, what to do now, and what was wrong with its last
 * answer. The text is fixed. It must name the real reason, because Codex writes into a conversation
 * that was cut off that the user interrupted it on purpose. @internal
 */
export function continueMessage({ last, answer, rules, schema }: ContinueMessageInput): string {
  const awaited =
    answer === 'report'
      ? 'a report was accepted'
      : answer === 'native'
        ? 'its answer was accepted'
        : 'its final answer';
  const byUs =
    stopped(last) || ['timeout', 'idle-timeout', 'output-limit'].includes(last.errorKind ?? '');
  const why = whyEnded(last);
  const then = answer === 'report' ? 'call report' : 'give your final answer';
  return [
    last.report?.accepted
      ? `Your last report cannot be used (reason: ${why}).`
      : `${byUs ? 'quiet-choir stopped this session' : 'This session ended'} before ${awaited} (reason: ${why}).`,
    ...(last.errorKind === 'declined' ? ['You are asked to try once more.'] : []),
    `Files may have changed since then. Check what is already done, do only what is missing, then ${then}.`,
    ...(rules === undefined
      ? []
      : [`Your last ${answer === 'report' ? 'report' : 'answer'} breaks these rules:\n${rules}`]),
    ...(schema === undefined
      ? []
      : [
          `The result must now match this JSON Schema, which replaces the earlier one:\n${JSON.stringify(schema)}`,
        ]),
  ].join('\n');
}
