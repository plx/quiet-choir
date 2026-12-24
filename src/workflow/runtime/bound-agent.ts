import type {
  AgentOptions,
  BindExcess,
  BindOptions,
  BoundOptionsOf,
  ReviewingAgentClient,
  SelectBranch,
} from './model.js';
import { removedProfileSurface } from './configuration-error.js';
import { perCallOnlyKeys } from './per-call-keys.js';

// ADR 0063 sections 1-2. A bound agent is partial application over the client it was bound from:
// each call merges its options over the bound ones and calls that client, so naming, roles,
// policy, fingerprints and records see exactly the object a raw call would have spelled.

/** Keys only a call may set; `bind` rejects them. */
const perCallOnly: ReadonlySet<string> = new Set(perCallOnlyKeys);
/** Keys that only a `review` call sets; they take the place of its prompt (ADR 0072). */
const reviewOnly: ReadonlySet<string> = new Set(['target', 'focus']);
/** Keys both `bind` and a call may set; the only keys an agent bound over a client binds again. */
const bothSides: ReadonlySet<string> = new Set(['addDirs', 'timeoutMs', 'idleTimeoutMs']);

/** The roster entry a role-bound agent runs as. */
interface Role {
  /** The entry's name. */
  readonly name: string;
  /**
   * Whether `bind` may add `allowedTools` rules to the entry's (#745): on Claude, which has them.
   * A call still cannot, so an agent's rules are all fixed when it is bound.
   */
  readonly addsRules: boolean;
}

/** What the runtime that owns a client passes to the agents bound over it. @internal */
export interface BindHooks {
  /**
   * Mark a bind or bound-call validation error as an authoring error, as the runtime marks a raw
   * call's, so a settled map fails the run instead of journaling it as item data.
   */
  readonly markFatal?: ((error: unknown) => void) | undefined;
  /**
   * Fail a bound call whose options do not merge as an operation launched under `id` on the bound
   * client's harness, as a raw call's invalid options fail, so the runtime tracks it and an
   * unawaited failed call fails the run. Without it the call returns a rejected Promise.
   */
  readonly reject?: ((id: string, error: Error) => Promise<never>) | undefined;
}

type Options = Readonly<Record<string, unknown>>;
type Call = (id: string, options: Options) => Promise<unknown>;
interface Methods {
  readonly value: Call;
  readonly text: Call;
  readonly object: Call;
  /** Present on every client; the runtime refuses it for a harness without a review. */
  readonly review: Call;
}

function isOptions(value: unknown): value is Options {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Set `key` as a plain data property, so an own `__proto__` key stays one (as `jsonValue` does). */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/** Who is validating: `bind` or a bound call, which prefix the errors they throw. */
type Where = 'bind' | 'A bound agent call';

/** Throw the error for a value that a raw call's JSON boundary would also reject. */
function notJson(where: Where, key: string, reason: string): never {
  throw new TypeError(`${where} ${key} must be plain JSON: ${reason}.`);
}

/**
 * The data value of `value`'s own property `name`, refusing what `jsonValue` refuses: a missing
 * property (an array hole), a getter, or a non-enumerable property.
 */
function dataValue(value: object, name: string, where: Where, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, name);
  if (descriptor === undefined) return notJson(where, key, 'arrays cannot have holes');
  if (!('value' in descriptor)) return notJson(where, key, 'it cannot contain getters');
  if (descriptor.enumerable !== true)
    return notJson(where, key, 'it cannot contain non-enumerable properties');
  return descriptor.value;
}

/**
 * The entries of bind or call options, read through their descriptors so that reading them never
 * evaluates a getter and never drops a symbol or non-enumerable key: each throws instead.
 */
function entries(options: Options, where: Where): (readonly [string, unknown])[] {
  if (Reflect.ownKeys(options).length !== Object.keys(options).length)
    throw new TypeError(`${where} cannot set a symbol or non-enumerable option.`);
  return Object.keys(options).map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (descriptor === undefined || !('value' in descriptor))
      throw new TypeError(`${where} ${key} must be a data property, not a getter.`);
    return [key, descriptor.value] as const;
  });
}

/**
 * A fresh copy of a list that appends (`addDirs`, or a role's `allowedTools`), refusing what
 * `frozen` refuses in a bound array (a hole, a getter, a non-enumerable entry or an extra key) and
 * an array that is not a plain `Array`, so appending never runs a custom iterator or evaluates a
 * getter.
 */
