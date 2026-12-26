#!/usr/bin/env node
// A fake Claude Code or Codex that keeps its conversation on disk as the real one does: in the same
// folder, under the same name, with the same lines about cost. A continued session needs the file of
// the earlier one, and prints a running total. test/report-contract.mjs checks the real programs.
//
// QUIET_CHOIR_FAKE_SESSIONS is `{ program, log, sessions, version? }`. `sessions` has the turns of
// each attempt; a turn costs one token, and one dollar with Claude Code:
//   { sh: command }     run it in the working directory, at no cost
//   { report: value }   hand in an answer through the report tool, and wait for the verdict; an accepted
//                       one ends the session, unless the turn has `stay`
//   { text }            the last message, which is JSON for a call with answerBy 'native'
//   { fail: message }   an error of the model's API, with `status` 400 unless it says another
//   { limit: true }     Claude Code's own turn limit
//   { hang: true }      keep running until stopped
//   { die: true }       end at once, as after SIGKILL
//   { early: line }     end with this line on stderr before the session begins; the first turn only
// `log` gets a line for each start: what the program was told, its arguments, its directory and the
// files there. `<log>-hangs` gets a letter for each session that hangs now. `told` in place of `log`
// names the marker file of the conformance suite.
import { execSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const {
  program,
  log,
  told: marker,
  sessions,
  version,
} = JSON.parse(process.env['QUIET_CHOIR_FAKE_SESSIONS']);
const claude = program === 'claude';
const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log(version ?? (claude ? '2.1.300 (fake)' : 'codex-cli 0.170.0'));
  process.exit(0);
}
// Like cappedHang of test/setup/hang.ts: never outlive a killed test by much.
setTimeout(() => process.exit(1), 600_000).unref();
const print = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const after = (flag) => argv[argv.indexOf(flag) + 1];
const config = (key) => argv.findLast((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1);

let told = '';
for await (const chunk of process.stdin) told += chunk;
const attempt = Number(process.env['QUIET_CHOIR_ATTEMPT']);

const home = process.env[claude ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'];
const continues = claude ? argv.includes('--resume') : argv.includes('resume');
const from = continues ? after(claude ? '--resume' : 'resume') : undefined;
if (log)
  appendFileSync(
    log,
    `${JSON.stringify({ attempt, told, argv, cwd: process.cwd(), files: readdirSync('.').sort() })}\n`,
  );
if (marker) writeFileSync(marker, JSON.stringify({ session: from ?? null, message: told }));
/** The folder with the conversations. For Codex it can be a link, which only its own name follows. */
const kept = claude ? 'projects' : 'sessions';
const found = continues
  ? readdirSync(join(home, kept), { recursive: true }).find((name) =>
      name.endsWith(`${from}.jsonl`),
    )
  : undefined;
const earlier = found && join(kept, found);
const [first] = sessions[attempt - 1] ?? [];
if (first?.early) {
  console.error(first.early);
  process.exit(1);
}
const text = earlier ? readFileSync(join(home, earlier), 'utf8').trim() : '';
if (continues && text === '') {
  // The real texts for a conversation that is not there, or that cannot be read.
  const missing = `No conversation found with session ID: ${from}`;
  if (claude)
    print({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      num_turns: 0,
      session_id: after('--session-id'),
      errors: [missing],
    });
  console.error(
    claude
      ? missing
      : `Error: thread/resume: thread/resume failed: ${earlier ? `failed to read thread: rollout at ${earlier} is empty (code -32603)` : `no rollout found for thread id ${from} (code -32600)`}`,
  );
  process.exit(1);
}
const lines = text ? text.split('\n') : [];
const session = claude ? after('--session-id') : (from ?? `thread-of-attempt-${attempt}`);
/** The file of this conversation; undefined when the arguments forbid one. */
const file = argv.includes(claude ? '--no-session-persistence' : '--ephemeral')
  ? undefined
  : claude
    ? join(home, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/gu, '-'), `${session}.jsonl`)
    : join(home, earlier ?? `sessions/2026/12/24/rollout-2026-12-24T00-00-00-${session}.jsonl`);
const keep = (line) => {
  if (file) appendFileSync(file, `${JSON.stringify({ timestamp: new Date(), ...line })}\n`);
};
if (claude)
  print({
    type: 'system',
    subtype: 'init',
    session_id: session,
    tools: ['mcp__quiet-choir__report', 'mcp__quiet-choir__decline'],
  });
else print({ type: 'thread.started', thread_id: session });
if (file) {
  mkdirSync(dirname(file), { recursive: true });
  if (claude) {
    writeFileSync(file, lines.map((line) => `${line}\n`).join(''));
    // The long output of tools lies in a folder beside the conversation.
    mkdirSync(join(file.slice(0, -6), 'tool-results'), { recursive: true });
    writeFileSync(join(file.slice(0, -6), 'tool-results', 'x.txt'), told);
  } else
    // A subagent has a conversation of its own, whose name says nothing about the main one.
    writeFileSync(
      join(dirname(file), `rollout-sub-${attempt}.jsonl`),
      `{"type":"session_meta","payload":{"session_id":"${session}","text":"sub"}}\n`,
    );
}
keep({ type: 'user', text: told });

/** What earlier sessions had used, as the program itself knows it. */
const before = lines
  .map((line) => JSON.parse(line))
  .findLast(({ type, payload }) => type === 'cost-state' || payload?.type === 'token_count');
let total = before?.totalCostUSD ?? before?.payload.info.total_token_usage.output_tokens ?? 0;
const usage = () => ({ input_tokens: total, cached_input_tokens: 0, output_tokens: total });
const spend = () => {
  total++;
  // Codex counts after every request, and Claude Code when a session ends.
  if (!claude)
    keep({
      type: 'event_msg',
      payload: { type: 'token_count', info: { total_token_usage: usage() } },
    });
};
const models = () => ({
  model: {
    inputTokens: total,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    outputTokens: total,
    costUSD: total,
  },
});
const end = (result) => {
  if (claude) {
    keep({ type: 'cost-state', totalCostUSD: total, modelUsage: models() });
    print({
      type: 'result',
      session_id: session,
      num_turns: 1,
      total_cost_usd: total,
      modelUsage: models(),
      ...result,
    });
  } else if (result.is_error) print({ type: 'turn.failed', error: { message: result.errors[0] } });
  else print({ type: 'turn.completed', usage: usage() });
  process.exit(result.is_error ? 1 : 0);
};

const directory = claude
  ? argv.includes('--mcp-config') &&
    JSON.parse(readFileSync(after('--mcp-config'), 'utf8')).mcpServers?.['quiet-choir']?.args[1]
  : config('mcp_servers.quiet-choir.args') && JSON.parse(config('mcp_servers.quiet-choir.args'))[1];
if (directory) writeFileSync(join(directory, 'listed'), '');
let reports = 0;
/** The MCP server's part of a report: test/report.test.ts has the real one. */
const report = async (value) => {
  const name = `${++reports}.json`;
  const draft = join(directory, `draft-${name}`);
  const id = `call-${attempt}-${reports}`;
  if (claude)
    print({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name: 'mcp__quiet-choir__report', input: {} }] },
      parent_tool_use_id: null,
      session_id: session,
    });
  const meta = claude ? { 'claudecode/toolUseId': id } : { threadId: session, sessionId: session };
  writeFileSync(draft, JSON.stringify({ tool: 'report', arguments: { result: value }, meta }));
  renameSync(draft, join(directory, `report-${name}`));
  while (!existsSync(join(directory, `verdict-${name}`))) await delay(20);
  return JSON.parse(readFileSync(join(directory, `verdict-${name}`), 'utf8'));
};

let last = 'Bye.';
for (const turn of sessions[attempt - 1] ?? []) {
  if (turn.hang) {
    if (log) appendFileSync(`${log}-hangs`, 'x');
    await delay(600_000);
  }
  if (turn.die) process.kill(process.pid, 'SIGKILL');
  if (turn.sh) {
    execSync(turn.sh);
    continue;
  }
  spend();
  if ('report' in turn) {
    const { message, accepted } = await report(turn.report);
    keep({ type: 'verdict', text: message });
    if (accepted && !turn.stay) break;
  } else if (turn.fail)
    end({
      subtype: 'success',
      is_error: true,
      result: turn.fail,
      errors: [`unexpected status ${turn.status ?? 400} Bad Request: ${turn.fail}`],
      api_error_status: turn.status ?? 400,
    });
  else if (turn.limit)
    end({
      subtype: 'error_max_turns',
      is_error: true,
      errors: ['Reached maximum number of turns'],
    });
  else last = turn.text;
}
if (!claude)
  print({ type: 'item.completed', item: { id: 'last', type: 'agent_message', text: last } });
end({
  subtype: 'success',
  is_error: false,
  result: last,
  ...(argv.includes('--json-schema') ? { structured_output: JSON.parse(last) } : {}),
});
