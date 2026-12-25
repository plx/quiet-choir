import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  ClaudeProtocol,
  CodexProtocol,
  parseClaude,
  parseCodex,
  type ProtocolOutcome,
} from '../src/harnesses/protocol.js';
import { HarnessError } from '../src/index.js';
import { errorKind } from '../src/workflow/runtime/step-error.js';
import { irrelevantLine, ProtocolLines } from '../src/harnesses/lines.js';
import { claudeUsage } from '../src/harnesses/usage.js';

// Real implementations, with calls counted.
vi.mock('../src/harnesses/usage.js', { spy: true });

it.each([
  'claude-text-success',
  'claude-structured-success',
  'claude-turn-limit',
  'claude-structured-retries',
  'claude-api-error',
  'codex-text-success',
  'codex-structured-success',
  'codex-invalid-schema',
  'codex-reconnect-success',
])(
  'consumes captured %s incrementally and ignores unrelated events after the result',
  async (name) => {
    const fixture = JSON.parse(
      await readFile(new URL(`./fixtures/harness-stream/${name}.json`, import.meta.url), 'utf8'),
    ) as {
      stdout: string;
      structured: boolean;
      expected?: {
        reason: string;
        terminalReason: string | null;
        apiStatus: number | null;
        kind?: string;
      };
    };
    const lines = fixture.stdout.split('\n').filter(Boolean);
    const state = name.startsWith('claude')
      ? new ClaudeProtocol(fixture.structured)
      : new CodexProtocol();
    let firstSession: string | null = null;
    for (const line of lines) {
      state.feed(JSON.parse(line) as Record<string, unknown>);
      firstSession ??= state.sessionId;
    }
    expect(firstSession).toBeTruthy();
    state.feed({ type: 'system', subtype: 'session_state_changed' });
    if (name.startsWith('codex'))
      state.feed({ type: 'thread.started', thread_id: 'later-unrelated-thread' });
    const outcome = state.finish();
    if (name.endsWith('success')) {
      expect(outcome.kind).toBe('success');
      if (outcome.kind !== 'success') throw new Error('Expected captured success');
      expect(outcome.response.sessionId).toBe(firstSession);
      expect(outcome.response.usage.inputTokens).toBeGreaterThan(0);
      if (fixture.structured)
        expect(JSON.parse(outcome.response.text)).toEqual({ answer: 'captured answer' });
      else expect(outcome.response.text).toContain('hello from captured');
      if (name.includes('reconnect'))
        expect(outcome.response.warnings?.some((value) => value.includes('Reconnecting'))).toBe(
          true,
        );
    } else {
      expect(outcome.kind).toBe('failure');
      if (outcome.kind !== 'failure') throw new Error('Expected captured failure');
      // The kind belongs to the error that the adapter builds; test/harness-failures.test.ts checks it.
      const expected = { ...fixture.expected };
      delete expected.kind;
      expect(outcome.failure).toMatchObject({
        ...expected,
        reason: expect.stringContaining(
          fixture.expected?.reason ?? 'missing expectation',
        ) as unknown,
        sessionId: firstSession,
      });
    }
    expect(state.retainedBytes).toBeLessThan(8192);
    // Buffered lines and the terminal envelope alone classify exactly as the stream did.
    if (name.startsWith('claude'))
      for (const stdout of [fixture.stdout, lines.at(-1) ?? ''])
        expect(parseClaude(stdout, fixture.structured)).toEqual(outcome);
  },
);

it('keeps the answer that Claude refused last when it gives up on structured output', async () => {
  const { stdout } = JSON.parse(
    await readFile(
      new URL('./fixtures/harness-stream/claude-structured-retries.json', import.meta.url),
      'utf8',
    ),
  ) as { stdout: string };
  const events = stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const read = (structured: boolean, list: typeof events) => {
    const state = new ClaudeProtocol(structured);
    for (const event of list) state.feed(event);
    const outcome = state.finish();
    if (outcome.kind !== 'failure') throw new Error('Expected captured failure');
    return { text: state.text, failure: outcome.failure };
  };
  const { text, failure } = read(true, events);
  expect(text).toBe('{"answer":42}');
  // Claude's own error text names the broken rule.
  expect(failure.reason).toContain('/answer: must be string');
  const error = new HarnessError({
    harness: 'claude',
    exit: { code: 1, signal: null },
    failure,
    reason: failure.reason,
    stderr: '',
    stdout: '',
    rawText: text,
  });
  expect(error).toMatchObject({ kind: 'schema', rawText: '{"answer":42}' });
  // An accepted answer is no evidence of a failure, and neither is another subtype.
  const result = events.at(-1) ?? {};
  const accepted = [
    ...events.slice(0, 3),
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_fixture' }] } },
    result,
  ];
  expect(read(true, accepted).text).toBeNull();
  const turns = [...events.slice(0, -1), { ...result, subtype: 'error_max_turns' }];
  expect(read(true, turns).text).toBeNull();
});

