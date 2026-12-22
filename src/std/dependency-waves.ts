/**
 * The dependency check and wave planning behind `std.data.topoWaves` and
 * `std.patterns.decompose`. {@link dependencyWaves} analyzes a graph once and returns either its
 * waves or its problems as data, so each caller words the problems for its own reader without
 * analyzing the graph again: `topoWaves` throws them, and `decompose` sends them to its planner.
 *
 * Nothing here is public. `data.ts` is re-exported whole as `std.data`, which is why this module is
 * separate from it.
 *
 * @module
 */

/** One problem {@link dependencyWaves} found with the keys or dependencies of its items. */
export type DependencyProblem =
  | {
      /** Two or more items have this key. */
      readonly kind: 'duplicate';
      readonly key: string;
    }
  | {
      /** The item `key` lists a dependency no item has as its key. */
      readonly kind: 'unknown';
      readonly key: string;
      readonly dependency: string;
    }
  | {
      /** Each key depends on the next one; the last key repeats the first. */
      readonly kind: 'cycle';
      readonly keys: readonly string[];
    };

/** What {@link dependencyWaves} found: the waves of a valid graph, or why it has none. */
export type DependencyAnalysis<T> =
  | { readonly ok: true; readonly waves: T[][] }
  | { readonly ok: false; readonly problems: readonly DependencyProblem[] };

/** A graph node; `wave` is -1 until the node is scheduled. */
interface WaveNode<T> {
  readonly item: T;
  readonly key: string;
  readonly deps: WaveNode<T>[];
  wave: number;
}

/**
 * Check the keys and dependencies of `items` and group them into dependency waves. The problems are
 * every duplicate key, once each in the order the keys first repeat, then every unknown dependency
 * as often as it is listed, in item order; or, when there are neither, one cycle.
 *
 * @typeParam T - The item type.
 * @param items - The items.
 * @param key - An item's unique key; called once per item, before any `dependsOn`.
 * @param dependsOn - The keys an item depends on, called once per item; repeats are ignored.
 * @returns The waves, with input order kept within each, or the problems.
 */
export function dependencyWaves<T>(
  items: readonly T[],
  key: (item: T) => string,
  dependsOn: (item: T) => readonly string[],
): DependencyAnalysis<T> {
  const nodes: WaveNode<T>[] = items.map((item) => ({ item, key: key(item), deps: [], wave: -1 }));
  const byKey = new Map<string, WaveNode<T>>();
  const problems: DependencyProblem[] = [];
  const repeated = new Set<string>();
  for (const node of nodes) {
    if (!byKey.has(node.key)) byKey.set(node.key, node);
    else if (!repeated.has(node.key)) {
      repeated.add(node.key);
      problems.push({ kind: 'duplicate', key: node.key });
    }
  }
  for (const node of nodes) {
    for (const dep of dependsOn(node.item)) {
      const target = byKey.get(dep);
      if (target === undefined) {
        problems.push({ kind: 'unknown', key: node.key, dependency: dep });
      } else if (!node.deps.includes(target)) {
        node.deps.push(target);
      }
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  const waves: T[][] = [];
  let pending = nodes;
  while (pending.length > 0) {
    const ready = pending.filter((node) => node.deps.every((dep) => dep.wave >= 0));
    if (ready.length === 0) return { ok: false, problems: [findCycle(pending)] };
    for (const node of ready) node.wave = waves.length;
    waves.push(ready.map((node) => node.item));
    pending = pending.filter((node) => node.wave < 0);
  }
  return { ok: true, waves };
}

/**
 * One cycle among `pending` nodes, each of which has an unscheduled dependency: walk from the first
 * node along unscheduled dependencies until a node repeats.
 */
function findCycle<T>(pending: readonly WaveNode<T>[]): DependencyProblem {
  const path: WaveNode<T>[] = [];
  let current: WaveNode<T> | undefined = pending[0];
  while (current !== undefined && !path.includes(current)) {
    path.push(current);
    current = current.deps.find((dep) => dep.wave < 0);
  }
  const cycle = current === undefined ? path : [...path.slice(path.indexOf(current)), current];
  return { kind: 'cycle', keys: cycle.map((node) => node.key) };
}

/** A problem as a clause of {@link invalidDependencies}. */
function clause(problem: DependencyProblem): string {
  switch (problem.kind) {
    case 'duplicate':
      return `duplicate key ${JSON.stringify(problem.key)}`;
    case 'unknown':
      return `${JSON.stringify(problem.key)} depends on unknown ${JSON.stringify(problem.dependency)}`;
    case 'cycle':
      return `cycle ${problem.keys.map((key) => JSON.stringify(key)).join(' -> ')}`;
  }
}

/** The message of the error `std.data.topoWaves` throws for `problems`. */
export function invalidDependencies(problems: readonly DependencyProblem[]): string {
  return `Invalid dependencies: ${problems.map(clause).join('; ')}.`;
}
