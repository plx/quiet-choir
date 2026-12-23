#!/usr/bin/env node
// Lands Dependabot pull requests that need no person, one per run
// (.github/workflows/merge-dependabot.yml).
//
//   GH_TOKEN=... node scripts/merge-dependabot.mjs [--dry-run]
//
// It merges the oldest open Dependabot pull request against main whose commits are all Dependabot's
// own, that merges cleanly and whose every required check succeeded. It never checks out or runs
// code from a pull request. One merge per run, and only onto a main whose own checks are green: a
// later pull request was tested without the earlier one, so main has to prove each step first. A
// merge made with the workflow token starts no push workflows, so this script dispatches them.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

/** Checks that every push to main and every pull request runs. */
export const MAIN_CHECKS = [
  'Quality and package',
  'CLI smokes / Node.js 26.2.0',
  'CLI smokes / Node.js 26',
  'Package rehearsals',
  'Tests / Node.js 26 coverage (1/3)',
  'Tests / Node.js 26 coverage (2/3)',
  'Tests / Node.js 26 coverage (3/3)',
  'Coverage thresholds / Node.js 26',
  'Analyze JavaScript and TypeScript',
];

/**
 * Checks a pull request must pass. The list is explicit so that a missing check blocks a merge;
 * test/merge-dependabot.test.mjs fails when it differs from the jobs of the workflows.
 */
export const PULL_REQUEST_CHECKS = [...MAIN_CHECKS, 'Review dependency changes'];

/** The workflows to dispatch on main after a merge. */
export const MAIN_WORKFLOWS = ['ci.yml', 'codeql.yml', 'docs.yml'];

const BOT = 'dependabot[bot]';
const PASSED = new Set(['success', 'neutral', 'skipped']);

/**
 * What a commit's check runs say: `passed`, `failed`, `incomplete` (a check still runs, or a
 * required one is absent) or `missing` (no required check has started), with the names behind any
 * answer but `passed`. Checks outside `required` cannot stand in for one, but they block when they
 * fail.
 */
export function checkState(runs, required) {
  // A re-run leaves the older run in place, so only the newest run of a name counts.
  const latest = new Map();
  for (const run of [...runs].sort((a, b) => a.id - b.id)) latest.set(run.name, run);
  const missing = required.filter((name) => !latest.has(name));
  if (missing.length === required.length) return { state: 'missing', names: missing };
  const done = [...latest.values()].filter((run) => run.status === 'completed');
  const failed = done
    .filter(
      (run) =>
        !PASSED.has(run.conclusion) ||
        (required.includes(run.name) && run.conclusion !== 'success'),
    )
    .map((run) => run.name);
  if (failed.length) return { state: 'failed', names: failed };
  const incomplete = [
    ...missing,
    ...[...latest.values()].filter((run) => run.status !== 'completed').map((run) => run.name),
  ];
  return incomplete.length
    ? { state: 'incomplete', names: incomplete }
    : { state: 'passed', names: [] };
}

/** Why a pull request is not this script's to merge, or null. */
export function refusal(pull, commits, repository) {
  if (pull.user?.login !== BOT) return `opened by ${String(pull.user?.login)}`;
  if (pull.head.repo?.full_name !== repository) return 'its branch is not in this repository';
  if (pull.draft) return 'it is a draft';
  // Anyone with write access can push to a Dependabot branch; such a commit needs a reviewer.
  const foreign = commits.find(
    (commit) => commit.author?.login !== BOT || commit.commit.verification?.verified !== true,
  );
  return foreign ? `commit ${foreign.sha.slice(0, 7)} is not a verified Dependabot commit` : null;
}

async function pages(api, path, pick = (body) => body) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const items = pick(await api('GET', `${path}&per_page=100&page=${String(page)}`));
    all.push(...items);
    if (items.length < 100) return all;
  }
}

/** The pull request once GitHub has computed `mergeable`, which it does in the background. */
async function settledPull(api, path, wait) {
  for (let attempt = 0; ; attempt += 1) {
    const pull = await api('GET', path);
    if (pull.mergeable !== null || attempt === 5) return pull;
    await wait(3000);
  }
}

