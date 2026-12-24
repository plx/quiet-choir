import { ExecError, commandFailureOrigin, commandStarted, isLaunchFailure } from './exec-error.js';
import { z } from 'zod';

import { ConfigurationError } from './configuration-error.js';
import { DecisionError } from './decision-error.js';
import { CancelledError, errorMessage } from './fan-out.js';
import { HarnessError } from './harness-error.js';
import { outputLimitCode } from '../../processes/output-limit.js';
import { mergeRefusalSchema, mergeResultSchema } from './worktree-schema.js';
import type { ExecStepError } from './exec-model.js';
import { FileEffectError } from './file-error.js';
import type { FileFailureReason, FileStepError } from './file-model.js';
import type { ErrorKind, ErrorKindFilter, StepError } from './model.js';

/** Code of the error a poll raises when a note fails its `noteSchema`; kind `schema`. @internal */
export const pollNoteInvalidCode = 'QUIET_CHOIR_POLL_NOTE_INVALID';

/** Code of the error an agent call with `access: 'read'` raises when its checkout changed. @internal */
export const worktreeReadViolationCode = 'QUIET_CHOIR_WORKTREE_READ_VIOLATION';

/** Shared validation for retry filters and saved failures. @internal */
export const errorKindSchema = z.enum([
  'timeout',
  'idle-timeout',
  'rate-limit',
  'overloaded',
  'network',
  'invalid-request',
  'schema',
  'no-report',
  'declined',
  'authentication',
  'permission',
  'turn-limit',
  'budget-limit',
  'output-limit',
  'process',
  'protocol',
  'configuration',
  'cancelled',
  'unknown',
]);

/**
 * Where a failed attempt's error came from, recorded beside its {@link ErrorKind}. It names only
 * what `workflow fixtures` must tell apart and a kind does not:
 *
 * - `configuration`: a `ConfigurationError`, a missing grant included, which is never settled or
 *   retried.
 * - `command-exit`: a command's exit code was outside `okExitCodes`, or it ended by a signal.
 * - `command-no-json`: an `exec.json` command exited with an accepted nonzero code and printed no
 *   JSON.
 * - `command-schema`: an `exec.json` command's stdout did not parse after exit 0, or did not match
 *   its schema.
 * - `other`: every other failure, so an attempt with an origin is never classified by its text.
 */
export type FailureOrigin =
  'configuration' | 'command-exit' | 'command-no-json' | 'command-schema' | 'other';

/** Validation for a saved {@link FailureOrigin}. @internal */
export const failureOriginSchema = z.enum([
  'configuration',
  'command-exit',
  'command-no-json',
  'command-schema',
  'other',
] satisfies readonly FailureOrigin[]);

/**
 * What ended an agent attempt when it was not the session's own result or failure. The step limit
 * reads it (`step-sessions.ts`): only an interrupted session counts against its step.
 *
 * - `no-session`: no agent ran, because the program did not start, its checkout could not be
 *   prepared, or the attempt was still waiting for its turn when it was stopped or its runner died.
 * - `interruption`: a signal such as Ctrl-C stopped the run, which can be resumed.
 * - `cancellation`: `workflow cancel` or the embedding application cancelled the run.
 * - `other-failure`: the failure of another step, or of the run itself, stopped the session.
 */
export type AttemptEnd = 'no-session' | 'interruption' | 'cancellation' | 'other-failure';

/** Validation for a saved {@link AttemptEnd}. @internal */
export const attemptEndSchema = z.enum([
  'no-session',
  'interruption',
  'cancellation',
  'other-failure',
] satisfies readonly AttemptEnd[]);

const fileFailureReasonSchema = z.enum([
  'missing',
  'exists',
  'changed',
  'not-regular',
  'too-large',
  'not-utf8',
  'io',
] satisfies readonly FileFailureReason[]);

/** The kinds the `'transient'` retry filter stands for. @internal */
export const transientErrorKinds = [
  'rate-limit',
  'overloaded',
  'network',
  'timeout',
  'idle-timeout',
] as const;

/**
 * Whether a failure of this kind is worth retrying later: membership in
 * {@link transientErrorKinds}. A missing kind is not transient. This is the single membership test
 * behind the `'transient'` retry filter and the `retryable` flag in failure documents.
 * @internal
 */
export function isTransientErrorKind(kind: ErrorKind | null | undefined): boolean {
  if (kind === null || kind === undefined) return false;
  const transient: readonly ErrorKind[] = transientErrorKinds;
  return transient.includes(kind);
}

