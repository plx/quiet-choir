/**
 * Team-free control flow over durable effects: {@link untilDry} repeats a discovery round until it
 * stops finding anything new, {@link untilApproved} reviews and revises a typed draft until a review
 * approves it, {@link waves} runs items in dependency order as settled maps, and {@link each} is a
 * settled fan-out that splits results into done and failed items.
 *
 * Each helper takes a required `id` and records its effects under it, and runs the caller's
 * callbacks inside deterministic scopes, so a resume replays the same steps. {@link waves} and
 * {@link each} pass the caller's function itself to `ctx.map` as the mapper, so the settled map's
 * fingerprint covers that function's source; their items must be plain lossless JSON. As in
 * `std.patterns`, an item that fails with a kind in `std.patterns.throwOn` is no failed item: it
 * fails the run, and a resume runs it again.
 *
 * ```ts
 * import * as std from 'quiet-choir/std';
 *
 * const hunt = await std.flow.untilDry(ctx, {
 *   id: 'hunt',
 *   rounds: 4,
 *   key: std.data.findingKey,
 *   round: async (n, known) => {
 *     const report = await ctx.roster.Finder.value('find', {
 *       prompt: `Find bugs not in this list:\n${std.exec.json(known)}`,
 *       schema: std.types.Findings,
 *     });
 *     return { found: report.findings };
 *   },
 * });
 * ```
 *
 * @module
 */
import type { MapStepError, Settled, StepError, WorkflowContext } from '../index.js';
import { fresh, topoWaves, uniqueKeys, type Health } from './data.js';
import { DEFAULT_CONCURRENCY, positiveInt, throwOn } from './pattern-kit.js';

/** What one {@link untilDry} round reports. */
export interface UntilDryRound<T> {
  /** The items the round found; items already known are dropped by key. */
  readonly found: readonly T[];
  /**
   * How many of the round's sources failed (for example settled agent calls that returned an
   * error). A round with failures is never dry and restarts the count of consecutive dry rounds.
   * Defaults to 0.
   */
  readonly failed?: number | undefined;
}

/**
 * Options of {@link untilDry}. `T` is the item type, inferred from what `round` returns; `K` is
 * the type `key` reads, which may be wider (such as `std.data.findingKey`, which reads only a file
 * and a title), and defaults to `T`.
 */
export interface UntilDryOptions<T, K = T> {
  /** The scope for every step the rounds record. */
  readonly id: string;
  /** The most rounds to run, a positive integer. */
  readonly rounds: number;
  /** How many consecutive dry rounds end the loop, a positive integer; defaults to 2. */
  readonly patience?: number | undefined;
  /**
   * An item's identity for deduplication across rounds, such as `std.data.findingKey`. Its
   * parameter type does not narrow the item type: that comes from what `round` returns.
   */
  readonly key: (item: K) => string;
  /**
   * Run round `n` (from 0) given everything found so far, typed as `key` reads it; it runs under
   * the scope `<id>/round/<n>`, so fixed leaves inside it are unique per round.
   */
  readonly round: (n: number, known: readonly K[]) => Promise<UntilDryRound<T>>;
}

/** Result of {@link untilDry}. */
export interface UntilDryResult<T> {
  /** Every distinct item found, in discovery order (the first occurrence of each key). */
  readonly found: T[];
  /** How many rounds ran. */
  readonly rounds: number;
  /** How many rounds found nothing new without a failure. */
  readonly dryRounds: number;
  /** How many rounds reported a failure. */
  readonly failedRounds: number;
  /** Why the loop stopped: `'dry'` after `patience` dry rounds in a row, else `'round-limit'`. */
  readonly ended: 'dry' | 'round-limit';
}

