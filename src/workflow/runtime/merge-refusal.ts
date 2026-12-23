/**
 * Why a `ctx.merge` was refused, kept beside the error that its refusal site throws (#796). The
 * runner copies it into the settled failure ({@link MergeStepError}). A mark, not an error class:
 * Git's own `ExecError` keeps its class, and so its kind and process diagnostics.
 */
import type { MergeStepError } from './worktree-model.js';

/** The structured fields of a refused merge. @internal */
export type MergeRefusalFields = Pick<
  MergeStepError,
  'conflicts' | 'target' | 'expected' | 'actual'
> &
  Readonly<Required<Pick<MergeStepError, 'reason'>>>;

// The runtime both raises and reads these errors, so its own module instance always holds the mark.
const refusals = new WeakMap<Error, MergeRefusalFields>();

/** Mark `error` as the refusal that `fields` describe, and return it to throw. @internal */
export function refusedMerge<E extends Error>(fields: MergeRefusalFields, error: E): E {
  refusals.set(error, fields);
  return error;
}

/** The structured fields a settled merge adds to its `StepError`; none for another failure. @internal */
export function mergeRefusalFields(error: unknown): Partial<MergeRefusalFields> {
  return (error instanceof Error ? refusals.get(error) : undefined) ?? {};
}
