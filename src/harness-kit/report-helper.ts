/**
 * The MCP server that offers `report` and `decline` to an agent. The agent program starts it, as
 * `node report-helper.js <directory>`, and talks to it over stdin and stdout; the engine never
 * does. The two sides share the private directory of one attempt:
 *
 * - `tools.json`, from the engine: what this server says about itself and its tools.
 * - `listed`, from here: the program has asked for the tools.
 * - `report-1.json`, `report-2.json`, … from here: each call of a tool, before anybody judged it.
 * - `verdict-1.json`, … from the engine: the answer to that call.
 *
 * It knows no schema and decides nothing about a report. It runs as a program of its own, so it
 * imports only `node:` modules: from a source checkout, Node.js runs this file as it is.
 */
import { randomUUID } from 'node:crypto';
import { link, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

type Json = Record<string, unknown>;

/** How long a call waits for its verdict before the report is only saved. @internal */
export const verdictWaitMs = 30_000;
/** Reminders in a row after which the agent may end its turn without a report. @internal */
export const maxReminders = 3;

function text(value: string, isError = false): Json {
  return { content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) };
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

/** Write a complete, durable file under the first free `report-<n>.json`, and return n. */
async function saveReport(directory: string, report: Json): Promise<number> {
  const draft = join(directory, `${randomUUID()}.tmp`);
  try {
    const file = await open(draft, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(report));
      await file.sync();
    } finally {
      await file.close();
    }
    for (let number = 1; ; number++)
      try {
        // A link never replaces a file, so two servers of one attempt cannot share a number.
        await link(draft, join(directory, `report-${String(number)}.json`));
        return number;
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
  } finally {
    await rm(draft, { force: true });
  }
}

/** The JSON-RPC handler of one server; each message is one decoded line. @internal */
export function reportHelper(
  directory: string,
  send: (message: Json) => void,
  waitMs: number = verdictWaitMs,
): (message: Json) => Promise<void> {
  /** Set by a final verdict, or when nobody judged a report in time: no more reports are read. */
  let over = false;
  let reminders = 0;

  async function verdict(number: number): Promise<Json | undefined> {
    const path = join(directory, `verdict-${String(number)}.json`);
    const end = performance.now() + waitMs;
    while (performance.now() < end) {
      try {
        return JSON.parse(await readFile(path, 'utf8')) as Json;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
      }
      await delay(50);
    }
    return undefined;
  }

  async function report(params: Json): Promise<Json> {
    const number = await saveReport(directory, {
      tool: params['name'],
      arguments: params['arguments'] ?? {},
      meta: params['_meta'] ?? {},
    });
    const answer = await verdict(number);
    if (answer === undefined) {
      // The engine is gone, or very slow. The file stays as evidence. A resume goes on with this
      // session and asks for the report again, because it could not say who made this one (ADR 0074).
      over = true;
      return text('Saved, but nobody has checked it yet. End your turn now.');
    }
    if (answer['final'] === true) over = true;
    reminders = 0;
    return text(String(answer['message']), answer['accepted'] !== true);
  }

  async function call(params: Json): Promise<Json> {
    switch (params['name']) {
      case 'report':
      case 'decline':
        return report(params);
      // The two below are called by hooks and are not in the list of tools.
      case 'may_stop':
        if (over || ++reminders > maxReminders) return text('{}');
        return text(
          JSON.stringify({
            decision: 'block',
            reason:
              'No report has been accepted yet, so the task is not finished. If the work is done, call the report tool now. If you cannot do the task, call decline.',
          }),
        );
      case 'after_report':
        return text(
          over ? '{"continue":false,"stopReason":"quiet-choir has the final report"}' : '{}',
        );
      default:
        return text(`There is no tool ${String(params['name'])}.`, true);
    }
  }

  async function answer(method: unknown, params: Json): Promise<Json | undefined> {
    switch (method) {
      case 'initialize': {
        const { instructions } = await served();
        return {
          protocolVersion: params['protocolVersion'] ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'quiet-choir', version: '1' },
          instructions,
        };
      }
      case 'ping':
        return {};
      case 'tools/list': {
        const { tools } = await served();
        await writeFile(join(directory, 'listed'), '', { mode: 0o600 });
        return { tools };
      }
      case 'tools/call':
        return call(params).catch((error: unknown) =>
          text(
            `The report could not be saved: ${error instanceof Error ? error.message : String(error)}`,
            true,
          ),
        );
      default:
        return undefined;
    }
  }
  async function served(): Promise<Json> {
    return JSON.parse(await readFile(join(directory, 'tools.json'), 'utf8')) as Json;
  }

  return async ({ id, method, params }) => {
    // A notification has no id and gets no answer.
    if (id === undefined || id === null) return;
    const result = await answer(method, (params ?? {}) as Json);
    send({
      jsonrpc: '2.0',
      id,
      ...(result === undefined
        ? { error: { code: -32601, message: `Method not found: ${String(method)}` } }
        : { result }),
    });
  };
}

if (import.meta.main) {
  const handle = reportHelper(process.argv[2] ?? '.', (message) => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  });
  createInterface({ input: process.stdin })
    .on('line', (line) => {
      if (line.trim()) void handle(JSON.parse(line) as Json);
    })
    // The program is gone, and with it whoever waits for a verdict.
    .on('close', () => process.exit(0));
}