function list(value: unknown, where: Where, key: string): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${where} ${key} must be an array.`);
  if (Object.getPrototypeOf(value) !== Array.prototype)
    return notJson(where, key, 'it must be a plain array');
  const copy: unknown[] = [];
  for (let index = 0; index < value.length; index++)
    copy.push(dataValue(value, String(index), where, key));
  if (Reflect.ownKeys(value).length !== value.length + 1)
    return notJson(where, key, 'arrays cannot have extra keys');
  return copy;
}

/**
 * A frozen deep copy of a bound value. Bound options are JSON by contract (the runner passes them
 * through `jsonValue`), so plain arrays and objects are copied and anything else is kept as is, for
 * that boundary to judge. A copy must not change what it copies, so a getter, a symbol key, a
 * non-enumerable property, an array hole or an extra array key throws here instead of being
 * evaluated or dropped: the raw call would reject the same value. A subclassed array, like a class
 * instance, is kept as is.
 */
function frozen(value: unknown, key: string, ancestors: readonly unknown[] = []): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (ancestors.includes(value)) throw new TypeError(`bind ${key} must not be circular.`);
  const within = [...ancestors, value];
  const prototype: unknown = Object.getPrototypeOf(value);
  if (Array.isArray(value) && prototype === Array.prototype) {
    const items: unknown[] = [];
    for (let index = 0; index < value.length; index++)
      items.push(frozen(dataValue(value, String(index), 'bind', key), key, within));
    if (Reflect.ownKeys(value).length !== value.length + 1)
      return notJson('bind', key, 'arrays cannot have extra keys');
    return Object.freeze(items);
  }
  if (prototype !== Object.prototype && prototype !== null) return value;
  if (Reflect.ownKeys(value).length !== Object.keys(value).length)
    return notJson('bind', key, 'objects cannot contain symbols or non-enumerable properties');
  const copy: Record<string, unknown> = {};
  for (const name of Object.keys(value))
    define(copy, name, frozen(dataValue(value, name, 'bind', key), key, within));
  return Object.freeze(copy);
}

/**
 * Deep-copy and freeze the defined bound options, rejecting per-call-only keys and the removed
 * `profile` option.
 */
function snapshot(bound: unknown): Options {
  if (!isOptions(bound)) throw new TypeError('bind options must be an object.');
  const copy: Record<string, unknown> = {};
  for (const [key, value] of entries(bound, 'bind')) {
    if (value === undefined) continue;
    // The removed profile option (#726) is refused here, at the bind, not at the first call.
    if (key === 'profile') throw removedProfileSurface('bind');
    if (perCallOnly.has(key))
      throw new TypeError(`bind cannot set ${key}; it is a per-call option (ADR 0063).`);
    define(copy, key, frozen(key === 'addDirs' ? list(value, 'bind', key) : value, key));
  }
  return Object.freeze(copy);
}

/**
 * The bound options after `more` is bound over them. The first bind, or the roster entry, fixed
 * every key but the both-sides ones and, for a role that adds rules, `allowedTools`. Lists append.
 */
function rebound(bound: Options, more: unknown, role: Role | undefined): Options {
  const added = snapshot(more);
  for (const key of Object.keys(added)) {
    if (bothSides.has(key) || (key === 'allowedTools' && role?.addsRules === true)) continue;
    throw new TypeError(
      role === undefined
        ? `A bound agent cannot bind ${key} again; the first bind fixed it (ADR 0063).`
        : `A roster agent cannot bind ${key}; roster entry ${role.name} fixed it (ADR 0063).`,
    );
  }
  const combined: Record<string, unknown> = { ...bound, ...added };
  for (const key of ['addDirs', 'allowedTools'])
    if (Object.hasOwn(added, key))
      combined[key] = Object.freeze([
        ...((bound[key] as readonly unknown[] | undefined) ?? []),
        ...list(added[key], 'bind', key),
      ]);
  return Object.freeze(combined);
}

/**
 * The options a raw call would spell: defined call values replace bound ones, addDirs append. The
 * top-level call options are read as `snapshot` reads bound ones, and `addDirs` is copied; other
 * call values (the schema, retry, onError) pass through as the caller gave them. `own` names the
 * further keys that belong to the called method alone.
 */
function merge(bound: Options, call: unknown, own?: ReadonlySet<string>): Options {
  if (!isOptions(call)) throw new TypeError('Bound agent call options must be an object.');
  const merged: Record<string, unknown> = { ...bound };
  for (const [key, value] of entries(call, 'A bound agent call')) {
    if (value === undefined) continue;
    // Neither a bind nor a raw call takes the removed profile option (#726) either.
    if (key === 'profile') throw removedProfileSurface('bound-call');
    if (!perCallOnly.has(key) && !bothSides.has(key) && own?.has(key) !== true)
      throw new TypeError(
        `A bound agent call cannot set ${key}; bind it instead, or call the harness client directly (ADR 0063).`,
      );
    define(
      merged,
      key,
      key === 'addDirs'
        ? [
            ...((bound['addDirs'] as readonly unknown[] | undefined) ?? []),
            ...list(value, 'A bound agent call', key),
          ]
        : value,
    );
  }
  return merged;
}

/**
 * The roster entry each merged call options object of a role-bound agent names. A map entry, not a
 * key, so the options stay what the public option types and the JSON boundary accept.
 */
const roles = new WeakMap<object, string>();

/** Run a bind's validation, marking its error as an authoring error. */
function checked(hooks: BindHooks, options: () => Options): Options {
  try {
    return options();
  } catch (error) {
    hooks.markFatal?.(error);
    throw error;
  }
}

function layer(client: Methods, bound: Options, hooks: BindHooks, role?: Role): Methods {
  const forward =
    (method: keyof Methods): Call =>
    (id, call) => {
      let merged: Options;
      try {
        merged = merge(bound, call, method === 'review' ? reviewOnly : undefined);
      } catch (error) {
        const failure = error instanceof Error ? error : new TypeError(String(error));
        hooks.markFatal?.(failure);
        return hooks.reject ? hooks.reject(id, failure) : Promise.reject(failure);
      }
      if (role !== undefined) roles.set(merged, role.name);
      return client[method](id, merged);
    };
  const agent: Methods & { readonly bind: (more: unknown) => Methods } = {
    value: forward('value'),
    text: forward('text'),
    object: forward('object'),
    review: forward('review'),
    bind: (more) =>
      layer(
        client,
        checked(hooks, () => rebound(bound, more, role)),
        hooks,
        role,
      ),
  };
  return agent;
}

/**
 * Bind `options` over `client` (ADR 0063 section 2). Validation and the snapshot are synchronous;
 * binding claims no step ID and reads no run state. A call delegates synchronously, so the step ID
 * prefix is the one in effect where the bound agent is invoked. The returned agent binds again
 * over the both-sides keys only, and its calls and re-binds report errors through `hooks`. @internal
 */
export function bindAgent<TOptions extends AgentOptions, const B extends BindOptions<TOptions>>(
  client: ReviewingAgentClient<TOptions>,
  options: B & BindExcess<B, TOptions>,
  hooks: BindHooks = {},
): ReviewingAgentClient<BoundOptionsOf<SelectBranch<TOptions, B>, B>> {
  return layer(
    client as unknown as Methods,
    checked(hooks, () => snapshot(options)),
    hooks,
  ) as unknown as ReviewingAgentClient<BoundOptionsOf<SelectBranch<TOptions, B>, B>>;
}

/**
 * Bind `client` to the roster entry `role` (ADR 0063 section 4) with no bound options. Each call
 * passes its options to `client` as a fresh object that {@link roleOf} maps to `role`, so the
 * runtime resolves the entry without a public `profile` key; a re-bind's calls are marked the same
 * way. Calls and re-binds are checked as a `bindAgent(client, {})` agent's are, except that the
 * `bind` of a Claude entry's agent also takes `allowedTools` rules, which `resolveProfileCall`
 * appends to the entry's (#745). @internal
 */
export function bindRole(
  client: unknown,
  entry: { readonly name: string; readonly harness: string },
  hooks: BindHooks = {},
): unknown {
  const role: Role = { name: entry.name, addsRules: entry.harness === 'claude' };
  return layer(client as Methods, Object.freeze({}), hooks, role);
}

/**
 * The roster entry a role-bound agent named for these call options, or `undefined` for options no
 * {@link bindRole} agent passed. @internal
 */
export function roleOf(options: unknown): string | undefined {
  return typeof options === 'object' && options !== null ? roles.get(options) : undefined;
}