/**
 * Validation for one `retry.on` entry: any error kind, or the `'transient'` alias. The alias is a
 * filter, never a kind: saved failures and attempt kinds keep using {@link errorKindSchema}.
 * @internal
 */
export const retryOnSchema = z.enum([...errorKindSchema.options, 'transient']);

/** Validation for a `throwOn` list, whose entries are those of `retry.on`. @internal */
export const throwOnSchema = z.array(retryOnSchema);

/**
 * Whether a `retry.on` or `throwOn` list names a failure kind, itself or through `'transient'`. An
 * absent list names none. @internal
 */
export function namesErrorKind(
  filter: readonly ErrorKindFilter[] | undefined,
  kind: ErrorKind,
): boolean {
  if (filter === undefined) return false;
  return filter.includes(kind) || (filter.includes('transient') && isTransientErrorKind(kind));
}

/**
 * Why a call, step, map or child cannot take this `throwOn`, or undefined when it can. Without
 * `onError: 'return'` nothing is saved, so the option could only mislead: it does not make the other
 * kinds settle. @internal
 */
export function throwOnProblem(throwOn: unknown, onError: unknown): string | undefined {
  if (throwOn === undefined) return undefined;
  if (!throwOnSchema.safeParse(throwOn).success)
    return "throwOn must be a list of failure kinds, such as ['rate-limit', 'overloaded', 'network', 'authentication'].";
  return onError === 'return' ? undefined : "throwOn requires onError: 'return'.";
}

/**
 * Checkpoint representation of a terminal failure. The optional process fields are filled only for
 * a settled command ({@link execStepError}), the file fields only for a settled file effect
 * ({@link fileStepError}) and the refusal fields only for a settled merge (`mergeRefusalFields`).
 * Files and merges share `reason`; the schema stays non-strict. @internal
 */
export const stepErrorSchema = z.object({
  message: z.string(),
  kind: errorKindSchema,
  attempts: z.number().int().positive(),
  code: z.number().int().nullable().optional(),
  signal: z.string().nullable().optional(),
  stdoutTail: z.string().max(1024).optional(),
  stderrTail: z.string().max(1024).optional(),
  // Revision 23 (#760, #761, #762).
  stdoutHead: z.string().max(1024).optional(),
  stderrHead: z.string().max(1024).optional(),
  // Revision 29 (#764).
  stdoutOmittedBytes: z.number().int().positive().optional(),
  stderrOmittedBytes: z.number().int().positive().optional(),
  truncated: z.boolean().optional(),
  durationMs: z.number().nonnegative().optional(),
  started: z.boolean().optional(),
  parsed: z.json().optional(),
  // Revision 24 (#755); revision 25 added the reasons of a merge to `reason`.
  reason: z.enum([...fileFailureReasonSchema.options, ...mergeRefusalSchema.options]).optional(),
  path: z.string().optional(),
  foundSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .nullable()
    .optional(),
  // Revision 25 (#796).
  conflicts: mergeResultSchema.shape.conflicts.optional(),
  target: z.string().optional(),
  expected: z.string().nullable().optional(),
  actual: z.string().nullable().optional(),
});

/** Classify structured metadata, never guessed substrings of user-controlled error messages. @internal */
export function errorKind(error: unknown): ErrorKind {
  if (error instanceof CancelledError) return 'cancelled';
  if (error instanceof ConfigurationError) return 'configuration';
  // Another quiet-choir copy (possibly another version) may build these; trust only known kinds.
  if (error instanceof ExecError || error instanceof HarnessError || error instanceof DecisionError)
    return knownKind(error.kind);
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 'schema';
  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'cancelled';
    if (error.name === 'TimeoutError') return 'timeout';
    // Whatever its errno code, a launch failure is a process failure.
    if (isLaunchFailure(error)) return 'process';
    const code = 'code' in error ? error.code : undefined;
    if (code === 'ETIMEDOUT') return 'timeout';
    if (code === 'QUIET_CHOIR_IDLE_TIMEOUT') return 'idle-timeout';
    if (code === 'ABORT_ERR') return 'cancelled';
    if (code === outputLimitCode) return 'output-limit';
    if (code === pollNoteInvalidCode) return 'schema';
    if (code === worktreeReadViolationCode) return 'permission';
    if (isSpawnFailure(error)) return 'process';
  }
  return 'unknown';
}

/**
 * Whether Node could not start a process. It names the call that failed, such as `spawn git`: a
 * missing file is no process failure.
 */
