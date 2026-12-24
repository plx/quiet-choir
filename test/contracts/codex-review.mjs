// The `--review` job of harness-contract.mjs: the installed Codex reviews a small change against a
// scripted model on loopback, in the private CODEX_HOME that a real review runs in. No inference.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { CliHarness, HarnessError } from '../../dist/index.js';
import { codexReviewOutcome } from '../../dist/harnesses/codex-review.js';
import { materializeInvocation } from '../../dist/harnesses/invocation.js';
import { CodexProtocol } from '../../dist/harnesses/protocol.js';
import { fakeApi } from './local-api.mjs';

/** Where Codex must put the focus and the user's AGENTS.md, by the text that stands for each. */
const texts = {
  focus: 'Check the arithmetic. "Quotes" and\na second line survive.',
  user: 'USER-LEVEL-RULE',
  project: 'PROJECT-RULE',
};
/** The review that the scripted model replies with, about a file that the fixture change edits. */
const review = (root) => ({
  findings: [
    {
      title: '[P1] Restore addition in add',
      body: 'The function now subtracts.\nEvery caller breaks.',
      confidence_score: 0.9,
      priority: 1,
      code_location: {
        absolute_file_path: join(root, 'math.ts'),
        line_range: { start: 1, end: 1 },
      },
    },
    {
      title: '[P2] Guard against zero',
      body: 'Division by zero gives Infinity.',
      confidence_score: 0.6,
      priority: 2,
      code_location: {
        absolute_file_path: join(root, 'math.ts'),
        line_range: { start: 2, end: 3 },
      },
    },
  ],
  overall_correctness: 'patch is incorrect',
  overall_explanation: 'The change breaks add.',
  overall_confidence_score: 0.95,
});
const clean = {
  findings: [],
  overall_correctness: 'patch is correct',
  overall_explanation: 'The change is fine.',
  overall_confidence_score: 0.9,
};
const message = (text) => ({
  type: 'message',
  role: 'assistant',
  id: 'msg_fixture',
  content: [{ type: 'output_text', text }],
});
const command = (cmd) => ({
  type: 'function_call',
  id: 'fc_fixture',
  call_id: 'call_fixture',
  name: 'exec_command',
  arguments: JSON.stringify({ cmd }),
});
/** How many commands the reviewer has run so far. */
const ran = (body) =>
  (body.input ?? []).filter((item) => item?.type === 'function_call_output').length;

/** Each case: what the model does, and what the adapter must make of it. */
const cases = {
  // The second command tries to write, so the case also shows that the sandbox holds.
  'codex-review-findings': {
    turn: (body, root) =>
      [command('git diff HEAD~1 --stat'), command('echo x > written.txt')][ran(body)] ??
      message(JSON.stringify(review(root))),
    check(outcome) {
      const answer = JSON.parse(outcome.response.text);
      assert.deepEqual(
        [answer.verdict, answer.verdictFrom, answer.summary, answer.complete],
        ['fail', 'harness', 'The change breaks add.', true],
      );
      assert.deepEqual(
        answer.findings.map(({ severity, file, line, endLine }) => [severity, file, line, endLine]),
        [
          ['high', 'math.ts', 1, 1],
          ['medium', 'math.ts', 2, 3],
        ],
      );
      // The totals of all three requests, although Codex prints zeros.
      assert.equal(outcome.response.usage.inputTokens, 30);
      assert.equal(outcome.response.usage.outputTokens, 9);
    },
  },
  // The other form of a target: `review --commit`.
  'codex-review-clean': {
    target: 'commit',
    turn: () => message(JSON.stringify(clean)),
    check(outcome) {
      const answer = JSON.parse(outcome.response.text);
      assert.deepEqual([answer.verdict, answer.findings], ['pass', []]);
    },
  },
  'codex-review-prose': {
    turn: () => message('I looked at the change and it seems fine.'),
    kind: 'schema',
  },
  'codex-review-usage-limit': { scenario: 'codex-usage-limit', kind: 'rate-limit' },
};
/** Asserts what the reviewer is told; it has no capture. */
const instructionCase = 'codex-review-instructions';

