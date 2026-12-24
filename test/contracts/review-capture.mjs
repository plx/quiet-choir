// What a saved review capture keeps. The `--review` contracts take captures from a scripted model,
// and scripts/review-captures.mjs from a real one.

/**
 * A program that runs the real one and writes what each review printed into `raw`, below the name of
 * the step. For Codex it keeps the session files too, because quiet-choir removes the private
 * CODEX_HOME when the call ends.
 */
export const recorder = (binary, raw) => `#!${process.execPath}
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
// The program gets these as well, and what it wrote until then is kept.
for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => {});
const child = spawn(${JSON.stringify(binary)}, args, { stdio: ['inherit', 'pipe', 'pipe'] });
const kept = { stdout: [], stderr: [] };
for (const name of ['stdout', 'stderr'])
  child[name].on('data', (bytes) => {
    kept[name].push(bytes);
    process[name].write(bytes);
  });
child.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 127;
});
child.on('close', (code, signal) => {
  process.exitCode = code ?? 1;
  if (args.includes('--version')) return;
  const directory = join(${JSON.stringify(raw)}, process.env.QUIET_CHOIR_STEP_ID);
  const home = process.env.CODEX_HOME;
  mkdirSync(directory, { recursive: true });
  const text = (name) => Buffer.concat(kept[name]).toString('utf8');
  writeFileSync(
    join(directory, 'result.json'),
    JSON.stringify({ code, signal, home, stdout: text('stdout'), stderr: text('stderr') }),
  );
  try {
    cpSync(join(home, 'sessions'), join(directory, 'sessions'), { recursive: true });
  } catch {
    // Claude Code has none, and neither has a Codex that never started one.
  }
});
`;

/** The lines of JSON Lines text. A program that was stopped leaves half a line, which is left out. */
const decoded = (text) =>
  text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });

/**
 * Only the lines of a Claude Code stream that the adapter reads, without what describes this
 * installation and without the text of the review command itself.
 */
export function readableStream(text) {
  const kept = [];
  for (const event of decoded(text)) {
    if (event.type === 'system') {
      if (event.subtype !== 'init') continue;
      const { type, subtype, session_id, claude_code_version, model, permissionMode, tools } =
        event;
      kept.push({ type, subtype, session_id, claude_code_version, model, permissionMode, tools });
      continue;
    }
    // The text of the command, and the description of its skill on each line.
    if (event.type === 'user' && typeof event.parent_tool_use_id === 'string')
      event.message.content = [event.message.content]
        .flat()
        .map((block) =>
          block.type === 'tool_result'
            ? block
            : { type: 'text', text: '<the instructions of the review>' },
        );
    delete event.task_description;
    delete event.timestamp;
    delete event.written_at;
    kept.push(event);
  }
  return kept.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

/** Only what the adapter reads: the rest of a session file is Codex's own prompts and this machine. */
export function readableSession(text) {
  const kept = [];
  for (const { type, payload } of decoded(text)) {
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
export function numberedIds() {
  const ids = new Map();
  return (id) => {
    if (!ids.has(id)) ids.set(id, ids.size + 1);
    return `00000000-0000-4000-8000-${String(ids.get(id)).padStart(12, '0')}`;
  };
}

/** A UUID, as Codex names its threads. */
export const uuid = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu;