const claudeResult = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'hello',
  session_id: 'terminal',
  modelUsage: { haiku: { inputTokens: 7, outputTokens: 3, costUSD: 0.01 } },
  total_cost_usd: 0.01,
};
const claudeResultUsage = { inputTokens: null, outputTokens: 3, costUsd: 0.01 };

// Success and failure carry the usage too: a step records theirs ahead of the stream's.
it.each([
  ['text', false, {}, { kind: 'success', response: { text: 'hello', usage: claudeResultUsage } }],
  [
    'structured',
    true,
    { structured_output: { answer: 42 } },
    { kind: 'success', response: { text: '{"answer":42}', usage: claudeResultUsage } },
  ],
  [
    'failed',
    false,
    { subtype: 'error_max_turns', errors: ['maximum turns reached'] },
    { kind: 'failure', failure: { reason: 'maximum turns reached', usage: claudeResultUsage } },
  ],
  [
    'malformed',
    false,
    { result: 4 },
    { kind: 'unparseable', reason: 'Claude result is missing final text.' },
  ],
] as const)(
  'classifies a decoded %s Claude result without re-encoding it or computing its usage twice',
  (_name, structured, changes, expected) => {
    // Not enumerable and on the envelope only, so encoding a payload inside it stays allowed.
    const event = Object.defineProperty({ ...claudeResult, ...changes }, 'toJSON', {
      value: () => {
        throw new Error('The decoded envelope was serialized.');
      },
    });
    vi.mocked(claudeUsage).mockClear();
    const state = new ClaudeProtocol(structured);
    state.feed(event);
    const outcome = state.finish();
    expect(outcome).toMatchObject(expected);
    expect(claudeUsage).toHaveBeenCalledTimes(1);
    expect(state.usage).toMatchObject(claudeResultUsage);
  },
);

it('keeps the session, usage and text of a malformed Claude result past later events', () => {
  const state = new ClaudeProtocol(true);
  // Plain values: a mismatch on the instance itself fails on its private fields, showing no diff.
  const retained = () => ({ sessionId: state.sessionId, text: state.text, usage: state.usage });
  const malformed = {
    kind: 'unparseable',
    reason: 'Claude did not return structured_output for the requested schema.',
  };
  state.feed({ type: 'system', subtype: 'init', session_id: 'first' });
  state.feed({ ...claudeResult, future: 'x'.repeat(65536) });
  state.feed({ type: 'system', subtype: 'session_state_changed', session_id: 'later' });
  expect(state.finish()).toEqual(malformed);
  expect(retained()).toMatchObject({ sessionId: 'first', text: 'hello', usage: { costUsd: 0.01 } });
  // Only the outcome is retained, never the envelope it came from.
  expect(state.retainedBytes).toBeLessThan(2048);
  // A later result replaces the outcome, with its own session and usage; the first session stays.
  state.feed({ ...claudeResult, structured_output: null, total_cost_usd: 0.02 });
  expect(state.finish()).toMatchObject({
    kind: 'success',
    response: { text: 'null', sessionId: 'terminal', usage: { costUsd: 0.02 } },
  });
  expect(retained()).toMatchObject({ sessionId: 'first', text: 'null', usage: { costUsd: 0.02 } });
  // So does a malformed one: an earlier answer never stands in for it.
  state.feed({ ...claudeResult, total_cost_usd: 0.03 });
  expect(state.finish()).toEqual(malformed);
  expect(retained()).toMatchObject({ sessionId: 'first', text: 'hello', usage: { costUsd: 0.03 } });
});

it('frames split UTF-8, CRLF and a final line without newline', async () => {
  const lines: string[] = [];
  const reader = new ProtocolLines(
    1024,
    (line) => {
      lines.push(line.trim());
    },
    () => false,
  );
  const bytes = Buffer.from('\r\n{"text":"é🙂"}\r\n{"last":true}');
  for (const byte of bytes) await reader.feed(Uint8Array.of(byte));
  await reader.finish();
  expect(lines).toEqual(['{"text":"é🙂"}', '{"last":true}']);
});

