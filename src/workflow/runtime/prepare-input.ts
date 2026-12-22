import { z } from 'zod';

import { canonicalInput, digest, jsonValue } from './json.js';
import type { JsonValue } from './model.js';
import { RunRefusedError, WorkflowInputError } from './run-errors.js';

/** Why a saved input could not be restored: it no longer validates, or parsing it changes it. @internal */
export type RestoreFailure = 'invalid' | 'changed';

/**
 * A run's input after its one parse, or why there is none. `supplied` input came from the caller and
 * is parsed as new data; `restored` input is a checkpoint's durable value, already parsed once, that
 * the caller left out. No failure holds the raw input. @internal
 */
export type InputPreparation<TInput> =
  | {
      readonly ok: true;
      readonly origin: 'supplied' | 'restored';
      /** The canonical durable value: what the checkpoint stores, and what run gates compare. */
      readonly saved: JsonValue;
      /** The body's own copy: schema field order (record keys sorted), without undefined members. */
      readonly body: TInput;
    }
  | {
      readonly ok: false;
      readonly origin: 'supplied';
      /** The schema rejected it, or its parsed value is not JSON. */
      readonly reason: 'invalid' | 'not-json';
      readonly error: unknown;
    }
  | {
      readonly ok: false;
      readonly origin: 'restored';
      readonly reason: RestoreFailure;
      readonly error?: unknown;
    };

/** Type a validator rejection, keeping its issues as plain data; any other error passes through. */
function inputError(cause: unknown): unknown {
  if (!(cause instanceof z.ZodError)) return cause;
  let details: JsonValue;
  try {
    details = jsonValue(cause.issues);
  } catch {
    details = cause.issues.map((issue) => ({
      code: issue.code,
      message: issue.message,
      path: issue.path.map((part) => (typeof part === 'symbol' ? String(part) : part)),
    }));
  }
  return new WorkflowInputError(details, cause);
}

/**
 * The single place a workflow's input is parsed, for execution and for `checkResume` (ADR 0017).
 * `supplied` is the caller's input; undefined means it was left out. `source` is the checkpoint a
 * resume or fork would inherit input from.
 *
 * Supplied input, and a fresh run's missing input, is new data: its canonical copy is parsed once
 * and whatever the schema returns is the input. An omitted input with a source is restored: a copy
 * of the saved value is parsed again, because the schema may have changed since, and must come back
 * unchanged. The saved value was already parsed, so a schema that changes it (a non-idempotent
 * overwrite, or an edit that adds a default or drops a field) would give the body a value nobody
 * supplied. The caller compares a supplied value with the checkpoint; a restored one is equal.
 * @internal
 */
export function prepareInput<TInput>(
  schema: z.ZodType<TInput>,
  supplied: unknown,
  source: { readonly input: JsonValue } | undefined,
): InputPreparation<TInput> {
  const restoring = supplied === undefined && source !== undefined;
  const origin = restoring ? 'restored' : 'supplied';
  let parsed: TInput;
  try {
    // A copy, so a schema that edits its argument in place cannot reach the loaded record.
    parsed = schema.parse(restoring ? jsonValue(source.input) : canonicalInput(supplied));
  } catch (cause) {
    const failure = { ok: false, reason: 'invalid', error: inputError(cause) } as const;
    return restoring ? { ...failure, origin: 'restored' } : { ...failure, origin: 'supplied' };
  }
  try {
    const saved = jsonValue(parsed, 'Workflow input');
    if (restoring && digest(saved) !== digest(source.input))
      return { ok: false, origin: 'restored', reason: 'changed' };
    const body = jsonValue(parsed, 'Workflow input', { canonical: false }) as TInput;
    return { ok: true, origin, saved, body };
  } catch (error) {
    // The saved value was JSON, so a result that is not JSON is a changed one.
    return restoring
      ? { ok: false, origin: 'restored', reason: 'changed', error }
      : { ok: false, origin: 'supplied', reason: 'not-json', error };
  }
}

/**
 * Whether the input of a resume or fork of `source` cannot be left out, because `schema` does not
 * restore the saved one. Refusals of a run whose input was supplied use it, so that a command they
 * print repeats `--input` exactly when it would otherwise be refused. @internal
 */
export function savedInputUnrestorable(
  schema: z.ZodType,
  source: { readonly input: JsonValue },
): boolean {
  return !prepareInput(schema, undefined, source).ok;
}

/** Explain a failed restoration without naming any part of the value. @internal */
export function restoreFailureMessage(runId: string, reason: RestoreFailure): string {
  return `The saved input of run ${runId} cannot be restored: ${
    reason === 'invalid'
      ? 'it does not validate against the current input schema'
      : 'the current input schema parses it to a different value'
  }.`;
}

/**
 * The rejection for a fork that omits its input when the source's saved input cannot be restored.
 * It keeps the public codes a fork already had for its input: `usage.input_schema` with the
 * validation issues (in the message too, since text output prints no details) when the value no
 * longer validates, otherwise `run.input_changed`. @internal
 */
export function forkInputError(
  runId: string,
  source: { readonly runId: string; readonly stateDir: string },
  failure: { readonly reason: RestoreFailure; readonly error?: unknown },
): Error {
  const cause = failure.error instanceof WorkflowInputError ? failure.error.cause : undefined;
  const issues =
    cause instanceof z.ZodError
      ? ` ${cause.issues.map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`).join('; ')}.`
      : '';
  const message = `${restoreFailureMessage(source.runId, failure.reason)}${issues} No fork was created. Supply an input with RunOptions.input, or with --input JSON beside --fork-from ${source.runId}: the original input, or a new one.`;
  if (failure.error instanceof WorkflowInputError)
    return new WorkflowInputError(failure.error.details, failure.error.cause, message);
  return new RunRefusedError(
    'run.input_changed',
    runId,
    message,
    { reason: 'input_not_restorable', forkFrom: { ...source } },
    failure.error === undefined ? undefined : { cause: failure.error },
  );
}
