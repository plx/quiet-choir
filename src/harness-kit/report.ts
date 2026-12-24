import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { JsonValue, ReportPort, ReportVerdict } from '../workflow/runtime/model.js';

/** Name of the MCP server that {@link serveReport} describes. */
export const reportServerName = 'quiet-choir' as const;
/** The tools it lists: hand in the answer, or say why there is none. */
export const reportToolNames: readonly ['report', 'decline'] = ['report', 'decline'] as const;

/** How the agent program starts the MCP server of one attempt. */
export interface ReportServerSettings {
  /** Server name to register, {@link reportServerName}. */
  readonly name: typeof reportServerName;
  /** Executable: the Node.js that runs quiet-choir. */
  readonly command: string;
  /** Its arguments, the attempt's directory included. */
  readonly args: readonly string[];
  /** Environment to add to whatever the program passes on. */
  readonly env: Readonly<Record<string, string>>;
}

/** The running side of {@link serveReport}. */
export interface ReportServer extends ReportServerSettings {
  /** Whether the program has started the server and asked it for its tools. */
  listed(): boolean;
  /**
   * Judge every report that is already saved, then stop. Call it after the program has ended and
   * before `invoke` settles. It rejects with whatever {@link ReportPort} rejected with.
   */
  close(): Promise<void>;
}

/** Inputs of {@link serveReport}. */
export interface ReportServerOptions {
  /** The call's `request.outputSchema`. */
  readonly schema: JsonValue;
  /**
   * Repeat the whole JSON Schema in the description of `report`, for a program that shortens the
   * input schemas of its tools, as Codex does. Leave it out for one that shortens descriptions, as
   * Claude Code does.
   */
  readonly describeSchema?: boolean;
  /**
   * Whether the main agent made a call, from the call's MCP `_meta`. A call that it did not make is
   * refused and not judged, because a subagent's report is not the answer of the step. Omission
   * accepts every call: use it only for a program without subagents.
   */
  readonly fromMainAgent?: (
    meta: Readonly<Record<string, JsonValue>>,
  ) => boolean | Promise<boolean>;
}

const instructions =
  'This server takes the result of your task. The task is finished only when a call of its report tool was accepted, or when you called decline. Text in your last message is not read as the result.';
const reportDescription =
  'Hand in the result of your task, once, when the work is done. Put the whole result in `result`. A rejected report lists the rules it broke: fix them and call report again. After an accepted report, end your turn. If you cannot do the task, call decline instead of inventing a result.';
const declineDescription =
  'Say that you cannot do the task, and why. Use it instead of report when there is no honest result. The task then ends without a result.';
const annotations = {
  // Claude Code in plan mode, and Codex without a person to ask, call only a tool marked like this.
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
};
const pollMs = 100;

/**
 * A schema node with a tuple written so that every program takes it. Draft 7 lists the members of a
 * tuple in `items`. Codex silently leaves out a tool with such a schema, and newer drafts call it
 * invalid. They list the members in `prefixItems`; `items` then allows the same members for a
 * program that ignores that key. The runtime checks the order.
 */
function portableTuple(node: JsonValue): JsonValue {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
  const { items, additionalItems, ...rest } = node;
  if (!Array.isArray(items)) return node;
  const members = [
    ...items,
    ...(additionalItems === undefined || additionalItems === false ? [] : [additionalItems]),
  ];
  const distinct = [...new Map(members.map((item) => [JSON.stringify(item), item])).values()];
  return {
    ...rest,
    ...(items.length === 0 ? {} : { prefixItems: items }),
    items: distinct.length > 1 ? { anyOf: distinct } : (distinct[0] ?? {}),
  };
}

/**
 * Wrap a call's JSON Schema as `{ result }`, so that an answer may also be a list or a plain value.
 * Definitions move to the root, where programs look for them, and a reference to the root follows
 * the schema to its new place.
 */