/**
 * Repeat a discovery round until it runs dry. Round `n` runs `options.round(n, known)` under
 * `ctx.scope(id)` and then `ctx.scope(ctx.id('round', n))`, so its effects record as
 * `<id>/round/<n>/<leaf>`. The round's items are deduplicated by `key` against everything seen in
 * earlier rounds (and within the round); a round is dry when it adds nothing and reports no
 * failure, so a failed source never ends the loop early. The loop stops after `patience`
 * consecutive dry rounds or after `rounds` rounds, whichever comes first.
 *
 * The loop decides only from the rounds' results, so when every round is built from durable
 * effects a resume replays the same rounds without new calls.
 *
 * @typeParam T - The item type, inferred from what `round` returns, so a `key` that reads only some
 * members (such as `std.data.findingKey`) keeps the full item type in the result.
 * @typeParam K - The type `key` reads and `round` sees earlier items as; defaults to `T`.
 * @param ctx - The workflow context.
 * @param options - The scope, the round limit, the patience, the key and the round callback.
 * @returns The distinct items found, round counts and why the loop stopped.
 * @throws TypeError - When `rounds` or `patience` is not a positive integer, or a round returns no
 * `found` array or an invalid `failed` count.
 */
export async function untilDry<T extends K, K = T>(
  ctx: WorkflowContext,
  options: UntilDryOptions<T, K>,
): Promise<UntilDryResult<T>> {
  const rounds = positiveInt('rounds', options.rounds);
  const patience = positiveInt('patience', options.patience ?? 2);
  const { key, round } = options;
  return ctx.scope(options.id, async () => {
    const seen = new Set<string>();
    const found: T[] = [];
    let ran = 0;
    let dryRounds = 0;
    let failedRounds = 0;
    let streak = 0;
    while (ran < rounds && streak < patience) {
      const n = ran;
      const known = found.slice();
      const result = await ctx.scope(ctx.id('round', n), () => round(n, known));
      if (!Array.isArray(result.found))
        throw new TypeError(`untilDry round ${String(n)} must return { found: [...] }.`);
      const failed = result.failed ?? 0;
      if (!Number.isSafeInteger(failed) || failed < 0) {
        throw new TypeError(
          `untilDry round ${String(n)} returned failed: ${String(failed)}; expected a nonnegative integer.`,
        );
      }
      ran += 1;
      const added = fresh<T>(result.found, seen, key);
      for (const item of added) found.push(item);
      if (failed > 0) {
        failedRounds += 1;
        streak = 0;
      } else if (added.length === 0) {
        dryRounds += 1;
        streak += 1;
      } else {
        streak = 0;
      }
    }
    return {
      found,
      rounds: ran,
      dryRounds,
      failedRounds,
      ended: streak >= patience ? 'dry' : 'round-limit',
    };
  });
}

/**
 * Options of {@link untilApproved}. `D` is the draft type, inferred from `draft`; `V` is the verdict
 * type, inferred from what `review` returns.
 */
export interface UntilApprovedOptions<D, V> {
  /** The scope for every step the rounds record. */
  readonly id: string;
  /** The draft to review first: text, a document object, a task graph or any other value. */
  readonly draft: D;
  /** The most reviews, a positive integer. A revision follows every rejection except the last. */
  readonly rounds: number;
  /**
   * Review `draft` in round `n` (from 0), under the scope `<id>/round/<n>`. Return what a call with
   * `onError: 'return'` gives, or `{ ok: true, value: verdict }` for a verdict your code puts
   * together. The reply schema may be built from `draft`.
   */
  readonly review: (draft: D, n: number) => Promise<Settled<V>>;
  /**
   * Whether `verdict` accepts `draft`. It runs again on every replay, so decide from the arguments
   * alone.
   */
  readonly approved: (verdict: V, draft: D) => boolean;
  /**
   * Revise a rejected `draft`, under the same scope as its review, so give the two different step
   * IDs. The next draft may be a reply, or `draft` with a patch your code applies.
   */
  readonly revise: (draft: D, verdict: V, n: number) => Promise<Settled<D>>;
}

/** The review or revision that ended an {@link untilApproved} loop by failing. */
export interface UntilApprovedFailure {
  /** The callback that returned the failure. */
  readonly stage: 'review' | 'revise';
  /** The round it failed in, from 0. */
  readonly round: number;
  /** The settled failure the callback returned. */
  readonly error: StepError;
}

/** Result of {@link untilApproved}. */
export interface UntilApprovedResult<D, V> {
  /** Whether a review approved `draft`. */
  readonly approved: boolean;
  /** The approved draft, or the latest one: the last reviewed draft unless its review failed. */
  readonly draft: D;
  /** How many rounds ran. */
  readonly rounds: number;
  /**
   * The verdict of every review that answered, in round order. The last one is about `draft` unless
   * the review of `draft` failed.
   */
  readonly verdicts: V[];
  /** The failure that ended the loop, or null. */
  readonly failure: UntilApprovedFailure | null;
  /** `'degraded'` when a failure ended the loop, else `'complete'`, approved or not. */
  readonly status: Health;
}