function isSpawnFailure(error: Error): boolean {
  const code = 'code' in error ? error.code : undefined;
  return (
    (code === 'ENOENT' || code === 'EPIPE') &&
    'syscall' in error &&
    typeof error.syscall === 'string' &&
    error.syscall.startsWith('spawn')
  );
}

/**
 * Whether an agent call failed before its program started: an adapter's own check refused it, or the
 * program could not be started. @internal
 */
export function failedBeforeSession(error: unknown): boolean {
  if (error instanceof ConfigurationError || isLaunchFailure(error)) return true;
  return error instanceof Error && isSpawnFailure(error);
}

/**
 * The origin of a failed attempt's error, from its class or from the site that rejected a command's
 * result, never from its message, name or stack. @internal
 */
export function failureOrigin(error: unknown): FailureOrigin {
  if (error instanceof ConfigurationError) return 'configuration';
  return commandFailureOrigin(error) ?? 'other';
}

/**
 * The kind a run's root cause records for its originating error: its {@link errorKind}. An error
 * that no attempt of the effect attributed (`beforeAttempt`, so it was raised outside an attempt) is
 * `configuration` also when it only wraps a {@link ConfigurationError} through its cause chain, as
 * the agent request preparation does. Inside an attempt a wrapper is an ordinary failure, which can
 * be retried and settled, so it keeps its own kind.
 * @internal
 */
export function rootCauseKind(error: unknown, beforeAttempt: boolean): ErrorKind {
  if (beforeAttempt) {
    const seen = new Set<unknown>();
    for (let link = error; link instanceof Error && !seen.has(link); link = link.cause) {
      if (link instanceof ConfigurationError) return 'configuration';
      seen.add(link);
    }
  }
  return errorKind(error);
}

// `configuration` is reserved for a ConfigurationError, which is never retried or settled. Another
// error that claims it is an ordinary failure, which can be, so its kind is `unknown`.
function knownKind(kind: unknown): ErrorKind {
  const kinds: readonly unknown[] = errorKindSchema.options;
  return kind !== 'configuration' && kinds.includes(kind) ? (kind as ErrorKind) : 'unknown';
}

/**
 * Convert an effect failure to data. A schema failure's message is one `path: message` line per
 * broken rule ({@link errorMessage}); an agent call keeps the raw issues in its attempt's
 * `validationIssues`. @internal
 */
export function stepError(error: unknown, attempts: number): StepError {
  return {
    message: errorMessage(error),
    kind: errorKind(error),
    attempts,
  };
}

/**
 * The saved failure of a settled command: its {@link StepError}, and the process fields of an
 * {@link ExecError} with `parsed` when `exec.json` captured it. A custom runner's plain launch
 * failure has no diagnostics, but it still says that the process never started. `ran` says whether
 * the command had run when the failure came from around it, such as from a worktree's `setup`; it is
 * undefined when the command itself failed.
 * @internal
 */
export function execStepError(error: unknown, attempts: number, ran?: boolean): ExecStepError {
  const started = ran ?? commandStarted(error);
  const failure = { ...stepError(error, attempts), ...(started === undefined ? {} : { started }) };
  if (!(error instanceof ExecError)) return failure;
  const { diagnostics } = error;
  const { stdoutHead, stderrHead, stdoutOmittedBytes, stderrOmittedBytes } = diagnostics;
  return {
    ...failure,
    code: diagnostics.code,
    signal: diagnostics.signal,
    ...(stdoutHead === undefined ? {} : { stdoutHead: stdoutHead.slice(0, 1024) }),
    stdoutTail: diagnostics.stdoutTail.slice(-1024),
    ...(stdoutOmittedBytes === undefined ? {} : { stdoutOmittedBytes }),
    ...(stderrHead === undefined ? {} : { stderrHead: stderrHead.slice(0, 1024) }),
    stderrTail: diagnostics.stderrTail.slice(-1024),
    ...(stderrOmittedBytes === undefined ? {} : { stderrOmittedBytes }),
    truncated: diagnostics.truncated,
    durationMs: diagnostics.durationMs,
    ...(error.parsed === undefined ? {} : { parsed: error.parsed }),
  };
}

/**
 * The saved failure of a settled file effect: its {@link StepError}, and the reason, path and found
 * digest of a {@link FileEffectError}. @internal
 */
export function fileStepError(error: unknown, attempts: number): FileStepError {
  const failure = stepError(error, attempts);
  if (!(error instanceof FileEffectError)) return failure;
  const { reason, path, foundSha256 } = error;
  return { ...failure, reason, path, ...(foundSha256 === undefined ? {} : { foundSha256 }) };
}
