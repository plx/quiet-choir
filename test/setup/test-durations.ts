// Which test files a coverage shard runs, from the durations recorded in test-durations.json (#483).
// Vitest's own sharding sorts files by a hash of their path, so the slowest files could share a
// shard. See CONTRIBUTING.md, "Coverage shards".

/** Repository-relative test file path to its duration in milliseconds. */
export type TestDurations = Readonly<Record<string, number>>;

/**
 * Vitest workers in one shard job: a GitHub runner has 4 cores and Vitest keeps one for itself. Every
 * job must split the files the same way, so this is a constant and never read from the machine.
 */
export const WORKERS_PER_SHARD = 3;

interface Weighted {
  readonly path: string;
  readonly duration: number;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? 0) + upper) / 2;
}

/**
 * `paths` with their durations, longest first and then by path. A file without a recorded duration
 * counts as the median of the others. Entries for files that are not in `paths` are ignored.
 */
export function byDuration(paths: readonly string[], durations: TestDurations): Weighted[] {
  const recorded = (path: string) => (Object.hasOwn(durations, path) ? durations[path] : undefined);
  const usual = median(paths.map(recorded).filter((duration) => duration !== undefined));
  return (
    paths
      // At least 1 ms, so files spread over the shards even when none has a duration.
      .map((path) => ({ path, duration: Math.max(1, recorded(path) ?? usual) }))
      .sort((a, b) => b.duration - a.duration || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  );
}

/** Give each file in turn to the least loaded of `workers`, as Vitest does with a sorted list. */
function schedule(files: readonly Weighted[], workers: number) {
  const loads = Array.from({ length: workers }, () => ({ total: 0, paths: [] as string[] }));
  for (const { path, duration } of files) {
    const least = loads.reduce((best, load) => (load.total < best.total ? load : best));
    least.total += duration;
    least.paths.push(path);
  }
  return loads;
}

/**
 * Split `paths` into `count` shards that should finish at about the same time. It schedules the
 * files over the workers of all shards rather than balancing each shard's sum, because one file runs
 * on one worker and a shard cannot end before its longest file. Every path is in exactly one shard,
 * and the result depends only on the arguments, not on the order of `paths`.
 */
export function assignShards(
  paths: readonly string[],
  durations: TestDurations,
  count: number,
): string[][] {
  const workers = schedule(byDuration(paths, durations), count * WORKERS_PER_SHARD);
  return Array.from({ length: count }, (_, shard) =>
    workers.filter((_worker, index) => index % count === shard).flatMap(({ paths }) => paths),
  );
}

/** The estimated milliseconds a shard with these files takes on its workers. */
export function estimateShard(paths: readonly string[], durations: TestDurations): number {
  const workers = schedule(byDuration(paths, durations), WORKERS_PER_SHARD);
  return Math.max(...workers.map(({ total }) => total));
}

/**
 * The duration of every test file in a coverage shard's job log, read from the lines of Vitest's
 * default reporter. Throws unless it finds as many files as the log's own summary counts, so a
 * changed log format cannot silently lose files.
 */
export function parseShardLog(log: string): Map<string, number> {
  // eslint-disable-next-line no-control-regex -- ANSI colours start with an escape character
  const text = log.replaceAll(/\u001b\[[0-9;]*m/gu, '');
  const durations = new Map<string, number>();
  // A skipped file has no duration.
  const line = /^\S+ +[✓↓] (test\/\S+\.test\.ts) \(\d+ tests?[^)]*\)(?: +(\d+)ms)?/gmu;
  for (const [, path = '', duration = '0'] of text.matchAll(line))
    durations.set(path, Number(duration));
  const total = /^\S+ +Test Files .*\((\d+)\)\s*$/mu.exec(text)?.[1];
  if (total === undefined || Number(total) !== durations.size || durations.size === 0)
    throw new Error(
      `Read ${String(durations.size)} test files from a shard log that counts ${total ?? 'none'}.`,
    );
  return durations;
}

/** The median duration of each file in `paths` over `runs`; files that no run has are left out. */
export function medianDurations(
  runs: readonly ReadonlyMap<string, number>[],
  paths: readonly string[],
): Record<string, number> {
  return Object.fromEntries(
    [...paths].sort().flatMap((path) => {
      const recorded = runs.map((run) => run.get(path)).filter((value) => value !== undefined);
      return recorded.length === 0 ? [] : [[path, Math.round(median(recorded))]];
    }),
  );
}