/**
 * Review a draft and revise it after each rejection, until a review approves it or the rounds run
 * out. Round `n` runs under `ctx.scope(id)` and then `ctx.scope(ctx.id('round', n))`, so its effects
 * record as `<id>/round/<n>/<leaf>`. The last round is never followed by a revision nobody reviews,
 * so running out returns the last reviewed draft and its verdict as data.
 *
 * The callbacks make the calls, so the draft and the verdict have any type, and a revision may ask
 * an agent, run a map or apply a patch in code. A callback returns a settled result: a failure ends
 * the loop and is returned in `failure`. It was journaled by the call that made it, so a resume
 * replays it without a retry. To go on after a failed review, count the failure in your verdict and
 * return `ok: true`. A callback that throws rejects the run, and a resume tries that call again.
 *
 * `std.patterns.critiqueRevise` is this loop for a text draft, with prompts, a critique schema and a
 * team.
 *
 * @typeParam D - The draft type.
 * @typeParam V - The verdict type.
 * @param ctx - The workflow context.
 * @param options - The scope, the first draft, the round limit and the three callbacks.
 * @returns Whether a draft was approved, that draft or the latest one, every verdict and the failure
 * that ended the loop, if one did.
 * @throws TypeError - Before any effect, when `rounds` is not a positive integer.
 */
export async function untilApproved<D, V>(
  ctx: WorkflowContext,
  options: UntilApprovedOptions<D, V>,
): Promise<UntilApprovedResult<D, V>> {
  const rounds = positiveInt('rounds', options.rounds);
  const { review, approved, revise } = options;
  return ctx.scope(options.id, async () => {
    const verdicts: V[] = [];
    let draft = options.draft;
    /** Run round `n`; returns the loop's result when the round ends it. */
    const run = async (n: number): Promise<UntilApprovedResult<D, V> | null> => {
      const end = (
        accepted: boolean,
        failure: UntilApprovedFailure | null = null,
      ): UntilApprovedResult<D, V> => ({
        approved: accepted,
        draft,
        rounds: n + 1,
        verdicts,
        failure,
        status: failure === null ? 'complete' : 'degraded',
      });
      const reviewed = await review(draft, n);
      if (!reviewed.ok) return end(false, { stage: 'review', round: n, error: reviewed.error });
      const verdict = reviewed.value;
      verdicts.push(verdict);
      if (approved(verdict, draft)) return end(true);
      if (n + 1 === rounds) return end(false);
      const revised = await revise(draft, verdict, n);
      if (!revised.ok) return end(false, { stage: 'revise', round: n, error: revised.error });
      draft = revised.value;
      return null;
    };
    for (let n = 0; ; n++) {
      const result = await ctx.scope(ctx.id('round', n), () => run(n));
      if (result !== null) return result;
    }
  });
}

/** Options of {@link waves}. */
export interface WavesOptions<T, U> {
  /** The scope for every wave's settled map. */
  readonly id: string;
  /** The items; each must be plain lossless JSON, since it is a settled map item. */
  readonly items: readonly T[];
  /**
   * An item's unique key, which `dependsOn` refers to. Its map key is `std.data.uniqueKeys` of it:
   * the key itself when it is a clean `ctx.id` segment.
   */
  readonly key: (item: T) => string;
  /** The keys of the items that must succeed before this item runs. */
  readonly dependsOn: (item: T) => readonly string[];
  /** Each wave's mapper bound; defaults to 4. */
  readonly concurrency?: number | undefined;
  /**
   * A revision for dependencies the items, keys and `run` source do not show, such as the
   * configuration of an agent `run` calls: a completed item is reused after a role changes, so
   * change `version` when you change the agent.
   */
  readonly version?: string | undefined;
  /**
   * Run one item; passed to `ctx.map` as the mapper itself, so its source is fingerprinted. Its
   * `index` is the item's position among the items its wave runs, not in `items`.
   */
  readonly run: (item: T, index: number) => Promise<U>;
}

