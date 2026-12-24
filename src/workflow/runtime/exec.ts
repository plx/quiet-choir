import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { z } from 'zod';
import { canonicalCwd } from './compatibility.js';
import { digest, jsonValue } from './json.js';
import { commandSchema, execOptionsSchema, execResultSchema } from './exec-schema.js';
import { ConfigurationError } from './configuration-error.js';
import { ExecError, commandFailure, type CommandFailureOrigin } from './exec-error.js';
import type {
  CapturedOutput,
  Command,
  ExecOptions,
  ExecResult,
  ExecSummary,
  ProcessRunRequest,
  ProcessRunner,
} from './exec-model.js';
import { isCompleteResult } from './exec-output.js';
import type { HarnessInvocation, JsonValue } from './model.js';

/** Why a command in a runtime checkout cannot be declared `live: true`. @internal */
export const liveIsolationMessage =
  'live: true cannot be combined with worktree: a dry run makes no checkout to run the command in.';

/** Snapshot and normalize live inputs before deriving identity or recording anything. @internal */
export async function prepareExec(
  command: Command,
  options: ExecOptions,
  cwd: string,
  structured: boolean,
): Promise<{
  settings: ExecOptions;
  summary: ExecSummary;
  env: Readonly<Record<string, string>>;
  input: string;
}> {
  const parsedCommand = commandSchema.parse(command);
  const settings = execOptionsSchema.parse(options) as ExecOptions;
  const directory = await canonicalCwd(resolve(cwd, settings.cwd ?? '.'));
  const env = settings.env ?? {};
  const input = settings.input ?? '';
  const codes = settings.okExitCodes ?? [0];
  const inheritEnv = settings.inheritEnv ?? true;
  const scrub = settings.scrubEnv ?? false;
  if (scrub !== false && !inheritEnv)
    throw new Error(
      'Exec scrubEnv requires the inherited environment; it cannot be combined with inheritEnv: false.',
    );
  if (structured && settings.overflow !== undefined && settings.overflow !== 'fail')
    throw new Error(
      `Exec overflow: '${settings.overflow}' is for plain commands; exec.json never truncates.`,
    );
  const pass = settings.passEnv ?? [];
  if (pass.length > 0 && inheritEnv)
    throw new Error(
      'Exec passEnv requires inheritEnv: false; the inherited environment already has every host variable.',
    );
  const summary: ExecSummary = {
    command: parsedCommand,
    cwd: directory,
    envSha256: digest(env),
    inheritEnv,
    // Present only when enabled, so a command without the scrub keeps its identity byte-identical.
    ...(scrub === false ? {} : { scrubEnv: scrub === true ? [] : [...new Set(scrub)].sort() }),
    // Present only when it names something, for the same reason.
    ...(pass.length === 0 ? {} : { passEnv: [...new Set(pass)].sort() }),
    inputSha256: createHash('sha256').update(input).digest('hex'),
    okExitCodes: codes === 'any' ? codes : [...new Set(codes)].sort((a, b) => a - b),
    structured,
  };
  return { settings, summary, env, input };
}

/** Normalized inputs of one command, as {@link prepareExec} returns them. @internal */
export type PreparedExec = Awaited<ReturnType<typeof prepareExec>>;

/**
 * The live request for a prepared command, shared by the `ctx.exec` effect and a callback's
 * `context.exec`. `schema` is the output's JSON Schema for `exec.json`, or null for plain exec.
 * `nested` says that the command came from `context.exec`, and `live` that it was declared so.
 * @internal
 */
export function processRequest(
  prepared: PreparedExec,
  limits: { readonly cwd: string; readonly timeoutMs: number; readonly maxOutputBytes: number },
  schema: JsonValue | null,
  { nested = false, live = false }: { readonly nested?: boolean; readonly live?: boolean } = {},
): ProcessRunRequest {
  const { overflow = 'truncate' } = prepared.settings;
  return {
    command: prepared.summary.command,
    cwd: limits.cwd,
    env: prepared.env,
    inheritEnv: prepared.summary.inheritEnv,
    ...(prepared.summary.scrubEnv === undefined ? {} : { scrubEnv: prepared.summary.scrubEnv }),
    ...(prepared.summary.passEnv === undefined ? {} : { passEnv: prepared.summary.passEnv }),
    input: prepared.input,
    timeoutMs: limits.timeoutMs,
    maxOutputBytes: limits.maxOutputBytes,
    capture: schema !== null || overflow === 'fail' ? 'error' : overflow,
    schema,
    ...(nested ? { nested: true } : {}),
    ...(live ? { live: true } : {}),
    ...(prepared.settings.meta === undefined ? {} : { meta: prepared.settings.meta }),
  };
}

/** Most characters of stderr a rejection's message quotes, before white space is collapsed. */
const STDERR_REASON_LIMIT = 1024;

/**
 * What a rejected command printed on stderr, to end its message with after `separator`, or nothing
 * when it printed nothing. White space is collapsed, and long output keeps its start and its end,
 * with an ellipsis between them, because some tools print the error first and others last. It reads
 * only characters that the error's diagnostics keep, so replaying an exported fixture rule gives the
 * same message.
 */
