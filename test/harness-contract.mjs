// Explicit opt-in. Real installed CLIs, fresh configuration, fake keys, and loopback-only APIs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliHarness, HarnessError } from '../dist/index.js';
import { materializeInvocation } from '../dist/harnesses/invocation.js';
import { parseClaude, parseCodex } from '../dist/harnesses/protocol.js';
import { HarnessStream } from '../dist/harnesses/stream.js';
import { claudeReviewScenarios, runClaudeReviewContract } from './contracts/claude-review.mjs';
import { codexReviewScenarios, runCodexReviewContract } from './contracts/codex-review.mjs';
import { fakeApi } from './contracts/local-api.mjs';
import { uuid } from './contracts/review-capture.mjs';

const refresh = process.argv.includes('--refresh');
const usage = process.argv.includes('--usage');
const stream = process.argv.includes('--stream');
const tools = process.argv.includes('--tools');
const review = process.argv.includes('--review');
const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const mcpServerPath = join(repositoryRoot, 'test', 'contracts', 'mcp-server.mjs');
const requestedSessionId = '5697cc90-cb47-5a1f-8896-cbf83255e506';
const selected = process.argv
  .find((arg) => arg.startsWith('--cases='))
  ?.slice(8)
  .split(',');
/** Asserts the web-search tool that each `webSearch` mode offers; it has no capture to refresh. */
const webSearchModes = 'codex-web-search-modes';
/**
 * The start of the message that Codex must print for a failed call, and the kind it must get.
 * From 0.170.0 on, the message for an unknown model is the server's own sentence without a status.
 */
const codexHttpFailures = {
  'codex-auth': ['unexpected status 401 Unauthorized: ', 'authentication'],
  'codex-rate-limit-429': [
    'exceeded retry limit, last status: 429 Too Many Requests',
    'rate-limit',
  ],
  'codex-overloaded-500': [
    'We’re currently experiencing high demand, which may cause temporary errors.',
    'overloaded',
  ],
  'codex-overloaded-503': [
    'Selected model is at capacity. Please try a different model.',
    'overloaded',
  ],
  'codex-unknown-model': [
    'The model `gpt-5.5` does not exist or you do not have access to it.',
    'unknown',
  ],
  'codex-usage-limit': ['You’ve hit your usage limit.', 'rate-limit'],
  // Waiting does not refill a spent quota, so it is no rate limit.
  'codex-quota-exceeded': ['Quota exceeded. Check your plan and billing details.', 'unknown'],
  // A ChatGPT login that Codex cannot renew.
  'codex-login-expired': [
    'Your access token could not be refreshed because your refresh token has expired.',
    'authentication',
  ],
  // To send the same conversation again does not help.
  'codex-context-window': [
    "Codex ran out of room in the model's context window.",
    'invalid-request',
  ],
};
/** What each program must print when no answer is ever complete, and its kind. */
const brokenAnswers = {
  // Every answer is cut.
  'claude-connection-lost': ['API Error: Connection', 'network'],
  'codex-connection-lost': ['stream disconnected before completion: ', 'network'],
  // The server never answers, or says nothing more inside an answer.
  'claude-request-timeout': ['Request timed out', 'timeout'],
  'claude-stream-idle': ['API Error: stream idle: no bytes for 10000ms', 'timeout'],
};
const scenarios = review
  ? [...claudeReviewScenarios, ...codexReviewScenarios]
  : tools
    ? [
        'codex-mcp-tool-success',
        'codex-tool-call-success',
        'codex-web-search-success',
        webSearchModes,
      ]
    : usage
      ? ['codex-usage-success']
      : [
          'claude-text-success',
          'claude-structured-success',
          'claude-turn-limit',
          'claude-structured-retries',
          'claude-api-error',
          'codex-text-success',
          'codex-structured-success',
          'codex-invalid-schema',
          'codex-reconnect-success',
          // A stream capture of them would hold the same bytes.
          ...(stream ? [] : [...Object.keys(codexHttpFailures), ...Object.keys(brokenAnswers)]),
        ];