/** Run one pass. `api(method, path, body)` returns the parsed response or throws. */
export async function mergeDependabot({ api, repository, dryRun = false, wait = sleep }) {
  const root = `repos/${repository}`;
  const lines = [];
  const checks = async (sha, required) =>
    checkState(
      await pages(
        api,
        `${root}/commits/${sha}/check-runs?filter=latest`,
        (body) => body.check_runs,
      ),
      required,
    );
  const dispatch = async () => {
    for (const workflow of MAIN_WORKFLOWS)
      await api('POST', `${root}/actions/workflows/${workflow}/dispatches`, { ref: 'main' });
  };

  const main = (await api('GET', `${root}/commits/main`)).sha;
  const mainState = await checks(main, MAIN_CHECKS);
  if (mainState.state !== 'passed') {
    lines.push(
      `main (${main.slice(0, 7)}) is ${mainState.state}: ${mainState.names.join(', ')}. Nothing merged.`,
    );
    if (mainState.state === 'missing' && !dryRun) {
      await dispatch();
      lines.push('Dispatched the main workflows.');
    }
    return { merged: null, lines };
  }

  const open = await pages(api, `${root}/pulls?state=open&base=main&sort=created&direction=asc`);
  const candidates = open.filter((pull) => pull.user?.login === BOT);
  if (!candidates.length) lines.push('No open Dependabot pull request.');
  let merged = null;
  for (const { number, title } of candidates) {
    const label = `#${String(number)} ${title}`;
    if (merged !== null) {
      lines.push(`- ${label}: waits for main to pass with #${String(merged)}.`);
      continue;
    }
    const pull = await settledPull(api, `${root}/pulls/${String(number)}`, wait);
    const commits = await pages(api, `${root}/pulls/${String(number)}/commits?`);
    const reason = refusal(pull, commits, repository);
    if (reason !== null) {
      lines.push(`- ${label}: left for a person, ${reason}.`);
      continue;
    }
    if (pull.mergeable !== true) {
      lines.push(`- ${label}: does not merge cleanly; Dependabot rebases it.`);
      continue;
    }
    const state = await checks(pull.head.sha, PULL_REQUEST_CHECKS);
    if (state.state !== 'passed') {
      lines.push(`- ${label}: checks ${state.state} (${state.names.join(', ')}).`);
      continue;
    }
    if (dryRun) {
      lines.push(`- ${label}: would merge ${pull.head.sha.slice(0, 7)}.`);
      merged = number;
      continue;
    }
    try {
      // `sha` makes GitHub refuse a head that moved after its checks were read.
      const result = await api('PUT', `${root}/pulls/${String(number)}/merge`, {
        sha: pull.head.sha,
        merge_method: 'squash',
      });
      if (result.merged !== true) throw new Error('GitHub did not report a merge');
    } catch (error) {
      lines.push(`- ${label}: GitHub refused the merge (${String(error.message).trim()}).`);
      continue;
    }
    lines.push(`- ${label}: merged.`);
    merged = number;
    await dispatch();
  }
  return { merged, lines };
}

/** Call the REST API through the GitHub CLI, which every hosted runner has. */
function ghApi(method, path, body) {
  const args = ['api', '--method', method, path];
  const options = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
  let output;
  try {
    output = body
      ? execFileSync('gh', [...args, '--input', '-'], { ...options, input: JSON.stringify(body) })
      : execFileSync('gh', args, options);
  } catch (error) {
    throw new Error(String(error.stderr ?? '') || String(error.message), { cause: error });
  }
  return output.trim() ? JSON.parse(output) : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error('GITHUB_REPOSITORY is not set');
  const { lines } = await mergeDependabot({
    api: async (...call) => ghApi(...call),
    repository,
    dryRun: process.argv.includes('--dry-run'),
  });
  const report = `${lines.join('\n')}\n`;
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
}
