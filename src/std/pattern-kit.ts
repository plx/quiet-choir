/**
 * Shared plumbing for the std pattern modules (`panels`, `revise`, `select`, `aggregate`, `gates`,
 * `investigate`, `edits`) and `flow`. Only {@link CallDefaults} and {@link throwOn} are public,
 * re-exported from `std.patterns`; the other exports are helpers those modules import directly, so
 * they agree on defaults, option validation, settled-map keys, what settled-map records carry, which
 * failures are never tolerated and how result schemas count.
 *
 * ```ts
 * import { keyed, placement, positiveInt, settledMap } from './pattern-kit.js';
 *
 * const seats = positiveInt('seats', options.seats ?? 3);
 * const records = keyed(options.items, options.key).map(({ key, item }) => ({
 *   key,
 *   prompt: std.text.promptText(prompt(item)),
 *   ...placement(options.calls),
 * }));
 * const map = settledMap(options, 'std.verify/1');
 * const verdicts = await ctx.map('verify', records, map, (record) =>
 *   team.skeptic.value('verdict', { ...options.calls, prompt: record.prompt, schema }),
 * );
 * ```
 *
 * @module
 */
import {
  z,
  type AgentWorktree,
  type BoundCallOptions,
  type ErrorKindFilter,
  type JsonValue,
  type MapOptions,
} from '../index.js';
import { canonicalJson, uniqueKeys, type Health } from './data.js';

/**
 * Options applied to every agent call a pattern makes; the pattern sets the prompt, the schema,
 * `onError` and `throwOn`. The placement (`cwd`, `addDirs`, `worktree`) is part of what a resume
 * checks, in settled maps too: a resume with another placement refuses the completed calls instead
 * of reusing them. `retry`, `answerBy` and the deadlines are policy and may change between runs.
 *
 * The team's agent configuration (model, effort, tools, persona, bound `addDirs`) is not part of a
 * settled-map item, so a completed item is reused after a role changes, where a direct call to the
 * changed agent would refuse to replay. Change the pattern's `version` when you change the agent
 * that fills a slot.
 */
export type CallDefaults = Omit<BoundCallOptions, 'prompt' | 'onError' | 'throwOn'>;

/**
 * The failures that say nothing about the work: a used-up usage window (`rate-limit`), an
 * `overloaded` provider, a connection that could not be made or was lost (`network`) and an expired
 * or missing login (`authentication`). No pattern tolerates
 * them. Every settled call and map of a pattern sets this list beside `onError: 'return'`, so such a
 * failure fails the run, and a resume makes the call again instead of replaying a result that lacks
 * it. Set it in the same way on a call or map of your own:
 *
 * ```ts
 * const seats = { concurrency: 3, onError: 'return', throwOn: std.patterns.throwOn } as const;
 * const votes = await ctx.map('seats', ['s1', 's2', 's3'], seats, ask);
 * ```
 */
export const throwOn: readonly ErrorKindFilter[] = Object.freeze([
  'rate-limit',
  'overloaded',
  'network',
  'authentication',
] as const);

/**
 * A worktree selection as JSON: a handle by its ID and pinned base, else the base it starts from
 * and, when it is read-only, its access.
 * The legacy `'worktree'` spelling the runtime still accepts counts as `true`; any other value that
 * is not an object (from an untyped caller) is kept when it is a string, number or boolean, else
 * recorded as null, and the call itself reports it.
 */
function worktreeIdentity(worktree: AgentWorktree): JsonValue {
  const value: unknown = worktree;
  if (worktree === true || value === 'worktree') return { base: 'HEAD' };
  if (typeof value !== 'object' || value === null) {
    return typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
      ? value
      : null;
  }
  if ('id' in worktree) return { id: worktree.id, base: worktree.base };
  return {
    base: worktree.base ?? 'HEAD',
    ...(worktree.access === 'read' ? { access: 'read' } : {}),
  };
}

