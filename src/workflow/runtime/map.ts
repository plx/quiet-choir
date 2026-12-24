import { jsonValue, digest } from './json.js';
import { validateStepId, displayId, duplicateStepId } from './identity.js';
import {
  CancelledError,
  FanOutError,
  errorMessage,
  type FanOutFailure,
  type FailureOrigins,
  type MapStepError,
} from './fan-out.js';
import { isStopped, type ExecutionScopes, type MapperScope, type ScopeSignals } from './scopes.js';
import type { NameScopes } from './names.js';
import {
  decideSettledMapReplay,
  settledMapRefusalMessage,
  type MapItemScope,
} from './replay-decision.js';
import type { OperationTracker } from './tracking.js';
import { SettledMapChangedError, isMapperOnlyChange } from './run-errors.js';
import {
  failedByDrain,
  failedByRefusal,
  ownedRecords,
  settledCopy,
  settledFailure,
  settledItemOrigin,
  settlesFailure,
  unclaimedItemWork,
  type OwnedRecords,
} from './settled-outcome.js';
import { namesErrorKind, throwOnProblem } from './step-error.js';
import type { JsonValue, Settled, MapOptions, WorkflowContext } from './model.js';
import type { MapComponents, MapItemRecord, MapRecord, RunRecord, StepRecord } from './store.js';

/**
 * Whether an error is a settled map refusal for a change after an item completed, and whether only
 * the mapper changed (which `acceptCodeChange` would accept). Recovery advice reads it instead of
 * the message text. @internal
 */
export function settledMapChange(error: unknown): { readonly mapperOnly: boolean } | undefined {
  return error instanceof SettledMapChangedError
    ? { mapperOnly: isMapperOnlyChange(error) }
    : undefined;
}

/** Owned map execution dependencies; never part of the public workflow API. @internal */
interface MapDependencies {
  readonly isClosed: () => boolean;
  readonly isInEffect: () => boolean;
  readonly launch: <T>(
    id: string,
    work: () => T | PromiseLike<T>,
    /** Call-site effect kind, or null for a map, scope, phase or child operation. */
    effect: string | null,
  ) => Promise<T>;
  readonly scopes: ExecutionScopes;
  readonly names: NameScopes;
  readonly operations: OperationTracker;
  readonly origins: FailureOrigins;
  readonly cwd: string;
  readonly record: RunRecord;
  readonly maps: Record<string, MapRecord>;
  readonly used: Set<string>;
  readonly visitedMaps: Set<string>;
  /**
   * How many invocations of each qualified map prefix this execution of the workflow body has
   * started; it numbers repeated invocations of one map ID, such as loop rounds, for fork reuse.
   */
  readonly mapInvocations: Map<string, number>;
  /** A random value unique to this execution of the workflow body, for the invocation digest. */
  readonly executionNonce: string;
  readonly save: () => Promise<void>;
  /** Whether this resume explicitly accepts code changes; a committed map then accepts a mapper-only change. */
  readonly acceptCodeChange: boolean;
  /** Allocate the next run-wide first-use ordering value, shared with leaf steps. */
  readonly nextSeq: () => number;
  /** The active inline child frame, or null at the root; a new settled journal records it. */
  readonly frame: () => string | null;
  /** Whether an error is this run's own checkpoint failure, not a domain error reusing the class. */
  readonly isCheckpointFailure: (error: unknown) => boolean;
  /**
   * Record a settled-map refusal where it is thrown, so the accepted-replay preflight (#502) or a
   * CLI preview of an accepted resume (#604) finds it even when the body catches it; a no-op in any
   * other run.
   */
  readonly divergence: (error: SettledMapChangedError) => void;
  readonly replayed: (id: string, step: StepRecord) => void;
  readonly replayChild: (id: string) => void;
}

