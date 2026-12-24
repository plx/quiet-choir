/**
 * The settle rules a settled map item and an `onError: 'return'` child frame share, so the two
 * cannot drift (ADR 0007, ADR 0008). {@link failedByStop} is their rule and the run's for a failure
 * that a stop may have caused (ADR 0029).
 */
import {
  CancelledError,
  FanOutError,
  rememberedError,
  type FailureOrigins,
  type MapStepError,
} from './fan-out.js';
import type { JsonValue, Settled } from './model.js';
import type { MapperScope, ScopeState } from './scopes.js';
import { isTerminalStep, type RunRecord } from './record.js';
import { errorKind, stepError } from './step-error.js';

/** Facts the caller gathers about a failure it may settle. @internal */
export interface SettleFacts {
  /** Whether the scope that owns the settled map or frame was cancelled. A drain is no cancellation. */
  readonly parentAborted: boolean;
  /**
   * Whether a cancellation is the settled scope's own (a return map's `cancelSiblings`); only that
   * cancellation becomes settled data. Always false for a child frame.
   */
  readonly ownCancellation: boolean;
  /** Whether the error is this run's own checkpoint failure. */
  readonly checkpointFailure: boolean;
  /** Whether work of the settled scope was refused because the workflow body had ended. */
  readonly refused: boolean;
  /** Fatal authoring, configuration and budget errors never settle. */
  readonly origins: FailureOrigins;
}

/**
 * Whether a failure may become a settled outcome: the owning scope is not cancelled, the failure is
 * not a cancellation (unless it is the settled scope's own), and it is neither this run's checkpoint
 * failure nor a fatal error. After a refusal, a failure that names no step does not settle either: the
 * mapper or the body can have caught the refusal and thrown an error of its own. @internal
 */
export function settlesFailure(error: unknown, facts: SettleFacts): boolean {
  return (
    !facts.parentAborted &&
    (errorKind(error) !== 'cancelled' || facts.ownCancellation) &&
    !facts.checkpointFailure &&
    !facts.origins.isFatal(error) &&
    !(facts.refused && facts.origins.find(error).stepId === null)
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

/**
 * Whether a stop of the run (`RunOptions.signal` or `drainSignal`), and not the run, item or frame
 * itself, may have caused this failure: the stop left work of `scope` out, and the failure is a
 * cancellation or names no step. The body can have caught a refusal and thrown an error of its own.
 * Such a failure is never saved as the outcome; the next execution runs the item or the frame again,
 * or goes on with the run. A map that cancels its items does not stop the run. @internal
 */
export function failedByStop(error: unknown, scope: ScopeState, origins: FailureOrigins): boolean {
  const reason: unknown = scope.signal.reason;
  if (!(reason instanceof CancelledError && reason.scope === 'run')) return false;
  const origin = origins.find(error);
  // An item can wait for an operation that another item started: then only the other is unfinished.
  if (rememberedError(origin) instanceof CancelledError) return true;
  return scope.unfinished && (origin.stepId === null || cancelledOrigin(origin));
}

/**
 * {@link failedByStop} for a drain alone, which is all that a map item needs: after a cancellation no
 * item settles, and the item keeps no error. @internal
 */
export function failedByDrain(error: unknown, scope: ScopeState, origins: FailureOrigins): boolean {
  return !scope.running.aborted && failedByStop(error, scope, origins);
}

/**
 * Whether `scope` failed only because it asked for work after the workflow body had ended: the
 * failure is that refusal, or names no step. No effect failed, so a `cancelSiblings` map lets its
 * other items finish what they run, as at a drain. @internal
 */
export function failedByRefusal(
  error: unknown,
  { refusal }: Pick<MapperScope, 'refusal'>,
  origins: FailureOrigins,
): boolean {
  if (refusal === undefined) return false;
  const origin = origins.find(error);
  return origin.stepId === null || rememberedError(origin) === refusal;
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

/** The leaf, settled map and child frame IDs that a settled outcome owns. @internal */
export interface OwnedRecords {
  readonly steps: string[];
  readonly maps: string[];
  readonly children: string[];
}

/** The leaf, settled map and child frame IDs a settled scope owns, limited to recorded ones. @internal */
export function ownedRecords(scope: MapperScope, record: RunRecord): OwnedRecords {
  return {
    steps: [...scope.steps].filter((id) => Object.hasOwn(record.steps, id)),
    maps: [...scope.maps].filter((id) => Object.hasOwn(record.maps ?? {}, id)),
    children: [...scope.children],
  };
}

/** Facts that say which item recorded some work, and whether something claimed it already. @internal */
export interface ItemClaimFacts {
  /** The item's ID prefix, such as `review/3/`. */
  readonly item: string;
  /** The child frame that runs the map, or null at the root. */
  readonly frame: string | null;
  readonly record: RunRecord;
  /** The step and child frame IDs this execution visited. */
  readonly used: ReadonlySet<string>;
  /** The settled map IDs this execution visited. */
  readonly visitedMaps: ReadonlySet<string>;
  /** The map and child frame IDs of the map's saved items, which a key with `/` puts under `item`. */
  readonly saved: ReadonlySet<string>;
}

/**
 * The terminal work that earlier executions recorded inside one map item and nothing claimed yet. An
 * item that its map cancels does not reach that work again, so its saved outcome must claim it, or
 * the skipped-work check refuses the run on every resume (#919). Unfinished work needs no claim: a
 * completed run marks it superseded.
 *
 * Work records the items that launched it (`launchItems`; `mapItems` when a step has only that), so an
 * item finds its own exactly. Maps and child frames saved before schema revision 35 have no items.
 * They are found by the item's ID prefix, or by the steps inside a child frame whose long ID was
 * hashed (ADR 0008, the #919 amendment). @internal
 */
export function unclaimedItemWork(facts: ItemClaimFacts): OwnedRecords {
  const { item, frame, record, used, visitedMaps, saved } = facts;
  const children = record.children ?? {};
  const steps = Object.entries(record.steps).filter(
    ([, step]) =>
      step.launchItems?.includes(item) ?? step.mapItems?.some((scope) => scope.item === item),
  );
  // Only for maps and frames without `launchItems`.
  const frames = new Set<string>();
  for (const [, step] of steps)
    // A frame that this execution entered again counts too: it may hold a map that it did not reach.
    for (
      let id = step.frame;
      id != null && id !== frame && !frames.has(id);
      id = children[id]?.parent
    )
      frames.add(id);
  for (const id of Object.keys(children)) if (id.startsWith(item)) frames.add(id);
  return {
    steps: steps.filter(([id, step]) => !used.has(id) && isTerminalStep(step)).map(([id]) => id),
    maps: Object.entries(record.maps ?? {})
      .filter(
        ([id, map]) =>
          !visitedMaps.has(id) &&
          !saved.has(id) &&
          (map.launchItems?.includes(item) ??
            (id.startsWith(item) || (map.frame !== undefined && frames.has(map.frame)))) &&
          (map.status === 'completed' || map.items.some((entry) => entry.status === 'completed')),
      )
      .map(([id]) => id),
    children: Object.entries(children)
      .filter(
        ([id, child]) =>
          (child.launchItems?.includes(item) ?? frames.has(id)) &&
          !used.has(id) &&
          !saved.has(id) &&
          (child.status === 'completed' || child.settled !== undefined),
      )
      .map(([id]) => id),
  };
}