assert(
  process.argv
    .slice(2)
    .every(
      (arg) =>
        ['--refresh', '--stream', '--usage', '--tools', '--review'].includes(arg) ||
        arg.startsWith('--cases='),
    ),
  'Use --refresh, --stream, --usage, --tools, --review and/or --cases=<comma-separated scenario names>.',
);
assert(
  !selected || selected.every((name) => scenarios.includes(name)),
  'Unknown contract scenario.',
);
const directory = await mkdtemp(join(tmpdir(), 'quiet-choir-contract-'));
const schema = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};

function execute(binary, argv, input, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, argv, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '',
      problem;
    const stop = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        /* The child group already exited. */
      }
    };
    const timer = setTimeout(() => {
      problem = new Error(`${binary} contract exceeded 60s`);
      stop();
    }, 60_000);
    for (const [name, stream] of [
      ['stdout', child.stdout],
      ['stderr', child.stderr],
    ])
      stream.on('data', (bytes) => {
        if (name === 'stdout') stdout += bytes;
        else stderr += bytes;
        if (stdout.length + stderr.length > 16 * 1024 * 1024) {
          problem = new Error('Contract capture exceeds 16 MiB');
          stop();
        }
      });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      stop();
      if (problem) reject(problem);
      else resolve({ code, signal, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
/** A made-up ChatGPT login whose tokens expired in 2001 and that no server ever signed. */
function expiredLogin() {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = [
    encode({ alg: 'none', typ: 'JWT' }),
    encode({ exp: 1e9, 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }),
    encode('fake'),
  ].join('.');
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: token,
      access_token: token,
      refresh_token: 'quiet-choir-fake',
      account_id: 'fixture',
    },
    last_refresh: '2001-01-01T00:00:00Z',
  };
}
/** `ids` gives the replacement of a UUID; by default every one becomes the same. */
function sanitize(text, ids = () => '00000000-0000-4000-8000-000000000000') {
  return text
    .replaceAll(directory, '/fixture')
    .replaceAll(mcpServerPath, '/fixture/mcp-server.mjs')
    .replaceAll(repositoryRoot, '/repo')
    .replaceAll(process.execPath, '/fixture/node')
    .replace(uuid, (id) => ids(id))
    .replace(/127\.0\.0\.1:\d+/gu, '127.0.0.1:12345')
    .replace(/sk-(?:ant-)?quiet-choir-fake/gu, '<fake-key>');
}
function jsonLines(text) {
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}
/**
 * The sorted event/item-type pairs a Codex JSONL stream contains, without `tool_call` items: older
 * versions in the tested range show none, so `assertToolCapture` checks those that are there.
 */