/** One item's outcome in {@link waves}. */
export interface WaveItem<T, U> {
  /** The item's key, as `key` returned it. */
  readonly key: string;
  /** The item. */
  readonly item: T;
  /** `'done'` or `'failed'` after running, or `'skipped'` when a dependency did not succeed. */
  readonly status: 'done' | 'failed' | 'skipped';
  /** The value `run` returned, or null unless `status` is `'done'`. */
  readonly value: U | null;
  /** The settled failure, or null unless `status` is `'failed'`. */
  readonly error: MapStepError | null;
}

/** Result of {@link waves}. */
export interface WavesResult<T, U> {
  /** Every item's outcome, in input order. */
  readonly results: WaveItem<T, U>[];
  /** The planned waves as item keys, in run order; skipped items stay in their wave. */
  readonly waves: string[][];
  /** `'complete'` when every item is done, else `'degraded'`. */
  readonly status: Health;
}

/**
 * Run items in dependency waves. The waves are planned with `std.data.topoWaves` before anything
 * runs; wave `n` is the settled map `ctx.map(ctx.id('wave', n), ...)` under `ctx.scope(id)`,
 * keyed by item key, so an item's effects record as `<id>/wave/<n>/<key>/<leaf>`. An item runs
 * only when all of its dependencies are done: a dependent of a failed or skipped item is skipped
 * without running, and a wave with nothing left to run records no map. Failures are journaled by
 * the settled maps, so a resume skips the same items again. A failure of a kind in
 * `std.patterns.throwOn` is not journaled: it throws, and a resume runs the item again.
 *
 * @typeParam T - The item type.
 * @typeParam U - The value `run` returns.
 * @param ctx - The workflow context.
 * @param options - The scope, the items with their keys and dependencies, and the runner.
 * @returns Every item's outcome, the planned waves and the overall status.
 * @throws Error - Before any effect, `Invalid dependencies: ...` for duplicate keys, unknown
 * dependencies or a cycle, and a `TypeError` for an invalid `concurrency`.
 */
export async function waves<T, U>(
  ctx: WorkflowContext,
  options: WavesOptions<T, U>,
): Promise<WavesResult<T, U>> {
  const concurrency = positiveInt('concurrency', options.concurrency ?? DEFAULT_CONCURRENCY);
  const { version, run } = options;
  const nodes = options.items.map((item, index) => ({
    item,
    index,
    key: options.key(item),
    deps: options.dependsOn(item).slice(),
  }));
  const planned = topoWaves(
    nodes,
    (node) => node.key,
    (node) => node.deps,
  );
  const mapKeys = uniqueKeys(nodes.map((node) => node.key));
  return ctx.scope(options.id, async () => {
    const state = new Map<string, WaveItem<T, U>['status']>();
    const outcomes = new Map<number, WaveItem<T, U>>();
    for (const [n, wave] of planned.entries()) {
      const runnable = [];
      for (const node of wave) {
        if (node.deps.every((dep) => state.get(dep) === 'done')) {
          runnable.push(node);
        } else {
          state.set(node.key, 'skipped');
          outcomes.set(node.index, {
            key: node.key,
            item: node.item,
            status: 'skipped',
            value: null,
            error: null,
          });
        }
      }
      if (runnable.length === 0) continue;
      const keys = runnable.map((node) => mapKeys[node.index] ?? String(node.index));
      const settled = await ctx.map(
        ctx.id('wave', n),
        runnable.map((node) => node.item),
        {
          concurrency,
          key: (_item, index) => keys[index] ?? String(index),
          onError: 'return',
          throwOn,
          version,
        },
        run,
      );
      for (const [position, node] of runnable.entries()) {
        const result = settled[position];
        if (result === undefined) throw new Error(`Missing settled result for ${node.key}.`);
        const outcome: WaveItem<T, U> = result.ok
          ? { key: node.key, item: node.item, status: 'done', value: result.value, error: null }
          : { key: node.key, item: node.item, status: 'failed', value: null, error: result.error };
        state.set(node.key, outcome.status);
        outcomes.set(node.index, outcome);
      }
    }
    const results = nodes.map((node) => {
      const outcome = outcomes.get(node.index);
      if (outcome === undefined) throw new Error(`Missing wave outcome for ${node.key}.`);
      return outcome;
    });
    return {
      results,
      waves: planned.map((wave) => wave.map((node) => node.key)),
      status: results.every((result) => result.status === 'done') ? 'complete' : 'degraded',
    };
  });
}