it('discards a nine-MiB command line while preserving the final message and usage', async () => {
  const state = new CodexProtocol();
  let skipped = 0;
  const reader = new ProtocolLines(
    1024,
    (line) => {
      state.feed(JSON.parse(line) as Record<string, unknown>);
    },
    (prefix) => {
      if (!irrelevantLine('codex', prefix)) return false;
      skipped++;
      return true;
    },
  );
  await reader.feed(
    Buffer.from(
      '{"type":"thread.started","thread_id":"early"}\n{"type":"item.completed","item":{"id":"1","type":"command_execution","aggregated_output":"',
    ),
  );
  const block = Buffer.from('x'.repeat(65536));
  for (let i = 0; i < 144; i++) await reader.feed(block);
  await reader.feed(
    Buffer.from(
      '"}}\n{"type":"item.completed","item":{"type":"agent_message","text":"final"}}\n{"type":"turn.completed","usage":{"input_tokens":2,"output_tokens":1}}\n',
    ),
  );
  await reader.finish();
  expect(skipped).toBe(1);
  expect(state.finish()).toMatchObject({
    kind: 'success',
    response: { text: 'final', sessionId: 'early', usage: { inputTokens: 2, outputTokens: 1 } },
  });
  expect(state.retainedBytes).toBeLessThan(1024);
});

it('fails oversized essential or unclassifiable lines instead of silently dropping answers', async () => {
  for (const prefix of [
    '{"type":"result","result":"',
    '{"type":"item.completed","item":{"type":"agent_message","text":"',
    '{"type":"unknown","text":"',
  ]) {
    const reader = new ProtocolLines(
      128,
      () => undefined,
      (value) => irrelevantLine('codex', value) || irrelevantLine('claude', value),
    );
    await expect(reader.feed(Buffer.from(prefix + 'x'.repeat(256)))).rejects.toMatchObject({
      code: 'QUIET_CHOIR_OUTPUT_LIMIT',
      message: expect.stringContaining('maxRetainedBytes') as unknown,
    });
  }
  expect(
    irrelevantLine(
      'codex',
      '{"text":"\\"type\\":\\"item.completed\\",\\"item\\":{\\"type\\":\\"command_execution\\"}',
    ),
  ).toBe(false);
});

async function capture(name: string): Promise<{ stdout: string; stderr: string }> {
  return JSON.parse(
    await readFile(new URL(`./fixtures/harness/${name}.json`, import.meta.url), 'utf8'),
  ) as { stdout: string; stderr: string };
}

function codex(events: readonly Record<string, unknown>[]): ProtocolOutcome {
  const state = new CodexProtocol();
  for (const event of events) state.feed(event);
  return state.finish();
}

function failureKind(outcome: ProtocolOutcome): string | undefined {
  if (outcome.kind !== 'failure') throw new Error(`Expected a failure, got ${outcome.kind}`);
  return outcome.failure.kind;
}

const started = { type: 'thread.started', thread_id: 'thread' };
const reconnect = (n: number) => ({
  type: 'error',
  message: `Reconnecting... ${String(n)}/3 (rate limit exceeded: Rate limit reached)`,
});

it('classifies captured Codex rate limits and invalid requests in the protocol layer', async () => {
  expect(failureKind(parseCodex((await capture('codex-rate-limit')).stdout))).toBe('rate-limit');
  const effort = parseCodex((await capture('codex-invalid-effort')).stdout);
  expect(failureKind(effort)).toBe('invalid-request');
  // The outer envelope's generic `"type": "error"` does not mask the innermost type.
  expect(effort).toMatchObject({ failure: { apiStatus: 400 } });
});

it('classifies a notice-only Codex failure after rate-limit reconnects as rate-limit', () => {
  expect(failureKind(codex([started, reconnect(1), reconnect(2), reconnect(3)]))).toBe(
    'rate-limit',
  );
  // An unrelated reconnect reason, or a missing prefix, is not a rate limit.
  expect(
    failureKind(
      codex([started, { type: 'error', message: 'Reconnecting... 1/3 (stream closed)' }]),
    ),
  ).toBeUndefined();
  expect(
    failureKind(
      codex([started, { type: 'error', message: 'Retrying... 1/3 (rate limit exceeded: x)' }]),
    ),
  ).toBeUndefined();
});

