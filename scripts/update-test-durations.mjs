// Rewrites test/setup/test-durations.json, which splits the test files over CI's coverage shards,
// from the logs of finished CI runs (CONTRIBUTING.md, "Coverage shards"). It only reads from GitHub.
//
//   npm run test:durations                 # the last five green runs on main
//   npm run test:durations -- 51477528213  # these runs instead
import { execFileSync } from 'node:child_process';
import { globSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  assignShards,
  estimateShard,
  medianDurations,
  parseShardLog,
} from '../test/setup/test-durations.js';

const RUNS = 5;
const SHARD_JOB = /^Tests \/ Node\.js .* coverage \((\d+)\/(\d+)\)$/u;
const root = fileURLToPath(new URL('..', import.meta.url));

function gh(path) {
  return execFileSync('gh', ['api', `repos/{owner}/{repo}/actions/${path}`], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function latestRuns() {
  const { workflow_runs: runs } = JSON.parse(
    gh('workflows/ci.yml/runs?branch=main&status=success&per_page=50'),
  );
  // A pull request from a fork's own main has the same branch name.
  return runs
    .filter((run) => run.event !== 'pull_request')
    .slice(0, RUNS)
    .map((run) => run.id);
}

/** One run's shard count and every test file's duration in it. */
function readRun(id) {
  const { jobs } = JSON.parse(gh(`runs/${id}/jobs?per_page=100`));
  const shards = jobs.filter((job) => SHARD_JOB.test(job.name));
  const count = Number(SHARD_JOB.exec(shards[0]?.name ?? '')?.[2] ?? 0);
  if (count === 0 || shards.length !== count)
    throw new Error(`CI run ${id} has ${shards.length} of ${count} coverage shard jobs.`);
  const logs = shards.flatMap((job) => [...parseShardLog(gh(`jobs/${job.id}/logs`))]);
  return { count, durations: new Map(logs) };
}

const ids = process.argv.length > 2 ? process.argv.slice(2) : latestRuns();
if (ids.length === 0) throw new Error('No green CI run on main to read.');
const runs = ids.map(readRun);
const files = globSync('test/**/*.test.ts', { cwd: root }).map((path) =>
  path.replaceAll('\\', '/'),
);
const durations = medianDurations(
  runs.map((run) => run.durations),
  files,
);
const target = new URL('../test/setup/test-durations.json', import.meta.url);
writeFileSync(target, `${JSON.stringify(durations, null, 2)}\n`);

const unknown = files.filter((path) => !Object.hasOwn(durations, path));
console.log(`Recorded ${Object.keys(durations).length} test files from CI runs ${ids.join(', ')}.`);
if (unknown.length > 0)
  console.log(`Not in those runs, so estimated at the median: ${unknown.join(', ')}.`);
const seconds = assignShards(files, durations, runs[0].count).map((paths) =>
  Math.round(estimateShard(paths, durations) / 1000),
);
console.log(`Estimated test time of the shards: ${seconds.join(' s, ')} s.`);