/** Options of {@link each}. */
export interface EachOptions<T> {
  /**
   * An item's label; the map key is `std.data.uniqueKeys` of the labels, so arbitrary or repeated
   * labels become distinct clean segments (clean unique labels stay as they are). Omitted, the key
   * is the item's index.
   */
  readonly key?: ((item: T, index: number) => string) | undefined;
  /** The mapper bound; defaults to 4. */
  readonly concurrency?: number | undefined;
  /**
   * A revision for dependencies the items, keys and mapper source do not show, such as the
   * configuration of an agent the mapper calls: a completed item is reused after a role changes,
   * so change `version` when you change the agent.
   */
  readonly version?: string | undefined;
}

/** A successful item of {@link each}. */
export interface EachDone<T, U> {
  /** The item's map key. */
  readonly key: string;
  /** The item. */
  readonly item: T;
  /** The item's position in the input. */
  readonly index: number;
  /** The mapper's value. */
  readonly value: U;
}

/** A failed item of {@link each}. */
export interface EachFailure<T> {
  /** The item's map key. */
  readonly key: string;
  /** The item. */
  readonly item: T;
  /** The item's position in the input. */
  readonly index: number;
  /** The settled failure, replayed on resume without running the item again. */
  readonly error: MapStepError;
}

/** Result of {@link each}. */
export interface EachResult<T, U> {
  /** The successful items, in input order. */
  readonly done: EachDone<T, U>[];
  /** The failed items, in input order. */
  readonly failed: EachFailure<T>[];
  /** `'complete'` when nothing failed, else `'degraded'`. */
  readonly status: Health;
}

/**
 * A settled fan-out: `ctx.map(id, items, { ...options, onError: 'return', throwOn }, mapper)` with
 * the caller's `mapper` passed as is (so its source is fingerprinted) and the results split into
 * done and failed items. Item `i` records under `<id>/<key>/`, where the key is the index or, with
 * `key`, the item's unique ID-safe label. Each item's whole outcome is journaled, so a resume
 * neither reruns a done item nor retries a failed one. `throwOn` is `std.patterns.throwOn`: a
 * failure of those kinds throws, and a resume runs the item again.
 *
 * @typeParam T - The item type; items must be plain lossless JSON.
 * @typeParam U - The mapper's value.
 * @param ctx - The workflow context.
 * @param id - The map ID, unique among settled maps in the current scope.
 * @param items - The items.
 * @param options - Optional `key`, `concurrency` (default 4) and `version`.
 * @param mapper - The per-item body.
 * @returns The done and failed items and the status.
 * @throws TypeError - When `concurrency` is not a positive integer.
 */
export async function each<T, U>(
  ctx: WorkflowContext,
  id: string,
  items: readonly T[],
  options: EachOptions<T>,
  mapper: (item: T, index: number) => Promise<U>,
): Promise<EachResult<T, U>> {
  const concurrency = positiveInt('concurrency', options.concurrency ?? DEFAULT_CONCURRENCY);
  const snapshot = items.slice();
  const label = options.key;
  const keys =
    label === undefined
      ? snapshot.map((_item, index) => String(index))
      : uniqueKeys(snapshot.map((item, index) => label(item, index)));
  const settled = await ctx.map(
    id,
    snapshot,
    {
      concurrency,
      key: label === undefined ? undefined : (_item, index) => keys[index] ?? String(index),
      onError: 'return',
      throwOn,
      version: options.version,
    },
    mapper,
  );
  const done: EachDone<T, U>[] = [];
  const failed: EachFailure<T>[] = [];
  for (const [index, item] of snapshot.entries()) {
    const result = settled[index];
    const key = keys[index] ?? String(index);
    if (result === undefined) throw new Error(`Missing settled result for ${key}.`);
    if (result.ok) done.push({ key, item, index, value: result.value });
    else failed.push({ key, item, index, error: result.error });
  }
  return { done, failed, status: failed.length === 0 ? 'complete' : 'degraded' };
}