it('keeps a different terminal error after rate-limit reconnects unclassified by prose', () => {
  const outcome = codex([
    started,
    reconnect(1),
    reconnect(2),
    { type: 'turn.failed', error: { message: 'stream disconnected before completion' } },
  ]);
  expect(failureKind(outcome)).toBeUndefined();
  // Only a fixed prefix counts: the phrase quoted later in an unrelated error does not.
  expect(
    failureKind(
      codex([
        started,
        {
          type: 'turn.failed',
          error: { message: 'tool failed: output said "rate limit exceeded"' },
        },
      ]),
    ),
  ).toBeUndefined();
  expect(
    failureKind(
      codex([started, { type: 'turn.failed', error: { message: 'Rate Limit Exceeded: quota' } }]),
    ),
  ).toBe('rate-limit');
});

it('classifies a Codex rate limit through HarnessError while plain messages stay unknown', () => {
  const outcome = codex([
    started,
    { type: 'turn.failed', error: { message: 'rate limit exceeded' } },
  ]);
  if (outcome.kind !== 'failure') throw new Error('Expected failure');
  const error = new HarnessError({
    harness: 'codex',
    exit: { code: 1, signal: null },
    failure: outcome.failure,
    reason: outcome.failure.reason,
    stderr: '',
    stdout: '',
  });
  expect(errorKind(error)).toBe('rate-limit');
  expect(errorKind(new Error('rate limit exceeded: Rate limit reached'))).toBe('unknown');
});

/** The status and kind of a run in which Codex printed `message` as its terminal error. */
function terminal(message: string): { status: number | null; kind: string } {
  const outcome = codex([
    started,
    { type: 'item.completed', item: { type: 'agent_message', text: 'unexpected status 403 x' } },
    { type: 'error', message },
    { type: 'turn.failed', error: { message } },
  ]);
  if (outcome.kind !== 'failure') throw new Error('Expected failure');
  const { kind } = new HarnessError({
    harness: 'codex',
    exit: { code: 1, signal: null },
    failure: outcome.failure,
    reason: outcome.failure.reason,
    stderr: '',
    stdout: '',
  });
  return { status: outcome.failure.apiStatus, kind };
}

// What codex-cli 0.157.1 and 0.180.0 print when a loopback API answers with the status, shortened.
it.each([
  ['unexpected status 401 Unauthorized: Incorrect API key, url: http://x', 401, 'authentication'],
  ['unexpected status 403 Forbidden: Forbidden (fake), url: http://x', 403, 'permission'],
  ['unexpected status 404 Not Found: No such route, url: http://x', 404, 'invalid-request'],
  ['unexpected status 408 Request Timeout: Unknown error, url: http://x', 408, 'timeout'],
  ['unexpected status 422 Unprocessable Entity: Unknown error', 422, 'invalid-request'],
  ['unexpected status 501 Not Implemented: Unknown error', 501, 'unknown'],
  ['unexpected status 503 Service Unavailable: Unknown error', 503, 'overloaded'],
  ['unexpected status 504 Gateway Timeout: Unknown error', 504, 'timeout'],
  ['unexpected status 529 <unknown status code>: Overloaded (fake)', 529, 'overloaded'],
  ['exceeded retry limit, last status: 429 Too Many Requests, request id: req', 429, 'rate-limit'],
  ['Selected model is at capacity. Please try a different model.', null, 'overloaded'],
  // Each plan has its own ending, and one form names the limited model (#906).
  [
    'You’ve hit your usage limit. Upgrade to Pro (https://x) or try again at 5 PM.',
    null,
    'rate-limit',
  ],
  ['You’ve hit your usage limit for some-model. Switch to another model now.', null, 'rate-limit'],
])('reads the HTTP status that Codex prints: %s', (message, status, kind) => {
  expect(terminal(message)).toEqual({ status, kind });
});

it.each([
  'stream disconnected before completion: unexpected status 429 Too Many Requests: x',
  'The server said: exceeded retry limit, last status: 429 Too Many Requests',
  'unexpected status 4290 x',
  // A message in JSON is the server's own body.
  JSON.stringify({ error: { message: 'unexpected status 429 Too Many Requests: x' } }),
  'Error: Selected model is at capacity. Please try a different model.',
  'Selected model is at capacity. Please try a different model. Or so the tool said.',
  'The server said: You’ve hit your usage limit.',
  // Waiting does not fix a spent quota, credit or spend cap (#906).
  'Quota exceeded. Check your plan and billing details.',
  'Your workspace is out of credits. Add credits to continue.',
  'You hit your spend cap set in your workspace. Increase your spend cap to continue.',
  // The login server failed, which does not say that the login is spent (#791).
  'Failed to refresh token: 500 Internal Server Error',
  'The server said: Your access token could not be refreshed. Please log out and sign in again.',
  'Not logged in. Run `codex login` or set CODEX_API_KEY.',
  // Codex says the same words before a failure that the server reports in the stream (#950).
  'stream disconnected before completion: The server had an error while processing your request.',
  'stream disconnected before completion: idle timeout waiting for SSE',
  'The server said: stream disconnected before completion: error sending request',
])('reads no status or kind from other text: %s', (message) => {
  expect(terminal(message)).toEqual({ status: null, kind: 'unknown' });
});

