#!/usr/bin/env node
// A fake Claude Code or Codex whose agent uses the report tool. It starts the MCP server that its
// arguments name, as the real program does, and prints the events that the real program prints.
//
// QUIET_CHOIR_FAKE_AGENT holds `{ program, turns, starts?, offer?, stuck?, log? }`. A turn is one
// reply of the model:
//   { text }                        a last message; the Stop hook then decides whether to go on
//   { call, input, subagent? }      a call of an MCP tool, by its bare name
//   { write, text }                 a file that the agent writes in its working directory
//   { hang: true } / { exit: n }    keep running, or end without a terminal event
// `starts: false` is a server that Codex cannot start, so it ends before any request. `offer: false`
// hides the tools from the agent. `stuck` keeps the program from ending by itself after an accepted
// report, also when nobody reads its output any more. `log` is a file that gets every tool answer.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const {
  program,
  turns,
  starts = true,
  offer = true,
  stuck = false,
  log,
} = JSON.parse(process.env['QUIET_CHOIR_FAKE_AGENT']);
const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log(program === 'claude' ? '2.1.300 (fake)' : 'codex-cli 0.170.0');
  process.exit(0);
}
// Like cappedHang of test/setup/hang.ts: never outlive a killed test by much.
setTimeout(() => process.exit(1), 600_000).unref();
process.stdin.resume();
await new Promise((resolve) => process.stdin.once('end', resolve));
if (!starts) {
  // What Codex 0.180.0 prints for a server whose program does not exist.
  console.error(
    'Error: thread/start: thread/start failed: error creating thread: Fatal error: Failed to initialize session: required MCP servers failed to initialize: quiet-choir: No such file or directory (os error 2) (code -32603)',
  );
  process.exit(1);
}
if (stuck) process.stdout.on('error', () => undefined);
const print = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const after = (flag) => argv[argv.indexOf(flag) + 1];
/** The value of one `--config key=value`; the TOML that quiet-choir writes for these is JSON. */
const config = (key) => {
  const found = argv.findLast((arg) => arg.startsWith(`${key}=`));
  return found === undefined ? undefined : found.slice(key.length + 1);
};
const claude = program === 'claude';
const server = claude
  ? JSON.parse(readFileSync(after('--mcp-config'), 'utf8')).mcpServers['quiet-choir']
  : {
      command: JSON.parse(config('mcp_servers.quiet-choir.command')),
      args: JSON.parse(config('mcp_servers.quiet-choir.args')),
    };
const hooks = claude
  ? JSON.parse(readFileSync(after('--settings'), 'utf8')).hooks
  : { Stop: config('hooks.Stop') };
const helper = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'inherit'] });
const waiting = new Map();
createInterface({ input: helper.stdout }).on('line', (line) => {
  const { id, result, error } = JSON.parse(line);
  waiting.get(id)(error ?? result);
});
let requests = 0;
const ask = (method, params = {}) =>
  new Promise((resolve) => {
    waiting.set(++requests, resolve);
    helper.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requests, method, params })}\n`);
  });
const session = 'fake-session';
const { instructions } = await ask('initialize', { protocolVersion: '2025-06-18' });
const { tools } = await ask('tools/list');
if (log) appendFileSync(log, `${JSON.stringify({ instructions, tools })}\n`);
const named = (tool) => `mcp__quiet-choir__${tool}`;
if (claude)
  print({
    type: 'system',
    subtype: 'init',
    session_id: session,
    tools: offer ? tools.map(({ name }) => named(name)) : ['Read'],
    mcp_servers: [{ name: 'quiet-choir', status: 'connected' }],
  });
else print({ type: 'thread.started', thread_id: session });
const usage = claude
  ? { input_tokens: 5, output_tokens: 2 }
  : { input_tokens: 5, cached_input_tokens: 0, output_tokens: 2 };
let last = '';
const finish = async () => {
  // The real programs stop their MCP servers before they end.
  helper.stdin.end();
  await new Promise((resolve) => helper.once('exit', resolve));
  if (claude)
    print({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: last,
      session_id: session,
      num_turns: turns.length,
      total_cost_usd: 0.01,
      usage,
    });
  else print({ type: 'turn.completed', usage });
  process.exit(0);
};
const hook = async (name) => JSON.parse((await ask('tools/call', { name })).content[0].text);

for (const [index, turn] of turns.entries()) {
  if (turn.hang) await new Promise((resolve) => setTimeout(resolve, 600_000));
  if (turn.exit !== undefined) process.exit(turn.exit);
  if (turn.write) writeFileSync(turn.write, turn.text);
  else if (turn.call) {
    const id = `call_${index}`;
    const parent = turn.subagent ? 'toolu_parent' : null;
    if (claude)
      print({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id, name: named(turn.call), input: turn.input }] },
        parent_tool_use_id: parent,
        session_id: session,
      });
    const answer = await ask('tools/call', {
      name: turn.call,
      arguments: turn.input,
      _meta: claude
        ? { 'claudecode/toolUseId': id }
        : { threadId: turn.subagent ? 'fake-subagent' : session, sessionId: session },
    });
    if (log) appendFileSync(log, `${JSON.stringify(answer)}\n`);
    if (!claude)
      print({
        type: 'item.completed',
        item: { id, type: 'mcp_tool_call', server: 'quiet-choir', tool: turn.call },
      });
    // Claude Code runs this hook after a tool call that did not fail.
    if (
      !stuck &&
      hooks.PostToolUse &&
      !answer.isError &&
      (await hook('after_report')).continue === false
    )
      await finish();
  } else {
    last = turn.text;
    print(
      claude
        ? {
            type: 'assistant',
            message: { content: [{ type: 'text', text: last }] },
            parent_tool_use_id: null,
            session_id: session,
          }
        : {
            type: 'item.completed',
            item: { id: `item_${index}`, type: 'agent_message', text: last },
          },
    );
    const { decision, reason } = await hook('may_stop');
    if (log) appendFileSync(log, `${JSON.stringify({ decision, reason })}\n`);
    if (decision !== 'block') await finish();
  }
}
await finish();
