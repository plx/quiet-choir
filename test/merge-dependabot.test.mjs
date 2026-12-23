import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parse } from 'yaml';

import {
  checkState,
  MAIN_CHECKS,
  MAIN_WORKFLOWS,
  mergeDependabot,
  PULL_REQUEST_CHECKS,
  refusal,
} from '../scripts/merge-dependabot.mjs';

const directory = fileURLToPath(new URL('../.github/workflows/', import.meta.url));
const workflows = readdirSync(directory).map((file) => ({
  file,
  ...parse(readFileSync(`${directory}${file}`, 'utf8')),
}));

/** The check names a workflow's jobs report, with each matrix value substituted. */
function checkNames(workflow) {
  return Object.values(workflow.jobs).flatMap((job) =>
    Object.entries(job.strategy?.matrix ?? {}).reduce(
      (names, [key, values]) =>
        names.flatMap((name) =>
          values.map((value) => name.replaceAll(`\${{ matrix.${key} }}`, String(value))),
        ),
      [job.name],
    ),
  );
}

const repository = 'octo/choir';
const verified = { verification: { verified: true } };
const bot = { login: 'dependabot[bot]' };
const passing = (names) =>
  names.map((name, id) => ({ id, name, status: 'completed', conclusion: 'success' }));

/** A fake repository: open pull requests by number, with check runs by commit. */
function github({ pulls, checks, refuse = {} }) {
  const calls = [];
  const all = pulls.map((pull) => ({
    title: `Bump ${String(pull.number)}`,
    user: bot,
    draft: false,
    mergeable: true,
    commits: [{ sha: `c${String(pull.number)}`, author: bot, commit: verified }],
    ...pull,
    head: { sha: `head${String(pull.number)}`, repo: { full_name: repository } },
  }));
  const api = async (method, path, body) => {
    const target = path.replace(`repos/${repository}/`, '');
    if (method !== 'GET') calls.push([method, target, body]);
    if (target === 'commits/main') return { sha: 'main' };
    const runs = /^commits\/(\w+)\/check-runs\?/u.exec(target);
    if (runs) return { check_runs: checks[runs[1]] ?? [] };
    if (target.startsWith('pulls?')) return all;
    if (target.endsWith('/dispatches')) return null;
    const [, number, rest] = /^pulls\/(\d+)(.*)$/u.exec(target);
    const pull = all.find((item) => item.number === Number(number));
    if (rest.startsWith('/commits')) return pull.commits;
    if (rest !== '/merge') return pull;
    if (refuse[number]) throw new Error(refuse[number]);
    return { merged: true };
  };
  return { api, calls };
}

const run = (fake, options) =>
  mergeDependabot({ api: fake.api, repository, wait: async () => {}, ...options });
const merges = (fake) => fake.calls.filter(([method]) => method === 'PUT');
const dispatches = (fake) => fake.calls.filter(([, target]) => target.endsWith('/dispatches'));

describe('the required checks', () => {
  it('are exactly the jobs that run on a pull request, and on main', () => {
    const on = (event) => workflows.filter((workflow) => Object.hasOwn(workflow.on, event));
    assert.deepEqual(
      [...PULL_REQUEST_CHECKS].sort(),
      on('pull_request').flatMap(checkNames).sort(),
    );
    const both = on('push').filter((workflow) => Object.hasOwn(workflow.on, 'pull_request'));
    assert.deepEqual([...MAIN_CHECKS].sort(), both.flatMap(checkNames).sort());
  });

  it('come from workflows that can be dispatched on main', () => {
    const pushed = workflows.filter((workflow) => Object.hasOwn(workflow.on, 'push'));
    assert.deepEqual([...MAIN_WORKFLOWS].sort(), pushed.map(({ file }) => file).sort());
    for (const { file, on } of pushed) assert.ok(Object.hasOwn(on, 'workflow_dispatch'), file);
  });
});

describe('checkState', () => {
  const required = ['a', 'b'];
  const state = (runs) => checkState(runs, required).state;
  it('passes only when every required check succeeded', () => {
    assert.equal(state(passing(required)), 'passed');
    assert.equal(state([]), 'missing');
    assert.equal(state(passing(['CodeQL'])), 'missing');
    assert.deepEqual(checkState(passing(['a']), required), { state: 'incomplete', names: ['b'] });
    assert.equal(
      state([{ ...passing(['a'])[0], conclusion: 'skipped' }, passing(required)[1]]),
      'failed',
    );
    assert.equal(
      state([...passing(['a']), { id: 9, name: 'b', status: 'in_progress' }]),
      'incomplete',
    );
  });

  it('counts the newest run of a check, and any other check that failed', () => {
    const runs = passing(required);
    assert.equal(
      state([{ id: 9, name: 'a', status: 'completed', conclusion: 'cancelled' }, ...runs]),
      'failed',
    );
    assert.equal(
      state([{ id: -1, name: 'a', status: 'completed', conclusion: 'failure' }, ...runs]),
      'passed',
    );
    assert.equal(
      state([...runs, { id: 9, name: 'c', status: 'completed', conclusion: 'neutral' }]),
      'passed',
    );
    assert.equal(
      state([...runs, { id: 9, name: 'c', status: 'completed', conclusion: 'failure' }]),
      'failed',
    );
  });
});

