/**
 * The settle rules a settled map item and an `onError: 'return'` child frame share, so the two
 * cannot drift (ADR 0007, ADR 0008).
 */
import { FanOutError, rememberedError, type FailureOrigins, type MapStepError } from './fan-out.js';
import type { JsonValue, Settled } from './model.js';
import type { MapperScope } from './scopes.js';
import type { RunRecord } from './record.js';
import { errorKind, stepError } from './step-error.js';

/** Facts the caller gathers about a failure it may settle. @internal */
export interface SettleFacts {
  /** Whether the scope that owns the settled map or frame was cancelled. */
  readonly parentAborted: boolean;
  /**
   * Whether a cancellation is the settled scope's own (a return map's `cancelSiblings`); only that
   * cancellation becomes settled data. Always false for a child frame.
   */
  readonly ownCancellation: boolean;
  /** Whether the error is this run's own checkpoint failure. */
  readonly checkpointFailure: boolean;
  /** Fatal authoring, configuration and budget errors never settle. */
  readonly origins: FailureOrigins;
}

/**
 * Whether a failure may become a settled outcome: the owning scope is not cancelled, the failure is
 * not a cancellation (unless it is the settled scope's own), and it is neither this run's checkpoint
 * failure nor a fatal error. @internal
 */
export function settlesFailure(error: unknown, facts: SettleFacts): boolean {
  return (
    !facts.parentAborted &&
    (errorKind(error) !== 'cancelled' || facts.ownCancellation) &&
    !facts.checkpointFailure &&
    !facts.origins.isFatal(error)
  );
}

/**
 * Whether a {@link FailureOrigins.find} origin is a cancellation: its reported error, or the
 * remembered error a mapper wrapped, classifies as `cancelled`. A nested map's failure resolves to
 * its leaf, so a leaf cancellation behind a fan-out is caught here even when the fan-out itself is
 * not one. @internal
 */
export function cancelledOrigin(origin: {
  readonly error: unknown;
  readonly remembered?: unknown;
}): boolean {
  return (
    errorKind(origin.error) === 'cancelled' || errorKind(rememberedError(origin)) === 'cancelled'
  );
}

/** The origin a settled failure is saved with. @internal */
interface SettledOrigin {
  readonly error: unknown;
  readonly remembered?: unknown;
  readonly stepId: string | null;
}

/**
 * The origin that a failed item of a settled map is saved with, once {@link settlesFailure} accepted
 * its error, or null when the item must reject after all. A saved kind `cancelled` means that the map
 * itself stopped the item, so without the map's own cancellation it is never saved. An `AbortError`
 * that a step callback threw rejects the item when a nested map reports it, as it does without that
 * map and in a settled child frame. When the mapper wrapped it in an error of its own, that error is
 * the item's failure. @internal
 */
export function settledItemOrigin(
  error: unknown,
  { origins, ownCancellation }: Pick<SettleFacts, 'origins' | 'ownCancellation'>,
): SettledOrigin | null {
  // A cancelled leaf keeps its own step: the cause chain leads to the initiating failure, which must
  // not be attributed to this item.
  if (errorKind(error) === 'cancelled') return { error, stepId: origins.exact(error) };
  const origin = origins.find(error);
  if (ownCancellation || errorKind(origin.error) !== 'cancelled') return origin;
  return error instanceof FanOutError
    ? null
    : { error, remembered: origin.error, stepId: origin.stepId };
}

/**
 * A settled failure attributed to its originating effect, with that effect's started attempts (one
 * for a body error without an effect) and its kind, as `rootCause` reports it. When a nested map's
 * mapper wrapped the effect's error, only the message is the wrapper's. @internal
 */
export function settledFailure(
  origin: SettledOrigin,
  record: RunRecord,
): { ok: false; error: MapStepError } {
  const failure = stepError(
    origin.error,
    origin.stepId === null ? 1 : (record.steps[origin.stepId]?.attempts ?? 1),
  );
  const kind = errorKind(rememberedError(origin));
  return {
    ok: false,
    error: {
      ...failure,
      // A wrapped AbortError keeps the wrapper's kind: `cancelled` in a `cancelSiblings` map means
      // that the map stopped the item, so a resume would not see that this item failed.
      kind: kind === 'cancelled' ? failure.kind : kind,
      stepId: origin.stepId,
    },
  };
}

/**
 * A copy of a saved outcome for the workflow body, with the keys in the order that the first run
 * returned them. A record read from its snapshot has that order already; one read from the journal,
 * after a killed process, has sorted keys. @internal
 */
export function settledCopy(
  outcome: Settled<JsonValue, MapStepError>,
): Settled<JsonValue, MapStepError> {
  if (outcome.ok) return { ok: true, value: structuredClone(outcome.value) };
  const { message, kind, attempts, stepId } = outcome.error;
  return { ok: false, error: { message, kind, attempts, stepId } };
}

/** The leaf, settled map and child frame IDs a settled scope owns, limited to recorded ones. @internal */
export function ownedRecords(
  scope: MapperScope,
  record: RunRecord,
): { steps: string[]; maps: string[]; children: string[] } {
  return {
    steps: [...scope.steps].filter((id) => Object.hasOwn(record.steps, id)),
    maps: [...scope.maps].filter((id) => Object.hasOwn(record.maps ?? {}, id)),
    children: [...scope.children],
  };
}