/**
 * The placement of a pattern's agent calls, for its settled-map records. `cwd`, `addDirs` and
 * `worktree` are part of an agent step's identity, but a completed map item is reused without its
 * calls being compared, so every record carries them and the map fingerprint sees a change. Spread
 * the result into each record; it is empty when `calls` sets none of them, and it leaves out
 * `retry`, `answerBy` and the deadlines, which are policy.
 *
 * @param calls - The pattern's call defaults.
 * @returns `{ placement: { cwd, addDirs, worktree } }` (absent members as null), or `{}`.
 */
export function placement(calls: CallDefaults | undefined): {
  /** Where the calls run, as JSON. */
  readonly placement?: JsonValue;
} {
  const { cwd, addDirs, worktree } = calls ?? {};
  if (cwd === undefined && addDirs === undefined && worktree === undefined) return {};
  return {
    placement: {
      cwd: cwd ?? null,
      addDirs: addDirs === undefined ? null : [...addDirs],
      worktree: worktree === undefined ? null : worktreeIdentity(worktree),
    },
  };
}

/** The `concurrency` a pattern's fan-out uses when the caller gives none. */
export const DEFAULT_CONCURRENCY = 4;

/** A short, unambiguous rendering of an option value for error messages. */
function show(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

/**
 * Validate a count option such as `rounds`, `seats` or `concurrency`.
 *
 * @param name - The option name, for the message.
 * @param value - The value to check.
 * @returns `value`, when it is a positive safe integer.
 * @throws TypeError - `<name> must be a positive integer; got <value>.`
 */
export function positiveInt(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new TypeError(`${name} must be a positive integer; got ${show(value)}.`);
  return value;
}

/**
 * Validate a count option that may be zero, such as a cap or a number of extra attempts.
 *
 * @param name - The option name, for the message.
 * @param value - The value to check.
 * @returns `value`, when it is a nonnegative safe integer.
 * @throws TypeError - `<name> must be a nonnegative integer; got <value>.`
 */
export function nonNegativeInt(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new TypeError(`${name} must be a nonnegative integer; got ${show(value)}.`);
  return value;
}

/** Whether `items` has at least one element, as a tuple type guard. */
function hasItems<T>(items: readonly T[]): items is readonly [T, ...T[]] {
  return items.length > 0;
}

/**
 * Validate a list option that needs at least one element, such as lenses, criteria or the keys of
 * a dynamic `z.enum`.
 *
 * @typeParam T - The element type.
 * @param name - The option name, for the message.
 * @param items - The list to check.
 * @returns `items`, typed as a nonempty tuple (as `z.enum` requires).
 * @throws TypeError - `<name> must not be empty.`
 */
export function nonEmpty<T>(name: string, items: readonly T[]): readonly [T, ...T[]] {
  if (!hasItems(items)) throw new TypeError(`${name} must not be empty.`);
  return items;
}

/** An item with its unique, ID-safe map key, as returned by {@link keyed}. */
export interface Keyed<T> {
  /** The map key: unique among the items and a clean `ctx.id` segment. */
  readonly key: string;
  /** The caller's label the key was made from (the index as text without a `key` function). */
  readonly label: string;
  /** The item. */
  readonly item: T;
  /** The item's position in the input. */
  readonly index: number;
}

/**
 * Pair every item with a unique, ID-safe key before a map starts: the labels from `key` (or the
 * index) go through `std.data.uniqueKeys`, so arbitrary or repeated labels become distinct clean
 * segments and clean unique labels stay as they are.
 *
 * @typeParam T - The item type.
 * @param items - The items.
 * @param key - A label for an item, such as a caller's `key` option; omitted, the index.
 * @returns One {@link Keyed} record per item, in input order.
 */
export function keyed<T>(
  items: readonly T[],
  key?: (item: T, index: number) => string,
): Keyed<T>[] {
  const labels = items.map((item, index) => (key === undefined ? String(index) : key(item, index)));
  const keys = uniqueKeys(labels);
  return items.map((item, index) => ({
    key: keys[index] ?? String(index),
    label: labels[index] ?? String(index),
    item,
    index,
  }));
}

/**
 * A settled-map item that carries its key, the rendered prompt the mapper sends, and where the call
 * runs (see {@link placement}), so the map fingerprint covers all three. A map whose reply schema
 * depends on the item extends it with what the schema is built from.
 */
export interface PromptRecord {
  /** The map key: unique among the records and ID-safe (see {@link keyed}). */
  readonly key: string;
  /** The rendered prompt, as `std.text.promptText` returns it. */
  readonly prompt: string;
  /** Where the call runs; absent when the pattern's `calls` set no placement. */
  readonly placement?: JsonValue;
}

/** The fan-out options a pattern forwards to {@link settledMap}. */
export interface FanOutOptions {
  /** The settled map's mapper bound; defaults to {@link DEFAULT_CONCURRENCY}. */
  readonly concurrency?: number | undefined;
  /** The caller's revision for prompts and schemas the map fingerprint does not show. */
  readonly version?: string | undefined;
}

/**
 * The options of a settled map over records that carry their own `key`: the validated
 * `concurrency` (default {@link DEFAULT_CONCURRENCY}), `key: (record) => record.key`,
 * `onError: 'return'` with {@link throwOn}, the caller's `version` and the mapper's own version. Pass
 * the result straight to `ctx.map`.
 *
 * The map fingerprints `mapperVersion` in place of the mapper's source, which is build output here
 * and would change with every reformatting. So bump the constant whenever the mapper changes which
 * steps it records or what it returns; a refactor keeps it. A mapper that runs a settled map of its
 * own is bumped together with the inner one, because a completed outer item skips both.
 *
 * @typeParam T - The map's item record, with a unique ID-safe `key` (see {@link keyed}).
 * @param options - The pattern's options; only `concurrency` and `version` are read.
 * @param mapperVersion - The mapper's versioned name, such as `std.vote/1`; one per mapper.
 * @returns Map options in settled mode.
 * @throws TypeError - When `concurrency` is not a positive integer.
 */
export function settledMap<T extends { readonly key: string }>(
  options: FanOutOptions,
  mapperVersion: string,
): MapOptions<T> & {
  /** Settled mode: the map journals every item outcome and returns `Settled` results. */
  readonly onError: 'return';
} {
  return {
    concurrency: positiveInt('concurrency', options.concurrency ?? DEFAULT_CONCURRENCY),
    key: (record: T) => record.key,
    onError: 'return',
    throwOn,
    version: options.version,
    mapperVersion,
  };
}

/**
 * The status of a step that tolerates failures: `'complete'` when nothing failed, else
 * `'degraded'`.
 *
 * @param failed - How many tolerated failures occurred.
 * @returns The status string.
 */
export function statusOf(failed: number): Health {
  return failed === 0 ? 'complete' : 'degraded';
}

/**
 * A count in a pattern result's schema, such as `failures` or `rounds`: a nonnegative integer.
 * Every result schema shares this one instance; JSON Schema inlines it at each use.
 */
export const Count: z.ZodInt = z.int().min(0);

/**
 * Check a `context` option before any effect: absent, a string, or a JSON value (read-only arrays
 * and interfaces included), so a value that would not render as JSON throws instead of failing
 * inside a prompt.
 *
 * @param pattern - The pattern's name, for the message.
 * @param context - The option's value.
 * @throws TypeError - `<pattern> context must be a string or a JSON value: <reason>`.
 */
export function checkContext(pattern: string, context: unknown): void {
  if (context === undefined || typeof context === 'string') return;
  try {
    canonicalJson(context);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TypeError(`${pattern} context must be a string or a JSON value: ${reason}`, {
      cause: error,
    });
  }
}