describe('refusal', () => {
  const pull = { user: bot, draft: false, head: { repo: { full_name: repository } } };
  const commit = { sha: 'abcdef012', author: bot, commit: verified };
  it('accepts only verified Dependabot commits from this repository', () => {
    assert.equal(refusal(pull, [commit], repository), null);
    assert.match(
      refusal({ ...pull, user: { login: 'octo' } }, [commit], repository),
      /opened by octo/u,
    );
    assert.match(refusal({ ...pull, draft: true }, [commit], repository), /draft/u);
    assert.match(refusal({ ...pull, head: { repo: null } }, [commit], repository), /branch/u);
    const pushed = { ...commit, author: { login: 'octo' } };
    assert.match(refusal(pull, [commit, pushed], repository), /abcdef0 is not a verified/u);
    const unsigned = { ...commit, commit: { verification: { verified: false } } };
    assert.match(refusal(pull, [unsigned], repository), /not a verified/u);
  });
});

describe('mergeDependabot', () => {
  const green = { main: passing(MAIN_CHECKS), head1: passing(PULL_REQUEST_CHECKS) };

  it('merges the oldest passing pull request at its checked head, then dispatches main', async () => {
    const fake = github({
      pulls: [{ number: 5, user: { login: 'octo' } }, { number: 1 }, { number: 2 }],
      checks: {
        ...green,
        head2: passing(PULL_REQUEST_CHECKS),
        head5: passing(PULL_REQUEST_CHECKS),
      },
    });
    const { merged, lines } = await run(fake);
    assert.equal(merged, 1);
    assert.deepEqual(merges(fake), [
      ['PUT', 'pulls/1/merge', { sha: 'head1', merge_method: 'squash' }],
    ]);
    assert.equal(dispatches(fake).length, MAIN_WORKFLOWS.length);
    assert.match(lines.join('\n'), /#2 .*waits for main/u);
  });

  it('passes over what needs a person, a rebase or its checks', async () => {
    const fake = github({
      pulls: [
        { number: 1, mergeable: false },
        { number: 2 },
        { number: 3, commits: [{ sha: 'abcdef012', author: { login: 'octo' }, commit: verified }] },
        { number: 4 },
        { number: 6 },
      ],
      checks: {
        ...green,
        head2: passing(MAIN_CHECKS),
        head3: passing(PULL_REQUEST_CHECKS),
        head4: passing(PULL_REQUEST_CHECKS),
        head6: passing(PULL_REQUEST_CHECKS),
      },
      refuse: { 4: 'refusing to allow a GitHub App to update workflow (HTTP 403)' },
    });
    const { merged, lines } = await run(fake);
    assert.equal(merged, 6);
    const report = lines.join('\n');
    assert.match(report, /#1 .*does not merge cleanly/u);
    assert.match(report, /#2 .*checks incomplete \(Review dependency changes\)/u);
    assert.match(report, /#3 .*left for a person/u);
    assert.match(report, /#4 .*GitHub refused the merge/u);
  });

  it('merges nothing while main has not passed, and starts its checks when it has none', async () => {
    for (const [runs, started] of [
      [[], true],
      [passing(MAIN_CHECKS.slice(1)), false],
      [[{ ...passing(MAIN_CHECKS)[0], conclusion: 'failure' }], false],
    ]) {
      const fake = github({ pulls: [{ number: 1 }], checks: { ...green, main: runs } });
      assert.equal((await run(fake)).merged, null);
      assert.deepEqual(merges(fake), []);
      assert.equal(dispatches(fake).length > 0, started);
    }
  });

  it('writes nothing in a dry run', async () => {
    const fake = github({ pulls: [{ number: 1 }], checks: green });
    assert.match((await run(fake, { dryRun: true })).lines.join('\n'), /#1 .*would merge head1/u);
    assert.deepEqual(fake.calls, []);
    const bare = github({ pulls: [], checks: {} });
    await run(bare, { dryRun: true });
    assert.deepEqual(bare.calls, []);
  });
});