function stderrReason(separator: string, stderr: CapturedOutput): string {
  const half = STDERR_REASON_LIMIT / 2;
  const cut = (head: string, tail: string) => `${head.slice(0, half)} … ${tail.slice(-half)}`;
  const kept =
    typeof stderr !== 'string'
      ? cut(stderr.head, stderr.tail)
      : stderr.length <= STDERR_REASON_LIMIT
        ? stderr
        : cut(stderr, stderr);
  const reason = kept.replace(/\s+/gu, ' ').trim();
  return reason === '' ? '' : `${separator}stderr: ${reason}`;
}

/**
 * The message of a command whose exit code is outside its `okExitCodes`, or that ended by a signal
 * or without a code. Like every message here it is only text to read: a saved attempt's
 * `failureOrigin` tells the rejections apart. Fixture export keeps its own copy of the text that
 * records from before that field hold.
 */
function execExitFailureMessage({ code, signal, stderr }: ExecResult): string {
  return `Command exited with ${signal ?? String(code)}.${stderrReason(' ', stderr)}`;
}

/**
 * The message of an `exec.json` failure (kind `schema`) whose stdout did not parse after exit 0, or
 * parsed but did not match the schema. `detail` is the parse or validation message.
 */
function execSchemaFailureMessage(detail: string): string {
  return `Command stdout did not match its JSON schema: ${detail}`;
}

/**
 * The message of an `exec.json` failure whose nonzero exit code was accepted (listed in
 * `okExitCodes`, or `'any'`) but whose stdout is not JSON, such as `gh` exiting 1 with empty or
 * partial output after a dropped connection. The command failed and printed no body, so the failure
 * is kind `process`, not `schema`; the decision reads only the exit code and whether `JSON.parse`
 * succeeded, never message text (ADR 0007, ADR 0021 as amended by #349). `detail` is the parse
 * error message.
 */
function execNoJsonFailureMessage({ code, stderr }: ExecResult, detail: string): string {
  return `Command exited with ${String(code)} without JSON on stdout: ${detail}${stderrReason('; ', stderr)}`;
}

/**
 * Execute and validate inside the runtime's single tracked effect. A rejected exit or signal is kind
 * `process`. An incomplete capture is `output-limit` for `exec.json` and under `overflow: 'fail'`; the
 * process runner normally stops the command first, but a capture is also incomplete when inherited
 * pipes outlive it. For `exec.json`, stdout that is not JSON after an accepted nonzero exit is
 * `process` ({@link execNoJsonFailureMessage}), and any other stdout that does not parse or match the
 * schema is `schema`. Each rejection the same result would repeat is
 * marked with its `CommandFailureOrigin`; the runner's own rejections pass through unmarked.
 * @internal
 */
export async function executeCommand<T>(
  runner: ProcessRunner | undefined,
  request: ProcessRunRequest,
  invocation: HarnessInvocation,
  accepted: ExecSummary['okExitCodes'],
  schema: z.ZodType<T> | null,
): Promise<T | z.infer<typeof execResultSchema>> {
  if (!runner)
    throw new ConfigurationError(
      'No process adapter configured. Supply RunOptions.processRunner (for example, NodeProcessRunner).',
    );
  const result = execResultSchema.parse(await runner.run(request, invocation));
  // The JSON of exec.json, or undefined when part of it is missing.
  const complete =
    schema === null || result.truncated || typeof result.stdout !== 'string'
      ? undefined
      : result.stdout;
  // A failed exec.json keeps the complete JSON it printed, so a settled failure can branch on it.
  const failure = () => (complete === undefined ? {} : { parsed: boundedJson(complete) });
  if (
    result.code === null ||
    result.signal !== null ||
    (accepted !== 'any' && !accepted.includes(result.code))
  )
    throw commandFailure(
      'command-exit',
      new ExecError(execExitFailureMessage(result), 'process', result, failure()),
    );
  if (schema === null) {
    if (request.capture === 'error' && !isCompleteResult(result))
      throw new ExecError('Command output is incomplete.', 'output-limit', result);
    return result;
  }
  if (complete === undefined)
    throw new ExecError('Structured command output was truncated.', 'output-limit', result);
  const reject = (cause: unknown, origin: CommandFailureOrigin, message: string): never => {
    const kind = origin === 'command-schema' ? 'schema' : 'process';
    throw commandFailure(origin, new ExecError(message, kind, result, { cause, ...failure() }));
  };
  const detail = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
  let json: JsonValue;
  try {
    json = JSON.parse(complete) as JsonValue;
  } catch (cause) {
    // An accepted nonzero exit with no JSON body is a failed command, not a contract violation:
    // the caller accepted that code only to read a body. Exit 0 with no JSON stays `schema`.
    return result.code === 0
      ? reject(cause, 'command-schema', execSchemaFailureMessage(detail(cause)))
      : reject(cause, 'command-no-json', execNoJsonFailureMessage(result, detail(cause)));
  }
  try {
    return schema.parse(json);
  } catch (cause) {
    return reject(cause, 'command-schema', execSchemaFailureMessage(detail(cause)));
  }
}

/** Largest stdout, in UTF-8 bytes, that a settled exec.json failure keeps as `parsed`. @internal */
export const SETTLED_PARSED_MAX_BYTES = 16_384;

/** Stdout as JSON when it is small enough, valid, and can be saved without loss; never throws. */
function boundedJson(stdout: string): JsonValue | undefined {
  if (Buffer.byteLength(stdout, 'utf8') > SETTLED_PARSED_MAX_BYTES) return undefined;
  try {
    return jsonValue(JSON.parse(stdout));
  } catch {
    return undefined;
  }
}
