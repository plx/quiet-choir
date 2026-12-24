import { relative } from 'node:path/posix';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

import { assignShards, byDuration, type TestDurations } from './test-durations.js';
import recorded from './test-durations.json' with { type: 'json' };

const durations: TestDurations = recorded;

/**
 * Splits `vitest --shard=i/n` by the recorded durations instead of a hash of each path, and starts a
 * shard's longest files first. Runs without `--shard` keep Vitest's own order.
 */
export class DurationSequencer extends BaseSequencer {
  public override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard } = this.ctx.config;
    if (!shard) return Promise.resolve(files);
    const paths = files.map((file) => this.#path(file));
    const mine = new Set(assignShards(paths, durations, shard.count)[shard.index - 1]);
    return Promise.resolve(files.filter((file) => mine.has(this.#path(file))));
  }

  public override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    if (!this.ctx.config.shard) return super.sort(files);
    const order = byDuration(
      files.map((file) => this.#path(file)),
      durations,
    ).map(({ path }) => path);
    return files.toSorted((a, b) => order.indexOf(this.#path(a)) - order.indexOf(this.#path(b)));
  }

  #path(file: TestSpecification): string {
    return relative(this.ctx.config.root, file.moduleId);
  }
}