function toolShape(stdout) {
  return [
    ...new Set(
      jsonLines(stdout)
        .filter((entry) => entry.item?.type !== 'tool_call')
        .map((entry) => `${entry.type}${entry.item ? `:${entry.item.type}` : ''}`),
    ),
  ].sort();
}
/** Live drift detection for the --tools scenarios; throws when Codex's item shapes change. */
async function assertToolCapture(name, result, api) {
  const entries = jsonLines(result.stdout);
  const items = (event, type) =>
    entries.filter((entry) => entry.type === event && entry.item?.type === type);
  const generic = entries.filter((entry) => entry.item?.type === 'tool_call');
  const genericShape = generic.map((entry) => `${entry.type} ${entry.item.tool}`);
  let toolUses = 1;
  if (name === 'codex-mcp-tool-success') {
    const [started, ...moreStarted] = items('item.started', 'mcp_tool_call');
    const [completed, ...moreCompleted] = items('item.completed', 'mcp_tool_call');
    assert(started && completed, `${name}: expected mcp_tool_call item.started and item.completed`);
    assert(
      !moreStarted.length && !moreCompleted.length,
      `${name}: expected exactly one mcp_tool_call pair`,
    );
    assert.equal(started.item.id, completed.item.id, `${name}: pair ids differ`);
    assert.equal(completed.item.server, 'fixture');
    assert.equal(completed.item.tool, 'echo');
    assert.equal(completed.item.status, 'completed');
    // Also under --refresh, which skips the comparison with the checked-in item types.
    assert(
      !entries.some((entry) => entry.item?.type?.startsWith('tool_search')) &&
        genericShape.every((shape) => shape === 'item.completed tool_search'),
      `${name}: the tool search has a new item shape; check that isCodexTool in src/harnesses/stream.ts still leaves it out`,
    );
  } else if (name === 'codex-tool-call-success') {
    // Codex 0.180.0 shows a tool without an item type of its own; older versions show nothing.
    if (generic.length) {
      assert.deepEqual(genericShape, ['item.started view_image', 'item.completed view_image']);
      assert.equal(generic[0].item.id, generic[1].item.id, `${name}: pair ids differ`);
    } else toolUses = 0;
  } else {
    const completed = items('item.completed', 'web_search');
    assert.equal(completed.length, 1, `${name}: expected one web_search item.completed`);
    assert.equal(completed[0].item.query, 'quiet-choir contract fixture');
    const started = items('item.started', 'web_search');
    for (const entry of started)
      assert.equal(entry.item.id, completed[0].item.id, `${name}: pair ids differ`);
    assert(
      api.requests.some((request) =>
        request.tools.some((tool) => tool.type === 'web_search' && tool.externalWebAccess === true),
      ),
      `${name}: the request did not offer live web search (web_search = "live")`,
    );
  }
  // The built stream parser must count the capture's one visible tool call.
  const parser = new HarnessStream('codex', false, 16 * 1024 * 1024, {
    signal: new AbortController().signal,
    runId: 'contract',
    stepId: name,
    attempt: 1,
    trackProcess: () => Promise.resolve({ release: () => Promise.resolve() }),
  });
  await parser.stdout(Buffer.from(result.stdout));
  await parser.finish();
  assert.equal(parser.diagnostics('')['toolUses'], toolUses, `${name}: HarnessStream toolUses`);
}
/**
 * Send one restricted call per `webSearch` mode and compare the search tool each request offers. The
 * loopback provider comes from `config`, because restricted isolation skips config.toml.
 */
async function assertWebSearchModes() {
  const offered = { unset: false, disabled: undefined, cached: false, live: true };
  for (const [mode, access] of Object.entries(offered)) {
    const cwd = join(directory, `web-search-${mode}`);
    const home = join(cwd, 'configuration');
    await mkdir(home, { recursive: true });
    const api = await fakeApi('codex-text-success');
    const request = {
      harness: 'codex',
      cwd,
      outputSchema: null,
      options: {
        prompt: 'Local contract fixture only.',
        skipGitRepoCheck: true,
        model: 'gpt-5.5',
        ...(mode === 'unset' ? {} : { webSearch: mode }),
        config: {
          model_provider: 'fixture',
          'model_providers.fixture.name': 'Local contract API',
          'model_providers.fixture.base_url': `${api.url}/v1`,
          'model_providers.fixture.wire_api': 'responses',
          'model_providers.fixture.env_key': 'QUIET_CHOIR_FAKE_API_KEY',
          'model_providers.fixture.requires_openai_auth': false,
          'model_providers.fixture.request_max_retries': 0,
        },
      },
    };
    const plan = new CliHarness().plan(request);
    const invocation = await materializeInvocation(plan, request);
    try {
      const result = await execute('codex', invocation.args, plan.stdin, cwd, {
        PATH: process.env['PATH'],
        HOME: cwd,
        TMPDIR: cwd,
        TERM: 'dumb',
        NO_COLOR: '1',
        CODEX_HOME: home,
        QUIET_CHOIR_FAKE_API_KEY: 'sk-quiet-choir-fake',
      });
      assert.equal(result.code, 0, `webSearch ${mode}: ${result.stderr}\n${result.stdout}`);
      const requests = api.requests.filter((sent) => sent.url.includes('responses'));
      assert(requests.length > 0, `webSearch ${mode}: no request reached the local API`);
      for (const sent of requests)
        assert.deepEqual(
          sent.tools
            .filter((tool) => tool.type === 'web_search')
            .map((tool) => tool.externalWebAccess),
          access === undefined ? [] : [access],
          `webSearch ${mode}: unexpected web_search tool`,
        );
    } finally {
      await invocation.dispose();
      await api.close();
    }
  }
  const version = await execute('codex', ['--version'], '', directory, {
    PATH: process.env['PATH'],
  });
  console.log(
    `${webSearchModes}: ${version.stdout.trim()}, ${Object.keys(offered).join(', ')} offer the documented tool`,
  );
}