// A ChatGPT login that Codex cannot renew (#791).
it.each([
  'Your access token could not be refreshed. Please log out and sign in again.',
  'Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.',
  'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
  'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
  'Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.',
  'Your authentication session could not be refreshed automatically. Please log out and sign in again.',
])('classifies a login that Codex cannot renew: %s', (message) => {
  expect(terminal(message)).toEqual({ status: null, kind: 'authentication' });
});

// What codex-cli 0.157.1, 0.160.0 and 0.180.0 print on loopback when the server cuts the connection
// before it answers, inside an answer, or ends an answer too early (#950).
it.each([
  'stream disconnected before completion: error sending request',
  'stream disconnected before completion: Transport error: network error: error decoding response body',
  'stream disconnected before completion: stream closed before response.completed',
])('classifies a connection that Codex lost: %s', (message) => {
  expect(terminal(message)).toEqual({ status: null, kind: 'network' });
});

it('classifies a Codex that ended while it waited for the network', () => {
  const waiting = {
    type: 'error',
    message: 'Reconnecting... waiting for network (Connection failed: error sending request)',
  };
  const answer = { type: 'item.completed', item: { type: 'agent_message', text: 'x' } };
  expect(failureKind(codex([started, waiting, waiting]))).toBe('network');
  // It went on, so something else ended it.
  expect(failureKind(codex([started, waiting, answer]))).toBeUndefined();
  expect(codex([started, waiting, answer, { type: 'turn.completed' }]).kind).toBe('success');
});

describe('a failure that Claude names itself (#950, #962)', () => {
  const kindOf = (fields: Record<string, unknown>) =>
    failureKind(
      parseClaude(
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: true,
          terminal_reason: 'api_error',
          api_error_status: null,
          result: 'API Error: Something else',
          ...fields,
        }),
        false,
      ),
    );

  it.each([
    ['connection_failed', 'network'],
    ['computer_slept', 'network'],
    ['request_timeout', 'timeout'],
    ['no_response', 'timeout'],
    ['stream_idle_timeout', 'timeout'],
    ['usage_limit_reached', 'rate-limit'],
    ['unexpected_response', undefined],
    ['tls_untrusted_ca', undefined],
    ['a_newer_value', undefined],
    [null, undefined],
    [['connection_failed'], undefined],
  ])('reads the field api_error %j as %s', (value, kind) => {
    expect(kindOf({ api_error: value })).toBe(kind);
  });

  // 2.1.283 and 2.1.290 have no such field. 2.1.283 printed these sentences without a login, on
  // loopback; it has the fourth one too, which only newer versions printed.
  it.each([
    'Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)',
    'Connection dropped (ECONNRESET)',
    "Can't reach the API server — check your internet or DNS (EAI_AGAIN)",
    'No internet route — check your connection or VPN (ENETUNREACH)',
    "Couldn't connect through your proxy (ERR_PROXY_TUNNEL) — the proxy refused the tunnel: check its credentials and that it allows this host",
    'Connection to the API was lost (ECONNRESET). This is usually temporary — try again.',
  ])('reads the sentence of an older version: %s', (sentence) => {
    const result = `API Error: ${sentence}`;
    expect(kindOf({ result })).toBe('network');
    // The field wins over the sentence, and so does a status.
    expect(kindOf({ result, api_error: 'unexpected_response' })).toBeUndefined();
    expect(kindOf({ result, api_error_status: 500 })).toBeUndefined();
    expect(kindOf({ result, terminal_reason: 'completed' })).toBeUndefined();
    expect(kindOf({ result: `The tool said: ${result}` })).toBeUndefined();
  });

  // 2.1.283 printed both, and 2.1.335 and 2.1.358 the second one, on loopback.
  it.each(['Request timed out', 'API Error: stream idle: no bytes for 180000ms'])(
    'reads a time limit without the field: %s',
    (result) => {
      expect(kindOf({ result })).toBe('timeout');
      expect(kindOf({ result, api_error: 'unexpected_response' })).toBeUndefined();
      expect(kindOf({ result, api_error_status: 500 })).toBeUndefined();
      expect(kindOf({ result: `The tool said: ${result}` })).toBeUndefined();
    },
  );

  it('keeps other sentences unknown', () => {
    for (const sentence of [
      'Unable to connect to API. Check your internet connection',
      'Unable to connect to API: SSL certificate has expired',
      'Connection refused by the reviewer (me)',
      'Request timed out',
    ])
      expect(kindOf({ result: `API Error: ${sentence}` })).toBeUndefined();
  });
});