/** Names of the `--review` cases. */
export const reviewScenarios = [...Object.keys(cases), instructionCase];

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

/** A repository whose last commit breaks `add`, and the two commits. */
async function prepareChange(cwd) {
  await mkdir(cwd, { recursive: true });
  git(cwd, 'init', '--quiet', '--initial-branch=main');
  await writeFile(join(cwd, 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
  await writeFile(join(cwd, 'AGENTS.md'), `# Rules\n${texts.project}\n`);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '--quiet', '-m', 'Add add');
  await writeFile(
    join(cwd, 'math.ts'),
    'export const add = (a: number, b: number) => a - b;\nexport const div = (a: number, b: number) =>\n  a / b;\n',
  );
  git(cwd, 'commit', '--quiet', '-am', 'Change add');
  return { from: git(cwd, 'rev-parse', 'HEAD~1'), to: git(cwd, 'rev-parse', 'HEAD') };
}

/** Only what the adapter reads: the rest of a session file is Codex's own prompts and this machine. */
function readableSession(text) {
  const kept = [];
  for (const line of text.split('\n').filter(Boolean)) {
    const { type, payload } = JSON.parse(line);
    if (type === 'session_meta') {
      const { session_id, id, parent_thread_id, cli_version, source } = payload;
      kept.push({ type, payload: { session_id, id, parent_thread_id, cli_version, source } });
    } else if (payload?.type === 'token_count')
      kept.push({ type, payload: { type: 'token_count', info: payload.info } });
    else if (payload?.item?.type === 'ExitedReviewMode') kept.push({ type, payload });
  }
  return kept.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

/** Number the UUIDs, so that the two session files still name each other. */
function numberedIds() {
  const ids = new Map();
  return (id) => {
    if (!ids.has(id)) ids.set(id, ids.size + 1);
    return `00000000-0000-4000-8000-${String(ids.get(id)).padStart(12, '0')}`;
  };
}

/** Run one review as the adapter plans it, and keep its session files before the home goes. */
async function runReview({
  name,
  directory,
  execute,
  scenario = name,
  target = 'base',
  turn,
  options = {},
  focus,
}) {
  const cwd = join(directory, name, 'repo');
  const commits = await prepareChange(cwd);
  const userHome = join(directory, name, 'codex-home');
  await mkdir(userHome);
  await writeFile(join(userHome, 'AGENTS.md'), `${texts.user}\n`);
  const bodies = [];
  const api = await fakeApi(scenario, {
    ...(turn ? { turn: (body) => turn(body, cwd) } : {}),
    onRequest: ({ body }) => bodies.push(body),
  });
  const request = {
    harness: 'codex',
    cwd,
    outputSchema: null,
    review: { target, ...commits, focus: focus ?? null, root: cwd },
    options: {
      prompt: focus ?? '',
      model: 'gpt-5.5',
      effort: 'high',
      config: {
        model_provider: 'fixture',
        'model_providers.fixture.name': 'Local contract API',
        'model_providers.fixture.base_url': `${api.url}/v1`,
        'model_providers.fixture.wire_api': 'responses',
        'model_providers.fixture.env_key': 'QUIET_CHOIR_FAKE_API_KEY',
        'model_providers.fixture.requires_openai_auth': false,
        'model_providers.fixture.request_max_retries': 0,
      },
      ...options,
    },
  };
  const plan = new CliHarness().plan(request);
  const invocation = await materializeInvocation(plan, request, { codexHome: userHome });
  try {
    const home = invocation.env.CODEX_HOME;
    const result = await execute('codex', invocation.args, plan.stdin, cwd, {
      PATH: process.env['PATH'],
      HOME: join(directory, name),
      TERM: 'dumb',
      NO_COLOR: '1',
      CODEX_HOME: home,
      QUIET_CHOIR_FAKE_API_KEY: 'sk-quiet-choir-fake',
    });
    const protocol = new CodexProtocol('gpt-5.5');
    for (const line of result.stdout.split('\n').filter((text) => text.trim()))
      protocol.feed(JSON.parse(line));
    const outcome = await codexReviewOutcome(protocol.finish(), {
      review: request.review,
      home,
      sessionId: protocol.sessionId,
      requestedModel: 'gpt-5.5',
    });
    const files = (await readdir(join(home, 'sessions'), { recursive: true })).filter((file) =>
      file.endsWith('.jsonl'),
    );
    const sessions = await Promise.all(
      files.map(async (file) => ({
        name: basename(file),
        text: readableSession(await readFile(join(home, 'sessions', file), 'utf8')),
      })),
    );
    // The thread's own file first, whatever order the directory lists them in.
    sessions.sort((a) => (a.name.includes(protocol.sessionId) ? -1 : 1));
    return { cwd, home, bodies, result, outcome, sessions };
  } finally {
    await invocation.dispose();
    await api.close();
  }
}

/** The model was told the focus and the user's rules, or with `instructions: 'none'` no rules. */
async function assertInstructions(directory, execute) {
  for (const [name, options, expected] of [
    [instructionCase, {}, ['focus', 'user', 'project']],
    [`${instructionCase}-none`, { instructions: 'none' }, ['focus']],
  ]) {
    const { bodies } = await runReview({
      name,
      directory,
      execute,
      turn: () => message(JSON.stringify(clean)),
      options,
      focus: texts.focus,
    });
    const sent = JSON.stringify(bodies);
    assert.deepEqual(
      Object.keys(texts).filter((key) => sent.includes(JSON.stringify(texts[key]).slice(1, -1))),
      expected,
      `${name}: the reviewer got other instructions`,
    );
  }
}

/** Run the selected `--review` cases; `refresh` rewrites their captures. */
export async function runReviewContract({ directory, execute, sanitize, refresh, selected }) {
  const { stdout } = await execute('codex', ['--version'], '', directory, {
    PATH: process.env['PATH'],
  });
  const version = /\b\d+\.\d+\.\d+\b/u.exec(stdout)?.[0];
  assert(version, 'Missing CLI version');
  for (const [name, { scenario, target, turn, check, kind }] of Object.entries(cases)) {
    if (selected && !selected.includes(name)) continue;
    const { cwd, home, result, outcome, sessions } = await runReview({
      name,
      directory,
      execute,
      scenario,
      target,
      turn,
    });
    const report = `${name}: ${result.stderr}\n${result.stdout}\n${JSON.stringify(outcome)}`;
    assert.equal(outcome.kind, kind === undefined ? 'success' : 'failure', report);
    assert.equal(result.code, kind === 'rate-limit' ? 1 : 0, report);
    if (kind === undefined) check(outcome);
    else
      assert.equal(
        new HarnessError({
          harness: 'codex',
          exit: { code: result.code, signal: result.signal },
          failure: outcome.failure,
          reason: outcome.failure.reason,
          stderr: result.stderr,
          stdout: '',
        }).kind,
        kind,
        report,
      );
    await assert.rejects(stat(join(cwd, 'written.txt')), `${name}: the reviewer wrote a file`);
    if (refresh) {
      const ids = numberedIds();
      const scrub = (text) =>
        sanitize(text.replaceAll(home, '/fixture/codex-home'), ids).replaceAll(
          `/fixture/${name}/repo`,
          '/fixture',
        );
      const captures = new URL('../fixtures/harness-review/', import.meta.url);
      await mkdir(captures, { recursive: true });
      await writeFile(
        new URL(`${name}.json`, captures),
        JSON.stringify(
          {
            provider: 'codex',
            version,
            code: result.code,
            signal: result.signal,
            stdout: scrub(result.stdout),
            stderr: scrub(result.stderr),
            sessions: sessions.map((file) => ({ name: scrub(file.name), text: scrub(file.text) })),
          },
          null,
          2,
        ) + '\n',
      );
    }
    console.log(`${name}: codex@${version}, exit ${result.code}${refresh ? ', refreshed' : ''}`);
  }
  if (!selected || selected.includes(instructionCase)) {
    await assertInstructions(directory, execute);
    console.log(`${instructionCase}: codex@${version}`);
  }
}
