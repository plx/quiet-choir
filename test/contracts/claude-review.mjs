// The Claude half of the `--review` job of harness-contract.mjs: the installed Claude Code reviews a
// small change with /code-review against a scripted model on loopback, through the whole adapter. No
// inference.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CliHarness } from '../../dist/index.js';
import { fakeApi } from './local-api.mjs';
import { numberedIds, readableStream, recorder } from './review-capture.mjs';

const finding = (line, severity, summary, extra = {}) => ({
  file: 'math.ts',
  line,
  summary,
  failure_scenario: `Because of ${severity}.`,
  severity,
  ...extra,
});
const findings = [
  finding(1, 'important', 'add subtracts. Fix: restore the plus.'),
  finding(2, 'pre_existing', 'No check for zero. Fix: throw.', { category: 'security' }),
  finding(3, 'nit', 'div has no comment. Fix: add one.'),
];
const fenced = (value) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
const bash = (command) => ({ tool: { name: 'Bash', input: { command } } });
const fail = (status, type, headers) => ({ status, type, headers });
const usedUp = fail(429, 'rate_limit_error', {
  'anthropic-ratelimit-unified-status': 'rejected',
  'anthropic-ratelimit-unified-representative-claim': 'five_hour',
  'anthropic-ratelimit-unified-reset': '1893456000',
});
/** The same window of an account that pays for extra usage: the requests are served. */
const extraUsage = {
  ...usedUp.headers,
  'anthropic-ratelimit-unified-overage-status': 'allowed',
  'anthropic-ratelimit-unified-overage-reset': '1893456000',
};
/** A reviewer that reads the change, answers, looks again and answers the same. */
const reviewer = (reply) => [bash('git diff HEAD~1'), reply, bash('git diff HEAD~1'), reply];
const warned = (pattern) => (response) =>
  assert(
    response.warnings?.some((warning) => pattern.test(warning)),
    JSON.stringify(response.warnings),
  );
const summarized = ({ findings: all }) =>
  all.map(({ severity, preExisting, file, line }) => [severity, preExisting, file, line]);

/**
 * Each case: the replies of the reviewer in order, a list or a function of the request, and what the
 * adapter must make of them. `outer` replaces the replies of the agent that starts the review.
 */