try {
  // A program without a selected case is not needed.
  for (const [names, run] of review
    ? [
        [claudeReviewScenarios, runClaudeReviewContract],
        [codexReviewScenarios, runCodexReviewContract],
      ]
    : [])
    if (!selected || names.some((name) => selected.includes(name)))
      await run({ directory, execute, sanitize, refresh, selected });
  if (scenarios.includes(webSearchModes) && (!selected || selected.includes(webSearchModes)))
    await assertWebSearchModes();
  for (const name of (review ? [] : scenarios).filter(
    (name) => name !== webSearchModes && (!selected || selected.includes(name)),
  )) {
    const provider = name.startsWith('claude') ? 'claude' : 'codex';
    const cwd = join(directory, name);
    await mkdir(cwd);
    const config = join(cwd, 'configuration');
    await mkdir(config);
    const api = await fakeApi(name);
    // The ChatGPT login instead of a key. It also calls the ChatGPT backend, here on loopback.
    const chatgpt = name === 'codex-login-expired';
    const environment = {
      PATH: process.env['PATH'],
      HOME: cwd,
      TMPDIR: cwd,
      TERM: 'dumb',
      NO_COLOR: '1',
      ...(provider === 'claude'
        ? {
            CLAUDE_CONFIG_DIR: config,
            ANTHROPIC_BASE_URL: api.url,
            ANTHROPIC_API_KEY: 'sk-ant-quiet-choir-fake',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1',
            DISABLE_ERROR_REPORTING: '1',
            DISABLE_AUTOUPDATER: '1',
            // By default it tries for about three minutes, and waits for minutes each time.
            ...(name === 'claude-connection-lost' ? { CLAUDE_CODE_MAX_RETRIES: '1' } : {}),
            ...(name === 'claude-request-timeout'
              ? { CLAUDE_CODE_MAX_RETRIES: '0', API_TIMEOUT_MS: '3000' }
              : {}),
            ...(name === 'claude-stream-idle'
              ? { CLAUDE_CODE_MAX_RETRIES: '0', CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: '10000' }
              : {}),
          }
        : {
            CODEX_HOME: config,
            ...(chatgpt
              ? { CODEX_REFRESH_TOKEN_URL_OVERRIDE: `${api.url}/oauth/token` }
              : { QUIET_CHOIR_FAKE_API_KEY: 'sk-quiet-choir-fake' }),
          }),
    };
    if (provider === 'codex')
      await writeFile(
        join(config, 'config.toml'),
        // Top-level keys must precede the first table. These calls inherit the user configuration,
        // where Codex would sync its curated plugins from github.com; this keeps them on loopback.
        `model_provider = "fixture"\nmodel = "gpt-5.5"\n${chatgpt ? `chatgpt_base_url = "${api.url}/backend-api"\ncli_auth_credentials_store = "file"\n` : ''}${name === 'codex-web-search-success' ? 'web_search = "live"\n' : ''}[features]\nplugins = false\n[model_providers.fixture]\nname = "Local contract API"\nbase_url = "${api.url}/v1"\nwire_api = "responses"\n${chatgpt ? 'requires_openai_auth = true' : 'env_key = "QUIET_CHOIR_FAKE_API_KEY"\nrequires_openai_auth = false'}\nrequest_max_retries = 0\nstream_max_retries = 2\n${name === 'codex-mcp-tool-success' ? `[mcp_servers.fixture]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(mcpServerPath)}]\n` : ''}`,
      );
    if (chatgpt)
      await writeFile(join(config, 'auth.json'), JSON.stringify(expiredLogin()), { mode: 0o600 });
    if (name === 'codex-tool-call-success')
      await writeFile(
        join(cwd, 'image.png'),
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          'base64',
        ),
      );
    const structured =
      name.includes('structured') ||
      name === 'claude-turn-limit' ||
      name === 'codex-invalid-schema';
    const request = {
      harness: provider,
      cwd,
      outputSchema: structured ? schema : null,
      options:
        provider === 'claude'
          ? {
              prompt: 'Local contract fixture only.',
              tools: [],
              allowedTools: [],
              model: 'haiku',
              // Claude gives up on structured output after five wrong answers.
              maxTurns: name === 'claude-structured-retries' ? 20 : 2,
              maxBudgetUsd: 0.05,
              mcpServers: {},
              strictMcpConfig: true,
              settings: { disableAllHooks: true },
            }
          : {
              prompt: 'Local contract fixture only.',
              isolation: 'inherit',
              skipGitRepoCheck: true,
              model: 'gpt-5.5',
            },
    };
    const plan = new CliHarness().plan(
      request,
      stream && provider === 'claude' ? { sessionId: requestedSessionId } : undefined,
    );
    const invocation = await materializeInvocation(plan, request);
    if (!stream && provider === 'claude') {
      // Keep the historical envelope fixtures alongside the current streaming contract.
      invocation.args[invocation.args.indexOf('--output-format') + 1] = 'json';
      invocation.args.splice(invocation.args.indexOf('--verbose'), 1);
    }
    try {
      const versionResult = await execute(provider, ['--version'], '', cwd, environment);
      const version = /\b\d+\.\d+\.\d+\b/u.exec(versionResult.stdout)?.[0];
      assert(version, 'Missing CLI version');
      const result = await execute(provider, invocation.args, plan.stdin, cwd, environment);
      if (stream && provider === 'claude') {
        const events = result.stdout
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => JSON.parse(line));
        const init = events.find((event) => event.type === 'system' && event.subtype === 'init');
        const terminal = events.findLast((event) => event.type === 'result');
        assert.equal(
          init?.session_id,
          requestedSessionId,
          'Requested session ID must work with --no-session-persistence.',
        );
        assert.equal(terminal?.session_id, requestedSessionId);
        if (name === 'claude-structured-success')
          assert.deepEqual(terminal.structured_output, { answer: 'captured answer' });
      }
      const parsed =
        provider === 'claude' ? parseClaude(result.stdout, structured) : parseCodex(result.stdout);
      const success = name.endsWith('-success');
      assert.equal(result.code, success ? 0 : 1, `${name}: ${result.stderr}\n${result.stdout}`);
      assert.equal(
        parsed.kind,
        success ? 'success' : 'failure',
        `${name}: ${JSON.stringify(parsed)}`,
      );
      assert(
        api.requests.some((request) => /messages|responses/u.test(request.url)),
        'No request reached the isolated local API',
      );
      if (name === 'claude-turn-limit') assert.equal(parsed.failure.subtype, 'error_max_turns');
      if (name === 'claude-structured-retries')
        assert.equal(parsed.failure.subtype, 'error_max_structured_output_retries');
      if (name === 'codex-invalid-schema') assert.match(result.stdout, /invalid_json_schema/u);
      const kind = success
        ? undefined
        : new HarnessError({
            harness: provider,
            exit: { code: result.code, signal: result.signal },
            failure: parsed.failure,
            reason: parsed.failure.reason,
            stderr: result.stderr,
            stdout: '',
          }).kind;
      let failureText;
      if (Object.hasOwn(codexHttpFailures, name)) {
        let expectedKind;
        [failureText, expectedKind] = codexHttpFailures[name];
        if (name === 'codex-unknown-model' && result.stdout.includes('unexpected status')) {
          failureText = `unexpected status 404 Not Found: ${failureText}`;
          expectedKind = 'invalid-request';
        }
        assert(
          parsed.failure.reason.startsWith(failureText),
          `${name}: Codex prints another message: ${parsed.failure.reason}`,
        );
        assert.equal(kind, expectedKind, `${name}: ${parsed.failure.reason}`);
      }
      if (Object.hasOwn(brokenAnswers, name)) {
        let expectedKind;
        [failureText, expectedKind] = brokenAnswers[name];
        assert(
          parsed.failure.reason.startsWith(failureText),
          `${name}: ${provider} prints another message: ${parsed.failure.reason}`,
        );
        assert.equal(kind, expectedKind, `${name}: ${parsed.failure.reason}`);
      }
      if (name === 'codex-reconnect-success')
        assert(parsed.response.warnings.some((warning) => /Reconnecting/u.test(warning)));
      if (name === 'codex-usage-success') {
        const terminal = result.stdout
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .findLast((entry) => entry.type === 'turn.completed');
        assert.deepEqual(terminal.usage, {
          input_tokens: 100,
          cached_input_tokens: 40,
          cache_write_input_tokens: 20,
          output_tokens: 30,
          reasoning_output_tokens: 12,
        });
      }
      if (tools) await assertToolCapture(name, result, api);
      if (success && structured)
        assert.deepEqual(JSON.parse(parsed.response.text), { answer: 'captured answer' });
      const capture = {
        provider,
        version,
        code: result.code,
        signal: result.signal,
        structured,
        ...(stream
          ? { stream: true, ...(provider === 'claude' ? { requestedSessionAccepted: true } : {}) }
          : {}),
        stdout: sanitize(result.stdout),
        stderr: sanitize(result.stderr),
        ...(success
          ? {}
          : {
              expected: {
                reason:
                  failureText ??
                  (name === 'claude-turn-limit'
                    ? 'Reached maximum number of turns'
                    : name === 'claude-structured-retries'
                      ? 'Failed to provide valid structured output'
                      : name === 'claude-api-error'
                        ? 'Contract fixture API error'
                        : 'Invalid schema for response_format'),
                terminalReason: parsed.failure.terminalReason,
                apiStatus: parsed.failure.apiStatus,
                kind,
              },
            }),
      };
      const captureDirectory = new URL(
        `./fixtures/${tools ? 'harness-tools' : usage ? 'harness-usage' : stream ? 'harness-stream' : 'harness'}/`,
        import.meta.url,
      );
      if (refresh) await mkdir(captureDirectory, { recursive: true });
      const path = new URL(`${name}.json`, captureDirectory);
      if (refresh) await writeFile(path, JSON.stringify(capture, null, 2) + '\n');
      else {
        const previous = JSON.parse(await readFile(path, 'utf8'));
        assert.equal(previous.code, result.code, `${name}: process contract drift`);
        if (tools)
          assert.deepEqual(
            toolShape(result.stdout),
            toolShape(previous.stdout),
            `${name}: Codex item types or events drifted from the checked-in capture`,
          );
        if (previous.version !== version)
          console.error(
            `Version drift: ${provider} ${previous.version} -> ${version}; use --refresh after reviewing captures.`,
          );
      }
      console.log(
        `${name}: ${provider}@${version}, exit ${result.code}, ${api.requests.length} local requests${refresh ? ', capture refreshed' : ''}`,
      );
    } finally {
      await invocation.dispose();
      await api.close();
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
