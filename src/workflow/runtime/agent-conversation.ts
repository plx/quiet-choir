/**
 * What an agent attempt does with the conversation of the step's last session: go on with it, or
 * leave it. The rules are in `continue-session.ts` and the files in `conversation-files.ts`; this
 * asks both, and writes the answer into the attempt's record before its program starts.
 */
import type { z } from 'zod';
import {
  continueMessage,
  lastSession,
  sessionIds,
  whyNotKept,
  type ContinuingCall,
} from './continue-session.js';
import { conversationPath, deleteConversation } from './conversation-files.js';
import { errorMessage } from './fan-out.js';
import { answersWithoutProgram } from './harness-registry.js';
import type { ContinuedSession, Harness, HarnessRequest, JsonValue } from './model.js';
import type { AttemptRecord, RunRecord, StepRecord } from './record.js';
import { brokenRules } from './report-gate.js';
import { identityOf, lastReport } from './saved-report.js';
import { normalizeUsage } from './usage.js';

/** The call that starts `attempt`. @internal */
export interface ConversationCall extends Omit<ContinuingCall, 'able'> {
  readonly run: Pick<RunRecord, 'steps' | 'worktrees'>;
  readonly stepId: string;
  readonly harness: Harness;
  readonly request: HarnessRequest;
  /** Whether the harness says that it can continue sessions, and this call is one that it can. */
  readonly resumable: boolean;
  readonly answer: 'report' | 'native' | 'text';
  /** The call's original schema. */
  readonly schema: z.ZodType;
  /** Why the attempt has a new checkout and not the one that the last session left. */
  readonly checkoutRefused?: string | undefined;
}

/** The last answer of a session, or undefined when it gave none that its call could have taken. */
function lastAnswer(session: AttemptRecord): JsonValue | undefined {
  const report = lastReport(session);
  if (report) return report.value;
  const { errorKind, response, responseTruncated } = session;
  if (errorKind !== 'schema' || responseTruncated || !response) return undefined;
  try {
    return JSON.parse(response) as JsonValue;
  } catch {
    return undefined;
  }
}

/** The rules of the current schema that the last answer breaks, as the agent reads them. */
function rulesBroken(
  session: AttemptRecord,
  { answer, schema }: ConversationCall,
): string | undefined {
  const value = answer === 'text' ? undefined : lastAnswer(session);
  if (value === undefined) return undefined;
  try {
    const parsed = schema.safeParse(value);
    return parsed.success ? undefined : brokenRules(parsed.error.issues);
  } catch {
    // The schema cannot judge without a promise. The next answer meets the same problem.
    return undefined;
  }
}

/**
 * Fill in what an attempt used from its conversation, when its program ended without a count. What
 * cannot be read stays unknown. @internal
 */
export async function recoverUsage(
  attempt: AttemptRecord,
  { harness, request }: Pick<ConversationCall, 'harness' | 'request'>,
): Promise<void> {
  const { conversation, usage } = attempt;
  if (!conversation || !harness.sessionUsage) return;
  if (usage && usage.completeness !== 'unavailable') return;
  try {
    for (const id of sessionIds(attempt)) {
      const path = await conversationPath(conversation, id);
      const counted = path && (await harness.sessionUsage(request, path, attempt.startedAt));
      if (!counted) continue;
      attempt.usage = normalizeUsage(counted, request.options.model ?? null);
      return;
    }
  } catch {
    // An unknown number is what it was before.
  }
}

/**
 * Record where the conversation of `attempt` will be, when it stays on disk. Its folder can depend on
 * the directory of the call. Returns whether the harness can continue a session of this call.
 * @internal
 */
export function keepConversation(
  attempt: AttemptRecord,
  { harness, request, resumable, policy }: ConversationCall,
): boolean {
  const files = resumable ? (harness.sessionFiles?.(request) ?? null) : null;
  if (files !== null && whyNotKept({ policy, able: true }) === undefined)
    attempt.conversation = files;
  return files !== null;
}

/**
 * Decide how `attempt` starts, and record it: `conversation` when its own conversation stays on disk,
 * `continues` when it goes on with an earlier session, and `newSession` with the reason when it does
 * not although there was one. Returns the session to continue. @internal
 */
export async function startConversation(
  attempt: AttemptRecord,
  call: ConversationCall,
): Promise<ContinuedSession | undefined> {
  const { harness, request, run, stepId } = call;
  // A fixture has no conversation, and its attempts are rehearsed one by one.
  if (answersWithoutProgram(harness)) return undefined;
  const able = keepConversation(attempt, call);
  const found = lastSession(run, stepId, attempt, { ...call, able });
  const step = run.steps[stepId];
  if (step === undefined || found === undefined) return undefined;
  const { last, candidates } = found;
  await recoverUsage(last, call);
  let reason = call.checkoutRefused ?? found.obstacle;
  if (reason === undefined)
    try {
      for (const from of candidates)
        for (const sessionId of from.conversation ? sessionIds(from) : []) {
          const path = from.conversation && (await conversationPath(from.conversation, sessionId));
          if (path === undefined) continue;
          const message = continueMessage({
            session: from,
            answer: call.answer,
            rules: rulesBroken(from, call),
            schema:
              identityOf(step, from)?.['schema'] === call.identity['schema']
                ? undefined
                : (request.outputSchema ?? undefined),
          });
          attempt.continues = { attempt: from.attempt, message };
          return { sessionId, message, path };
        }
      reason = `the conversation of attempt ${String(candidates.at(-1)?.attempt)} is no longer on disk`;
    } catch (error) {
      reason = `the conversation of attempt ${String(last.attempt)} cannot be read: ${errorMessage(error)}`;
    }
  attempt.newSession = reason;
  return undefined;
}

/**
 * Delete the conversations of a step that no later attempt goes on with, all but that of `except`.
 * Returns whether the record changed. What cannot be deleted becomes a warning of the step, and
 * `workflow rm` tries again. @internal
 */
export async function forgetConversations(
  step: StepRecord,
  except?: AttemptRecord,
): Promise<boolean> {
  let changed = false;
  for (const attempt of step.attemptHistory ?? []) {
    if (attempt === except || attempt.conversation === undefined) continue;
    changed = true;
    try {
      await deleteConversation(attempt);
    } catch (error) {
      const warning = `The conversation of attempt ${String(attempt.attempt)} could not be deleted: ${errorMessage(error)}`;
      if (!step.warnings?.includes(warning)) step.warnings = [...(step.warnings ?? []), warning];
    }
  }
  return changed;
}