const cases = {
  // The reviewer also tries to write, which Claude Code itself refuses, and passes on the line about
  // REVIEW.md that the command gives it.
  'claude-review-findings': {
    fork: [
      bash('git diff HEAD~1'),
      bash('echo x > written.txt'),
      ...reviewer((body) => ({ text: `${rulesNote(body)}\n\n${fenced(findings)}` })).slice(1),
    ],
    check(answer, response) {
      assert.deepEqual(
        [answer.verdict, answer.verdictFrom, answer.complete],
        ['fail', 'findings', true],
      );
      assert.deepEqual(summarized(answer), [
        ['high', false, 'math.ts', 1],
        ['medium', true, 'math.ts', 2],
        ['low', false, 'math.ts', 3],
      ]);
      assert.equal(response.permissionDenials, 1);
      warned(/^REVIEW\.md wasn't followed/u)(response);
      // Every request counts, those of the reviewer too.
      assert.equal(response.usage.outputTokens % 3, 0);
      assert(response.usage.outputTokens >= 5 * 3, JSON.stringify(response.usage));
    },
  },
  // The other form of a target, and a list without a fence.
  'claude-review-clean': {
    target: 'commit',
    fork: reviewer({ text: '[]' }),
    check(answer) {
      assert.deepEqual([answer.verdict, answer.findings, answer.complete], ['pass', [], true]);
    },
  },
  'claude-review-low': {
    options: { effort: 'low' },
    fork: reviewer({
      text: 'math.ts:1 — important — add subtracts. Fix: restore the plus.\nmath.ts:2 — pre_existing — [security] No check for zero. Fix: throw.',
    }),
    check(answer) {
      assert.deepEqual(summarized(answer), [
        ['high', false, 'math.ts', 1],
        ['medium', true, 'math.ts', 2],
      ]);
      assert.equal(answer.complete, true);
    },
  },
  'claude-review-prose': {
    fork: reviewer({ text: 'I looked at the change and it seems fine.' }),
    kind: 'schema',
  },
  // The outer agent goes on and Claude Code reports a success: only the text says what happened.
  'claude-review-api-error': {
    fork: Array(8).fill(fail(529, 'overloaded_error')),
    kind: 'overloaded',
  },
  // A subscription instead of an API key: the text has no status.
  'claude-review-usage-window': {
    subscription: true,
    fork: Array(8).fill(usedUp),
    kind: 'rate-limit',
  },
  // The requests are served, so the window is not what is wrong with this reply.
  'claude-review-extra-usage': {
    subscription: true,
    fork: reviewer({ text: 'I looked at the change and it seems fine.' }).map((turn) => ({
      ...turn,
      headers: extraUsage,
    })),
    kind: 'schema',
  },
  // Only a Claude Code that looks twice can fail to finish that.
  'claude-review-second-look': {
    fork: [...reviewer({ text: fenced([]) }).slice(0, 2), ...Array(8).fill(fail(400, 'x'))],
    check(answer, response, requests) {
      const twice = requests.filter(({ outer }) => !outer).length > 2;
      assert.deepEqual([answer.verdict, answer.complete], ['pass', !twice]);
      if (twice) warned(/did not finish its second look/u)(response);
    },
  },
  // The list is here, and only the closing word fails.
  'claude-review-closing-failed': {
    outer: [fail(429, 'rate_limit_error')],
    fork: reviewer({ text: fenced(findings) }),
    code: 1,
    check(answer, response) {
      assert.equal(answer.findings.length, 3);
      warned(/had finished when Claude Code failed/u)(response);
    },
  },
  'claude-review-budget': {
    options: { maxBudgetUsd: 0.00001 },
    fork: reviewer({ text: fenced([]) }),
    kind: 'budget-limit',
  },
};
/** Asserts what the reviewer is told; it has no capture. */
const instructionCase = 'claude-review-instructions';
/** Asserts that the program is stopped at another tool call, and why; it has no capture. */
const stopCase = 'claude-review-stopped';

/** Names of the Claude cases of `--review`. */
export const claudeReviewScenarios = [...Object.keys(cases), instructionCase, stopCase];

/** The line that the command has its reviewer put above the findings, or nothing. */
function rulesNote(body) {
  return (
    /Put this line, word for word, above the findings in your final reply: "([^"]+)"/u.exec(
      told(body),
    )?.[1] ?? ''
  );
}
/** All text of a request. */
const told = (body) =>
  (body.messages ?? [])
    .flatMap(({ content }) => (typeof content === 'string' ? [content] : content))
    .map((block) => (typeof block === 'string' ? block : (block.text ?? '')))
    .join('\n');

/** Git in the throwaway repository, without the developer's own configuration. */
function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    },
  ).trim();
}