/** Build scoped fan-out with an optional explicit durable item journal. @internal */
export function createMap(dependencies: MapDependencies): WorkflowContext['map'] {
  const {
    isClosed,
    isInEffect,
    launch,
    scopes,
    names,
    operations,
    origins,
    cwd,
    record,
    maps,
    used,
    visitedMaps,
    mapInvocations,
    executionNonce,
    save,
    acceptCodeChange,
    nextSeq,
    frame,
    isCheckpointFailure,
    divergence,
    replayed,
    replayChild,
  } = dependencies;
  function validationError(message: string): Error {
    const error = new Error(message);
    origins.markFatal(error);
    return error;
  }
  function jsonData(items: unknown): JsonValue {
    try {
      return jsonValue(items);
    } catch (error) {
      origins.markFatal(error);
      throw error;
    }
  }
  function map<T, U>(
    id: string,
    items: readonly T[],
    options: MapOptions<T>,
    mapper: (item: T, index: number) => Promise<U>,
  ): Promise<U[] | Settled<U, MapStepError>[]> {
    const parentPath = names.path;
    return launch(
      'map',
      async () => {
        if (typeof id !== 'string')
          throw validationError(
            'Map requires a string ID first: the positional ctx.map(items, concurrency, mapper) form was removed. Use ctx.map(id, items, { concurrency }, mapper).',
          );
        const rawSettings: unknown = options;
        if (rawSettings === null || typeof rawSettings !== 'object')
          throw validationError('Map options must be an object.');
        const settings = rawSettings as MapOptions<T> & {
          readonly onError?: unknown;
          readonly cancelSiblings?: unknown;
        };
        const concurrency = settings.concurrency;
        if (isClosed()) throw validationError('Workflow is closed; await all workflow operations.');
        if (isInEffect())
          throw validationError('Do not nest workflow operations inside a local effect callback.');
        if (!Number.isInteger(concurrency) || concurrency < 1)
          throw validationError('Map concurrency must be a positive integer.');
        if (!Array.isArray(items) || typeof mapper !== 'function')
          throw validationError('Map requires an array and a mapper callback.');
        // Normalize before any journal or identity use. 'settle' is an untyped runtime alias for
        // 'return'; neither enters the fingerprint, so both journal identically (ADR 0008).
        const mode = mapMode(settings.onError);
        if (mode === undefined)
          throw validationError(
            `Map onError must be 'throw' or 'return', not ${describeValue(settings.onError)}. The default drains started mappers after a failure; use cancelSiblings: true to cancel this map's subtree instead.`,
          );
        if (settings.cancelSiblings !== undefined && typeof settings.cancelSiblings !== 'boolean')
          throw validationError('Map cancelSiblings must be a boolean.');
        const cancelSiblings = settings.cancelSiblings === true;
        const { throwOn } = settings;
        const throwOnError = throwOnProblem(throwOn, mode);
        if (throwOnError !== undefined) throw validationError(`Map ${throwOnError}`);
        // Fix scheduling to the items present at call time; later caller edits cannot add work.
        let snapshot: readonly T[] = Array.from<T>(items);
        const policy = cancelSiblings ? 'abort' : 'drain';
        let journalId: string;
        // Named-map items are declared independent; fork prefix reuse reads them (ADR 0006).
        let itemPaths: MapItemScope[];
        let keys: string[];
        try {
          const prefix = names.prefix(id);
          const key = settings.key;
          if (key !== undefined && typeof key !== 'function')
            throw new Error('Map key must be a function.');
          const seen = new Set<string>();
          keys = Array.from<T, string>(snapshot, (item, index) => {
            const value = key === undefined ? String(index) : key(item, index);
            try {
              validateStepId(value, { scope: prefix, leaf: value });
              validateStepId(prefix + value, { scope: prefix, leaf: value });
            } catch (cause) {
              throw new Error(
                `Invalid map key ${typeof value === 'string' ? displayId(value) : String(value)} at index ${String(index)}: ${cause instanceof Error ? cause.message : String(cause)}`,
                { cause },
              );
            }
            if (seen.has(value))
              throw new Error(
                `Duplicate map key ${displayId(value)} (scope ${displayId(prefix)}). Provide a unique key for every item.`,
              );
            seen.add(value);
            return value;
          });
          const items = new Set(keys.map((key) => `${prefix}${key}/`));
          // Names this invocation by this body execution's nonce, its qualified map prefix, its
          // ordinal among the execution's invocations of the prefix and its key set; steps record it
          // (#302). The ordinal tells loop rounds apart within one execution, and the prefix tells
          // apart maps whose slash keys spell the same item prefixes. Ordinals are not stable across
          // executions (concurrent invocations can start in another order, and a skipped settled item
          // or frame does not count the invocations it recorded), so the nonce keeps a digest from
          // matching one recorded by another execution. Steps from different executions of the source
          // are then never siblings, which only blocks more.
          const ordinal = mapInvocations.get(prefix) ?? 0;
          mapInvocations.set(prefix, ordinal + 1);
          const invocation = digest([
            executionNonce,
            prefix,
            String(ordinal),
            ...[...items].sort(),
          ]);
          itemPaths = [...items].map((item) => ({ map: prefix, item, items, invocation }));
          journalId = names.qualify(id);
        } catch (error) {
          origins.markFatal(error);
          throw error;
        }
        // Only this map's controller aborts for cancelSiblings; the parent scope is never cancelled.
        const controller = new AbortController();
        const parent: ScopeSignals = { signal: scopes.signal, running: scopes.running };
        const mapSignal = AbortSignal.any([parent.signal, controller.signal]);
        const mapSignals: ScopeSignals = {
          signal: mapSignal,
          running:
            parent.running === parent.signal
              ? mapSignal
              : AbortSignal.any([parent.running, controller.signal]),
        };
        mapSignal.throwIfAborted();
        // The settled scope flag follows the journal, not cancelSiblings.
        const mapScope = scopes.create(mapSignals, { settled: mode === 'return', throwOn });
        let journal: MapRecord | undefined;
        if (mode === 'return') {
          if (
            settings.version !== undefined &&
            (typeof settings.version !== 'string' || !settings.version.trim())
          )
            throw validationError('Map version must be a nonempty string.');
          const { mapperVersion } = settings;
          if (
            mapperVersion !== undefined &&
            (typeof mapperVersion !== 'string' || !mapperVersion.trim())
          )
            throw validationError('Map mapperVersion must be a nonempty string.');
          if (visitedMaps.has(journalId))
            throw validationError(`Duplicate settled map ID: ${journalId}.`);
          if (record.children?.[journalId])
            throw validationError(`Settled map ${journalId} collides with a recorded child frame.`);
          visitedMaps.add(journalId);
          scopes.map(journalId);
          // Fingerprint, journal, and process one detached JSON copy of the items.
          const data = jsonData(snapshot) as JsonValue[];
          snapshot = data as readonly unknown[] as readonly T[];
          // A library-owned mapper is identified by its constant, any other by its source text.
          const source =
            mapperVersion === undefined
              ? Function.prototype.toString.call(mapper)
              : { version: mapperVersion };
          // The aggregate is unchanged so existing journals keep matching (ADR 0008).
          const fingerprint = digest({
            items: data,
            mapper: source,
            version: settings.version ?? null,
            cwd,
            keys,
          });
          const components: MapComponents = {
            items: digest(data),
            mapper: digest(source),
            version: digest(settings.version ?? null),
            cwd: digest(cwd),
            keys: digest(keys),
          };
          const prior = Object.hasOwn(maps, journalId) ? maps[journalId] : undefined;
          const priorCommitted =
            prior?.status === 'completed' ||
            prior?.items.some((item) => item.status === 'completed') === true;
          // Committed work never moves across a frame boundary. A journal without a frame ran at the
          // root or predates the field; the two cannot be told apart, so it is left as is (#240).
          const owner = frame();
          if (priorCommitted && prior.frame !== undefined && prior.frame !== owner)
            throw validationError(
              `Settled map ${journalId} committed work in child frame ${prior.frame} but is now invoked ${owner === null ? 'at the root' : `in child frame ${owner}`}; a settled map stays in the frame that committed it. Use a new run or an explicit fork.`,
            );
          const decision = decideSettledMapReplay({
            saved: prior && {
              fingerprint: prior.fingerprint,
              components: prior.components,
              committed: priorCommitted,
            },
            fingerprint,
            components,
            acceptCodeChange,
          });
          switch (decision.kind) {
            case 'refuse':
            case 'refuse-legacy': {
              const error = new SettledMapChangedError(
                settledMapRefusalMessage(journalId, decision),
                {
                  mapId: journalId,
                  components: decision.kind === 'refuse' ? decision.changed : [],
                  legacy: decision.kind === 'refuse-legacy',
                },
              );
              origins.markFatal(error);
              divergence(error);
              throw error;
            }
            case 'reset':
              break;
            case 'reuse':
              journal = prior;
              if (journal && decision.backfill) journal.components = components;
              break;
            case 'accept':
              journal = prior;
              if (journal) {
                // Record and apply the acceptance in the same save, so it is never repeated.
                (record.codeChanges ??= []).push({
                  at: new Date().toISOString(),
                  from: journal.fingerprint,
                  to: fingerprint,
                  files: [],
                  components: ['mapper'],
                  map: journalId,
                });
                journal.fingerprint = fingerprint;
                journal.components = components;
              }
              break;
          }
          // A reused journal keeps its first-use order; a new or reset one takes the next seq. The
          // journal records the active frame, which a bound view's map ID need not fall under, and
          // a reused one with nothing committed adopts it: whichever frame commits owns it (#240).
          if (journal && !priorCommitted && (journal.frame ?? null) !== owner) {
            if (owner === null) delete journal.frame;
            else journal.frame = owner;
          }
          journal ??= {
            fingerprint,
            components,
            ...(owner === null ? {} : { frame: owner }),
            seq: nextSeq(),
            status: 'running',
            items: data.map(() => ({ status: 'running', outcome: null, steps: [], maps: [] })),
          };
          journal.launchItems = scopes.items;
          Object.defineProperty(maps, journalId, {
            value: journal,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          await save();
          // A committed failure already cancelled the rest on an earlier run: abort before
          // scheduling, so uncommitted items are journaled as cancelled deterministically.
          const committed = journal.items.find(
            (item) =>
              item.status === 'completed' &&
              item.outcome?.ok === false &&
              item.outcome.error.kind !== 'cancelled',
          )?.outcome;
          if (cancelSiblings && committed?.ok === false)
            controller.abort(
              new CancelledError(committed.error.stepId, new Error(committed.error.message), 'map'),
            );
        }
        const saved = journal;
        // In return mode, cancelSiblings may abort only the map's controller; work still drains
        // and journals until the parent scope itself is cancelled.
        const outer = mode === 'return' ? parent : mapSignals;
        const throwIfStopped = ({ unfinished, refusal }: MapperScope): void => {
          if (isStopped({ ...outer, unfinished })) outer.signal.throwIfAborted();
          // Without a journal, only the body that has ended would see the result.
          if (saved && refusal) throw refusal;
        };
        const results: (U | Settled<U, MapStepError>)[] = new Array<U | Settled<U, MapStepError>>(
          snapshot.length,
        );
        const failures: FanOutFailure[] = [];
        let fatal: { error: unknown } | undefined;
        // What became of a return map's first item failure: saved, or thrown because of throwOn.
        let firstFailure: 'saved' | 'thrown' | undefined;
        let next = 0;
        /** Mark recorded work as visited, and as owned by the current item, without running it. */
        const claim = (owned: Pick<MapItemRecord, 'steps' | 'maps' | 'children'>): void => {
          for (const id of owned.steps) {
            if (used.has(id))
              throw validationError(duplicateStepId(id, names.describe(id)).message);
            used.add(id);
            scopes.step(id);
            const step = record.steps[id];
            if (step) replayed(id, step);
          }
          for (const id of owned.maps) {
            if (visitedMaps.has(id)) throw validationError(`Duplicate settled map ID: ${id}.`);
            visitedMaps.add(id);
            scopes.map(id);
          }
          for (const id of owned.children ?? []) replayChild(id);
        };
        const fail = (index: number, error: unknown, itemScope: MapperScope): void => {
          const origin = origins.find(error);
          failures.push({ index, stepId: origin.stepId, error });
          // An item that a drain stopped, or that asked for more after the body had ended, is no reason
          // to stop a sibling's running session.
          if (
            cancelSiblings &&
            !controller.signal.aborted &&
            !failedByDrain(error, itemScope, origins) &&
            !failedByRefusal(error, itemScope, origins)
          )
            controller.abort(new CancelledError(origin.stepId, error, 'map'));
        };
        await scopes.run(mapScope, () =>
          Promise.all(
            Array.from({ length: Math.min(concurrency, snapshot.length) }, async () => {
              // In a return map, only an item failure that throwOn names is in failures.
              while (fatal === undefined && failures.length === 0) {
                if (next >= snapshot.length) return;
                if (outer.signal.aborted) {
                  mapScope.unfinished = true;
                  break;
                }
                const index = next++;
                const itemScope = scopes.create(mapSignals, {
                  item: itemPaths[index]?.item ?? null,
                });
                await scopes.run(itemScope, () =>
                  names.run(itemPaths[index] ?? parentPath, async () => {
                    const item = saved?.items[index];
                    // What the item owns when it is saved. Its map's own cancellation can keep it
                    // from work that an earlier execution completed, so it claims that work here.
                    const owned = (): OwnedRecords => {
                      const path = itemPaths[index];
                      if (saved && path && controller.signal.aborted)
                        claim(
                          unclaimedItemWork({
                            item: path.item,
                            frame: frame(),
                            record,
                            used,
                            visitedMaps,
                            saved: new Set(
                              saved.items.flatMap(({ status, maps, children = [] }) =>
                                status === 'completed' ? [...maps, ...children] : [],
                              ),
                            ),
                          }),
                        );
                      return ownedRecords(itemScope, record);
                    };
                    try {
                      if (item?.status === 'completed' && item.outcome !== null) {
                        claim(item);
                        results[index] = settledCopy(item.outcome) as Settled<U, MapStepError>;
                        return;
                      }
                      if (saved && item && controller.signal.aborted && !parent.signal.aborted) {
                        // This map's own cancellation came before the item started in this execution.
                        // Zero attempts means never started, so an item with claimed work has one.
                        const records = owned();
                        const { steps, maps: nested, children } = records;
                        const started = steps.length + nested.length + children.length > 0;
                        item.outcome = {
                          ok: false,
                          error: {
                            message: errorMessage(controller.signal.reason),
                            kind: 'cancelled',
                            attempts: started ? 1 : 0,
                            stepId: null,
                          },
                        };
                        item.status = 'completed';
                        Object.assign(item, records);
                        try {
                          await save();
                        } catch (error) {
                          fatal ??= { error };
                          return;
                        }
                        results[index] = structuredClone(item.outcome);
                        return;
                      }
                      let output: U | undefined;
                      let rejected: { error: unknown } | undefined;
                      try {
                        output = await mapper(snapshot[index] as T, index);
                      } catch (error) {
                        rejected = { error };
                      }
                      if (mode === 'throw' && rejected !== undefined)
                        fail(index, rejected.error, itemScope);
                      // Own and drain the mapper's launched descendants before journaling its result.
                      await operations.drain(itemScope);
                      try {
                        operations.assertObserved(itemScope);
                      } catch (error) {
                        origins.markFatal(error);
                        throw error;
                      }
                      if (rejected !== undefined) throw rejected.error;
                      // A valid result resolved after this map's own abort still commits (ADR 0008).
                      throwIfStopped(itemScope);
                      if (saved && item) {
                        item.outcome = { ok: true, value: jsonData(output) };
                        item.status = 'completed';
                        Object.assign(item, owned());
                        await save();
                        results[index] = structuredClone(item.outcome) as Settled<U, MapStepError>;
                      } else results[index] = output as U;
                    } catch (caught) {
                      const error: unknown =
                        mode === 'return' && failedByDrain(caught, itemScope, origins)
                          ? parent.signal.reason
                          : caught;
                      const facts = {
                        parentAborted: parent.running.aborted,
                        // Only this map's own cancelSiblings cancellation becomes item data.
                        ownCancellation: controller.signal.aborted,
                        checkpointFailure: isCheckpointFailure(error),
                        refused: itemScope.refusal !== undefined,
                        origins,
                      };
                      const origin =
                        mode === 'return' && settlesFailure(error, facts)
                          ? settledItemOrigin(error, facts)
                          : null;
                      const settled = origin && {
                        origin,
                        outcome: settledFailure(origin, record),
                      };
                      // With cancelSiblings the first failure cancels the other items, so it decides
                      // for theirs too: once it is saved they all are, and otherwise none is.
                      const thrown =
                        cancelSiblings && firstFailure !== undefined
                          ? firstFailure === 'thrown'
                          : settled && namesErrorKind(throwOn, settled.outcome.error.kind);
                      if (settled && thrown) {
                        firstFailure ??= 'thrown';
                        fail(index, error, itemScope);
                      } else if (saved && item?.status === 'running' && settled) {
                        firstFailure ??= 'saved';
                        item.outcome = settled.outcome;
                        item.status = 'completed';
                        Object.assign(item, owned());
                        try {
                          await save();
                        } catch {
                          fatal ??= { error };
                          return;
                        }
                        results[index] = structuredClone(item.outcome);
                        if (cancelSiblings && !controller.signal.aborted)
                          controller.abort(
                            new CancelledError(settled.origin.stepId, settled.origin.error, 'map'),
                          );
                      } else if (mode === 'return') fatal ??= { error };
                      else if (!failures.some((failure) => failure.index === index))
                        fail(index, error, itemScope);
                    }
                  }),
                );
              }
            }),
          ),
        );
        if (fatal !== undefined) throw fatal.error;
        if (failures.length)
          throw new FanOutError(
            policy,
            failures,
            Array.from({ length: Math.max(0, snapshot.length - next) }, (_, index) => next + index),
          );
        throwIfStopped(mapScope);
        if (saved) {
          saved.status = 'completed';
          await save();
        }
        return results as U[] | Settled<U, MapStepError>[];
      },
      null,
    );
  }

  return map as WorkflowContext['map'];
}

/** Normalize a map's onError, or undefined for an invalid value. */
function mapMode(value: unknown): 'throw' | 'return' | undefined {
  if (value === undefined || value === 'throw') return 'throw';
  if (value === 'return' || value === 'settle') return 'return';
  return undefined;
}

/** Show an invalid option value in a validation message. */
function describeValue(value: unknown): string {
  return typeof value === 'string' ? `'${value}'` : String(value);
}