// What codex-cli 0.180.0 and 0.157.1 print when they are to go on with a conversation (#23).
it.each<[string, string, string]>([
  [
    'its file cannot be read',
    'failed to read thread: thread-store internal error: failed to read session metadata /h/r.jsonl: rollout at /h/r.jsonl is empty (code -32603)',
    'invalid-request',
  ],
  ['it is not there', 'no rollout found for thread id 01a2 (code -32600)', 'invalid-request'],
  [
    // The conversation is still good.
    'the session does not start',
    'error resuming thread: Fatal error: Failed to initialize session: required MCP servers failed to initialize: down: No such file or directory (os error 2) (code -32603)',
    'protocol',
  ],
])('classifies a conversation that Codex cannot go on with: %s', (_name, text, kind) => {
  const line = `thread/resume failed: ${text}`;
  const stderr = `Warning: x\nError: thread/resume: ${line}\n`;
  const outcome = new CodexProtocol().finish(stderr);
  if (kind === 'protocol') expect(outcome.kind).toBe('unparseable');
  else expect(outcome).toMatchObject({ kind: 'failure', failure: { reason: line, kind } });
  const state = new CodexProtocol();
  state.feed(started);
  expect(state.finish(stderr).kind).toBe('unparseable');
});

it('reads a missing Codex login from stderr only when Codex sent no event', async () => {
  const { stderr } = await capture('codex-not-logged-in');
  expect(new CodexProtocol().finish(stderr)).toMatchObject({
    kind: 'failure',
    failure: {
      reason: 'Not logged in. Run `codex login` or set CODEX_API_KEY.',
      kind: 'authentication',
    },
  });
  expect(new CodexProtocol().finish('tool: Error: Not logged in. x').kind).toBe('unparseable');
  const state = new CodexProtocol();
  state.feed(started);
  expect(state.finish(stderr).kind).toBe('unparseable');
});

it('takes the status that Codex wrote over one that the server quotes', () => {
  expect(
    terminal('unexpected status 401 Unauthorized: unexpected status 429 Too Many Requests: x'),
  ).toEqual({ status: 401, kind: 'authentication' });
});

it("classifies Claude's unrecognized-model stderr tag as invalid-request", async () => {
  const unknown = await capture('claude-unknown-model');
  const envelope = JSON.parse(unknown.stdout) as Record<string, unknown>;
  // Without a status, only the CLI's own stderr tag classifies the failure.
  delete envelope['api_error_status'];
  const state = new ClaudeProtocol(false);
  state.feed(envelope);
  expect(failureKind(state.finish())).toBeUndefined();
  expect(failureKind(state.finish(unknown.stderr))).toBe('invalid-request');
  expect(failureKind(state.finish('log: [claude-code:unrecognized_model] quoted'))).toBeUndefined();
  expect(failureKind(state.finish('other warning\n[claude-code:unrecognized_model] {}'))).toBe(
    'invalid-request',
  );
});

it('classifies the live rate-limit capture exactly as the same stream without its rate_limit_event', async () => {
  const { stdout } = await capture('claude-rate-limit-success');
  const lines = stdout.split('\n').filter(Boolean);
  const events = lines.filter((line) => line.includes('"type":"rate_limit_event"'));
  expect(events).toHaveLength(1);
  const feed = (input: readonly string[]): ProtocolOutcome => {
    const state = new ClaudeProtocol(false);
    for (const line of input) state.feed(JSON.parse(line) as Record<string, unknown>);
    return state.finish();
  };
  const outcome = feed(lines);
  expect(outcome).toMatchObject({ kind: 'success', response: { text: 'ok' } });
  expect(outcome).toEqual(feed(lines.filter((line) => !events.includes(line))));
  expect(parseClaude(stdout, false)).toEqual(outcome);
});