/** A repository with a REVIEW.md on the default branch of its origin, whose last commit breaks `add`. */
async function prepareChange(directory) {
  const cwd = join(directory, 'repo');
  await mkdir(cwd, { recursive: true });
  git(cwd, 'init', '--quiet', '--initial-branch=main');
  await writeFile(join(cwd, 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  await writeFile(join(cwd, 'REVIEW.md'), 'Every function has a comment.\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '--quiet', '-m', 'Add add');
  git(directory, 'clone', '--quiet', '--bare', 'repo', 'origin.git');
  git(cwd, 'remote', 'add', 'origin', join(directory, 'origin.git'));
  git(cwd, 'fetch', '--quiet', 'origin');
  git(cwd, 'remote', 'set-head', 'origin', '--auto');
  await writeFile(
    join(cwd, 'math.ts'),
    'export const add = (a: number, b: number) => a - b;\nexport const div = (a: number, b: number) =>\n  a / b;\n',
  );
  git(cwd, 'commit', '--quiet', '-am', 'Change add');
  return { cwd, from: git(cwd, 'rev-parse', 'HEAD~1'), to: git(cwd, 'rev-parse', 'HEAD') };
}

/** Run one review through the adapter and keep what the program printed. */
async function runReview({
  name,
  directory,
  target = 'base',
  outer = [],
  fork,
  start,
  options = {},
  focus,
  subscription = false,
  configuration = {},
  host = {},
}) {
  const place = join(directory, name);
  const { cwd, ...commits } = await prepareChange(place);
  const home = join(place, 'home');
  await mkdir(home);
  await writeFile(join(home, '.claude.json'), JSON.stringify(configuration));
  const binary = join(place, 'claude.mjs');
  await writeFile(binary, recorder('claude', join(place, 'raw')));
  await chmod(binary, 0o755);
  const requests = [];
  const rest = { outer: [...outer], fork: [...fork] };
  let calls = 0;
  const api = await fakeApi(name, {
    turn(body) {
      // Such as the title of the session.
      if (!body.tools?.length) return { text: 'Fixture' };
      const text = told(body);
      const asked = /^\{"skill":"code-review".*\}$/mu.exec(text)?.[0];
      requests.push({
        outer: asked !== undefined,
        text,
        effort: body.output_config?.effort,
        model: body.model,
      });
      let turn;
      if (asked === undefined) turn = rest.fork.shift();
      else if (requests.filter((request) => request.outer).length > 1)
        turn = rest.outer.shift() ?? { text: 'done' };
      else turn = { tool: start ?? { name: 'Skill', input: JSON.parse(asked) } };
      if (typeof turn === 'function') turn = turn(body);
      if (!turn) return { text: 'The fixture has no more replies.' };
      return turn.tool ? { ...turn, tool: { ...turn.tool, id: `toolu_${String(++calls)}` } } : turn;
    },
  });
  const set = {
    PATH: process.env['PATH'],
    HOME: home,
    TERM: 'dumb',
    NO_COLOR: '1',
    CLAUDE_CONFIG_DIR: home,
    ANTHROPIC_BASE_URL: api.url,
    ...(subscription
      ? { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-quiet-choir-fake' }
      : { ANTHROPIC_API_KEY: 'sk-ant-quiet-choir-fake' }),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_RETRIES: '0',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
  };
  const request = {
    harness: 'claude',
    cwd,
    outputSchema: null,
    review: { target, ...commits, focus: focus ?? null, root: cwd },
    options: {
      prompt: focus ?? '',
      model: 'opus',
      maxBudgetUsd: 5,
      timeoutMs: 60_000,
      env: { set, unset: Object.keys(process.env).filter((key) => !Object.hasOwn(set, key)) },
      ...options,
    },
  };
  const invocation = {
    signal: new AbortController().signal,
    runId: 'contract',
    stepId: name,
    attempt: 1,
    trackProcess: () => Promise.resolve({ release: () => Promise.resolve() }),
  };
  Object.assign(process.env, host);
  try {
    const [settled] = await Promise.allSettled([
      new CliHarness({ claudeBinary: binary }).invoke(request, invocation),
    ]);
    const printed = JSON.parse(await readFile(join(place, 'raw', name, 'result.json'), 'utf8'));
    return { ...settled, cwd, ...commits, requests, printed };
  } finally {
    for (const key of Object.keys(host)) delete process.env[key];
    await api.close();
  }
}

/** The focus is no flag, the person's own habits do not count, and REVIEW.md counts on request. */
async function assertInstructions(directory) {
  const focus = 'Look at the --fix word.\nAnd at `foo --max-findings 2 bar`.';
  for (const isolation of ['restricted', 'inherit']) {
    const { status, reason, requests } = await runReview({
      name: `${instructionCase}-${isolation}`,
      directory,
      focus,
      options: { isolation, effort: 'xhigh' },
      configuration: { codeReviewLastMaxFindings: 1, codeReviewLastEffort: 'low' },
      host: { CLAUDE_CODE_EFFORT_LEVEL: 'medium', CLAUDE_CODE_SUBAGENT_MODEL: 'haiku' },
      fork: reviewer((body) => ({ text: `${rulesNote(body)}\n\n${fenced([])}` })),
    });
    assert.equal(status, 'fulfilled', String(reason));
    const [first] = requests.filter(({ outer }) => !outer);
    const outer = requests.find((request) => request.outer);
    assert.deepEqual([outer.effort, first.effort], ['low', 'xhigh']);
    assert.equal(first.model, outer.model);
    assert.match(
      first.text,
      /^Review target: `[0-9a-f]{40}\.\.\.[0-9a-f]{40} Look at the `--fix` word\. And at `foo `--max-findings` 2 bar`\.`$/mu,
    );
    assert(!first.text.includes('Applying fixes (--fix)'), 'The focus was taken as a flag.');
    assert.match(first.text, /JSON array of at most 15 objects/u);
    assert.match(
      rulesNote({ messages: [{ content: first.text }] }),
      isolation === 'inherit' ? /^Followed REVIEW\.md/u : /^REVIEW\.md wasn't followed/u,
    );
  }
}

/**
 * Another tool call than the one that was asked for stops the program before the review starts. So
 * does a second one after a review that failed, whose failure is then the one that counts.
 */
async function assertStop(directory) {
  for (const [name, start] of [
    ['tool', { name: 'Bash', input: { command: 'git log' } }],
    ['arguments', { name: 'Skill', input: { skill: 'code-review', args: 'max main --fix' } }],
  ]) {
    const { status, reason, requests, printed } = await runReview({
      name: `${stopCase}-${name}`,
      directory,
      start,
      fork: reviewer({ text: fenced([]) }),
    });
    assert.equal(status, 'rejected');
    assert.equal(reason.kind, 'schema', String(reason));
    assert.match(reason.message, /did not start the review as asked/u);
    assert(requests.length <= 2, `${name}: ${requests.length} requests before the stop`);
    assert(!printed.stdout.includes('"type":"result"'), `${name}: the program ran to its end`);
  }
  const { status, reason, printed } = await runReview({
    name: `${stopCase}-after-a-failure`,
    directory,
    fork: Array(8).fill(fail(529, 'overloaded_error')),
    outer: [bash('git log')],
  });
  assert.equal(status, 'rejected');
  assert.equal(reason.kind, 'overloaded', String(reason));
  assert.match(reason.message, /HTTP 529: .* Then the program was stopped: Claude called Bash/su);
  assert(!printed.stdout.includes('"type":"result"'), 'The program ran to its end.');
}

/** Run the selected Claude cases of `--review`; `refresh` rewrites their captures. */
export async function runClaudeReviewContract({ directory, sanitize, refresh, selected }) {
  const chosen = (name) => !selected || selected.includes(name);
  let version;
  for (const [
    name,
    { check, kind, code = kind === 'budget-limit' ? 1 : 0, ...setup },
  ] of Object.entries(cases)) {
    if (!chosen(name)) continue;
    const { status, value, reason, cwd, from, to, requests, printed } = await runReview({
      name,
      directory,
      ...setup,
    });
    const report = `${name}: ${String(reason)}\n${JSON.stringify(value)}\n${printed.stderr}\n${printed.stdout}`;
    assert.equal(status, kind === undefined ? 'fulfilled' : 'rejected', report);
    assert.equal(printed.code, code, report);
    if (kind === undefined) check(JSON.parse(value.text), value, requests);
    else assert.equal(reason.kind, kind, report);
    await assert.rejects(stat(join(cwd, 'written.txt')), `${name}: the reviewer wrote a file`);
    const stdout = readableStream(printed.stdout);
    version = JSON.parse(stdout.split('\n')[0]).claude_code_version;
    if (refresh) {
      const ids = numberedIds();
      const scrub = (text) =>
        sanitize(text, ids)
          .replaceAll(`/fixture/${name}/repo`, '/fixture')
          // The commits of the throwaway repository are new each time.
          .replaceAll(from, '1'.repeat(40))
          .replaceAll(to, '2'.repeat(40));
      const captures = new URL('../fixtures/harness-review/', import.meta.url);
      await writeFile(
        new URL(`${name}.json`, captures),
        `${JSON.stringify(
          {
            provider: 'claude',
            version,
            code: printed.code,
            signal: printed.signal,
            stdout: scrub(stdout),
            stderr: scrub(printed.stderr),
          },
          null,
          2,
        )}\n`,
      );
    }
    console.log(
      `${name}: claude@${version}, exit ${printed.code}, ${requests.length} local requests${refresh ? ', refreshed' : ''}`,
    );
  }
  if (chosen(instructionCase)) {
    await assertInstructions(directory);
    console.log(instructionCase);
  }
  if (chosen(stopCase)) {
    await assertStop(directory);
    console.log(stopCase);
  }
}
