import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { TestSpecification, Vitest } from 'vitest/node';

import vitestConfig from '../vitest.config.js';
import { DurationSequencer } from './setup/duration-sequencer.js';
import {
  assignShards,
  byDuration,
  estimateShard,
  medianDurations,
  parseShardLog,
  type TestDurations,
} from './setup/test-durations.js';
import recorded from './setup/test-durations.json' with { type: 'json' };

// The split of the test files over CI's coverage shards (#483).

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/u, '');
const durations: TestDurations = recorded;
const files = globSync('test/**/*.test.ts', { cwd: root });

/** The slowest shard's estimated time and the mean of all, in milliseconds. */
function estimate(paths: readonly string[], count: number) {
  const times = assignShards(paths, durations, count).map((shard) =>
    estimateShard(shard, durations),
  );
  return {
    slowest: Math.max(...times),
    mean: times.reduce((sum, time) => sum + time, 0) / count,
  };
}

describe('assignShards', () => {
  it('puts every test file of the repository in exactly one shard, recorded or not', () => {
    const paths = [...files, 'test/not-recorded-yet.test.ts', 'test/zz-new.test.ts'];
    for (const count of [1, 2, 3, 4, 7]) {
      const shards = assignShards(paths, durations, count);
      expect(shards).toHaveLength(count);
      expect(shards.flat().sort()).toEqual([...paths].sort());
    }
  });

  it('does not depend on the order in which the files are listed', () => {
    expect(assignShards(files.toReversed(), durations, 3)).toEqual(
      assignShards(files, durations, 3),
    );
  });

  it('balances the recorded durations of the repository over CI shards', () => {
    const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const shards = /^ {8}shard: \[([\d, ]+)\]$/mu.exec(workflow)?.[1]?.split(',').length ?? 0;
    expect(shards).toBeGreaterThan(1);
    const { slowest, mean } = estimate(files, shards);
    // When this fails, a file is too slow for one worker (split it) or the durations are stale
    // (CONTRIBUTING.md, "Coverage shards").
    expect(slowest / mean).toBeLessThan(1.15);
  });

  it('keeps the slowest shard about as slow when a file is added or renamed', () => {
    const before = estimate(files, 3).slowest;
    const quick = files.find((path) => (durations[path] ?? Infinity) < 100);
    if (quick === undefined) throw new Error('No quick test file.');
    const renamed = files.filter((path) => path !== quick);
    for (const paths of [
      [...files, 'test/aa-new.test.ts'],
      [...files, 'test/zz-new.test.ts'],
      [...renamed, 'test/renamed.test.ts'],
    ])
      expect(Math.abs(estimate(paths, 3).slowest - before) / before).toBeLessThan(0.05);
  });

  it('counts a new file as the median and ignores entries for files that are gone', () => {
    const known = { 'a.test.ts': 90, 'b.test.ts': 40, 'c.test.ts': 10, 'gone.test.ts': 10_000 };
    const paths = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'new.test.ts'];
    expect(byDuration(paths, known)).toEqual([
      { path: 'a.test.ts', duration: 90 },
      { path: 'b.test.ts', duration: 40 },
      { path: 'new.test.ts', duration: 40 },
      { path: 'c.test.ts', duration: 10 },
    ]);
    expect(assignShards(paths, known, 1).flat()).toHaveLength(paths.length);
  });

  it('still uses every shard when nothing is recorded', () => {
    const paths = Array.from({ length: 6 }, (_, index) => `test/${String(index)}.test.ts`);
    expect(assignShards(paths, {}, 3).map((shard) => shard.length)).toEqual([2, 2, 2]);
  });
});

describe('DurationSequencer', () => {
  const sequencer = (shard?: { index: number; count: number }) =>
    new DurationSequencer({ config: { root, shard } } as unknown as Vitest);
  const specifications = files.map(
    (path) => ({ moduleId: `${root}/${path}` }) as unknown as TestSpecification,
  );

  it('is the sequencer that the Vitest configuration uses', () => {
    expect(vitestConfig.test?.sequence?.sequencer).toBe(DurationSequencer);
  });

  it('gives each --shard its own files, together all of them', async () => {
    const shards = await Promise.all(
      [1, 2, 3].map((index) => sequencer({ index, count: 3 }).shard(specifications)),
    );
    const paths = shards.map((shard) =>
      shard.map(({ moduleId }) => moduleId.slice(root.length + 1)).sort(),
    );
    expect(paths).toEqual(assignShards(files, durations, 3).map((shard) => shard.sort()));
    expect(shards.flat()).toHaveLength(specifications.length);
    expect(new Set(shards.flat())).toEqual(new Set(specifications));
  });

  it('starts the longest files of a shard first', async () => {
    const sorted = await sequencer({ index: 1, count: 3 }).sort(specifications);
    expect(sorted).toHaveLength(specifications.length);
    const times = sorted
      .map(({ moduleId }) => durations[moduleId.slice(root.length + 1)])
      .filter((duration) => duration !== undefined);
    expect(times).toEqual(times.toSorted((a, b) => b - a));
  });
});

describe('durations from CI logs', () => {
  const time = '2026-12-24T00:56:01.4689936Z ';
  const log = [
    `${time} \u001b[32m✓\u001b[39m test/slow.test.ts \u001b[2m(\u001b[22m\u001b[2m86 tests\u001b[22m\u001b[2m)\u001b[22m\u001b[33m 15905\u001b[2mms\u001b[22m\u001b[39m`,
    `${time}   \u001b[33m✓\u001b[39m a slow case\u001b[33m 384\u001b[2mms\u001b[22m\u001b[39m`,
    `${time} ✓ test/quick.test.ts (1 test | 1 skipped) 7ms`,
    `${time} ↓ test/skipped.test.ts (2 tests | 2 skipped)`,
    time,
    `${time} Test Files  2 passed | 1 skipped (3)`,
    `${time}      Tests  85 passed (89)`,
  ].join('\n');

  it('reads one duration for each file of a shard log', () => {
    expect([...parseShardLog(log)]).toEqual([
      ['test/slow.test.ts', 15_905],
      ['test/quick.test.ts', 7],
      ['test/skipped.test.ts', 0],
    ]);
  });

  it('refuses a log whose summary counts other files than it could read', () => {
    expect(() => parseShardLog(log.replace('(3)', '(4)'))).toThrow(
      'Read 3 test files from a shard log that counts 4.',
    );
    expect(() => parseShardLog('no summary')).toThrow('counts none');
    expect(() => parseShardLog(`${time} Test Files  no tests (0)`)).toThrow('Read 0 test files');
  });

  it('takes the median over runs, sorted by path, for the files that still exist', () => {
    const runs = [
      new Map([
        ['b.test.ts', 10],
        ['gone.test.ts', 5],
      ]),
      new Map([['b.test.ts', 30]]),
      new Map([
        ['a.test.ts', 7],
        ['b.test.ts', 11],
      ]),
    ];
    expect(JSON.stringify(medianDurations(runs, ['b.test.ts', 'a.test.ts', 'new.test.ts']))).toBe(
      '{"a.test.ts":7,"b.test.ts":11}',
    );
  });
});