function wrappedSchema(schema: JsonValue): JsonValue {
  const verbatim = new Set(['const', 'enum', 'default', 'examples']);
  const byName = new Set([
    'properties',
    'patternProperties',
    'dependentSchemas',
    '$defs',
    'definitions',
  ]);
  const map = (value: JsonValue, visit: (key: string, child: JsonValue) => JsonValue): JsonValue =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(key, child)]))
      : value;
  const move = (value: JsonValue): JsonValue =>
    Array.isArray(value)
      ? value.map(move)
      : portableTuple(
          map(value, (key, child) =>
            verbatim.has(key)
              ? child
              : byName.has(key)
                ? map(child, (_name, item) => move(item))
                : key === '$ref' &&
                    typeof child === 'string' &&
                    !/^#\/(?:\$defs|definitions)\//u.test(child)
                  ? child.replace(/^#/u, '#/properties/result')
                  : move(child),
          ),
        );
  const moved = move(schema);
  const { $schema, $defs, definitions, ...result } =
    moved !== null && typeof moved === 'object' && !Array.isArray(moved) ? moved : {};
  return {
    ...($schema === undefined ? {} : { $schema }),
    type: 'object',
    properties: { result: moved === true || moved === false ? moved : result },
    required: ['result'],
    additionalProperties: false,
    ...($defs === undefined ? {} : { $defs }),
    ...(definitions === undefined ? {} : { definitions }),
  };
}

/** What the server says about itself and its tools: the content of `tools.json`. @internal */
export function reportTools(schema: JsonValue, describeSchema = false): JsonValue {
  return {
    instructions,
    tools: [
      {
        name: 'report',
        description: describeSchema
          ? `${reportDescription}\n\nThe result must match this JSON Schema:\n${JSON.stringify(schema)}`
          : reportDescription,
        inputSchema: wrappedSchema(schema),
        annotations,
      },
      {
        name: 'decline',
        description: declineDescription,
        inputSchema: {
          type: 'object',
          properties: {
            reason: { type: 'string', description: 'What stopped you, for the person who asked.' },
          },
          required: ['reason'],
          additionalProperties: false,
        },
        annotations,
      },
    ],
  };
}

/**
 * How a program starts the server for the attempt that owns `directory`. Pure: it starts nothing
 * and creates no file, so an adapter can plan its arguments with it.
 */
export function reportServer(directory: string): ReportServerSettings {
  const own = new URL(import.meta.url).pathname;
  const helper = new URL(`./report-helper${own.slice(own.lastIndexOf('.'))}`, import.meta.url);
  return {
    name: reportServerName,
    command: process.execPath,
    args: [fileURLToPath(helper), directory],
    // Options meant for this process, such as a loader, can stop the server from starting.
    env: { NODE_OPTIONS: '' },
  };
}

/**
 * Carry reports between an agent program and the runtime for one attempt. It writes what the
 * server needs into `port.directory`, looks there ten times a second for new reports, and answers
 * each with the verdict of `port`. Register the returned settings with the program as an MCP
 * server, allow {@link reportToolNames} without a question, and call `close` once the program has
 * ended. An adapter whose program has no MCP support calls `port.submit` itself.
 */
export async function serveReport(
  port: ReportPort,
  options: ReportServerOptions,
): Promise<ReportServer> {
  const { directory } = port;
  await writeFile(
    join(directory, 'tools.json'),
    JSON.stringify(reportTools(options.schema, options.describeSchema)),
    { mode: 0o600 },
  );
  let next = 1;
  const judge = async (): Promise<boolean> => {
    const read = await readFile(join(directory, `report-${String(next)}.json`), 'utf8').catch(
      (error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
        throw error;
      },
    );
    if (read === undefined) return false;
    const report = JSON.parse(read) as {
      readonly tool: string;
      readonly arguments: Readonly<Record<string, JsonValue>>;
      readonly meta: Readonly<Record<string, JsonValue>>;
    };
    const { result, reason } = report.arguments;
    const verdict: ReportVerdict =
      (await options.fromMainAgent?.(report.meta)) === false
        ? {
            accepted: false,
            final: false,
            message: 'Only the main agent may report. Return your findings to it.',
          }
        : report.tool === 'decline'
          ? await port.decline(typeof reason === 'string' ? reason : '')
          : await port.submit(result);
    const path = join(directory, `verdict-${String(next)}.json`);
    await writeFile(`${path}.tmp`, JSON.stringify(verdict), { mode: 0o600 });
    await rename(`${path}.tmp`, path);
    next++;
    return true;
  };
  const closing = new AbortController();
  const watching = (async () => {
    while (!closing.signal.aborted)
      if (!(await judge()))
        await delay(pollMs, undefined, { signal: closing.signal }).catch(() => undefined);
    while (await judge());
  })();
  // `close` reports a failure; until then nobody waits for this promise.
  watching.catch(() => undefined);
  return {
    ...reportServer(directory),
    listed: () => existsSync(join(directory, 'listed')),
    close: () => {
      closing.abort();
      return watching;
    },
  };
}
