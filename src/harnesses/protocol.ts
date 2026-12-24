import type { ProtocolFailure } from '../harness-kit.js';
import type { AgentUsage, ErrorKind, HarnessResponse } from '../harness-kit.js';
import { structuredRetriesSubtype } from '../workflow/runtime/harness-error.js';
import type { EarlierTotals } from './session-files.js';
import { claudeEarlier, claudeUsage, codexUsage } from './usage.js';

/** Protocol classification, evaluated independently of the process exit code. */
export type ProtocolOutcome =
  | {
      readonly kind: 'success';
      readonly response: HarnessResponse & { readonly usage: AgentUsage };
    }
  | { readonly kind: 'failure'; readonly failure: ProtocolFailure & InternalFailureFields }
  | { readonly kind: 'unparseable'; readonly reason: string };

/**
 * Failure detail kept for in-package consumers such as the doctor probe. It is deliberately absent
 * from the public `ProtocolFailure` contract.
 */
interface InternalFailureFields {
  /** The innermost API error `code`, such as `model_not_found`, when the harness reported one. */
  readonly apiCode?: string | null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parse(value: string, harness: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (cause) {
    throw new Error(`${harness} returned malformed JSON. Check the installed CLI version.`, {
      cause,
    });
  }
  const object = record(parsed);
  if (object === undefined) throw new Error(`${harness} returned a non-object protocol message.`);
  return object;
}

function classify(read: () => ProtocolOutcome): ProtocolOutcome {
  try {
    return read();
  } catch (error) {
    return { kind: 'unparseable', reason: error instanceof Error ? error.message : String(error) };
  }
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function string(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function message(value: unknown): string {
  const data = record(value);
  const text =
    typeof value === 'string'
      ? value
      : typeof data?.['message'] === 'string'
        ? data['message']
        : Array.isArray(value)
          ? value.map(message).join('; ')
          : JSON.stringify(value);
  return text.slice(0, 2048);
}

interface ApiError {
  readonly reason: string;
  readonly status: number | null;
  /** The innermost API error `type`, such as `invalid_request_error`. */
  readonly type: string | null;
  /** The innermost API error `code`, such as `model_not_found`. */
  readonly code: string | null;
}

// Codex embeds API error JSON inside error.message. Unwrap only bounded nesting.
function apiError(value: unknown, depth = 0): ApiError {
  if (depth >= 4) return { reason: message(value), status: null, type: null, code: null };
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (record(parsed)) return apiError(parsed, depth + 1);
    } catch {
      /* Plain text is the usual message format. */
    }
  }
  const data = record(value);
  if (data && (data['error'] !== undefined || data['message'] !== undefined)) {
    const nested = apiError(data['error'] ?? data['message'], depth + 1);
    // The innermost type wins: an outer envelope's generic `"type": "error"` must not mask it.
    return {
      reason: nested.reason,
      status: number(data['status']) ?? nested.status,
      type: nested.type ?? string(data['type']),
      code: nested.code ?? string(data['code']),
    };
  }
  return { reason: message(value), status: null, type: null, code: null };
}

// Fixed codex-cli phrasings, the same on 0.157.1, 0.160.0, 0.170.0 and 0.180.0. Match prefixes or
// whole messages only, never arbitrary substrings, so text quoted inside an unrelated error cannot
// change its classification. Codex prints a few server messages without a prefix of its own; one that
// itself starts with such a prefix is read the same way.
const codexRateLimit = /^rate limit exceeded/iu;
// A closed plan window. The rest of the message depends on the plan and names the reset time. A spent
// quota or workspace budget has other sentences and stays `unknown`, because waiting does not fix it.
const codexUsageLimit = /^You’ve hit your usage limit\b/u;
// A ChatGPT login that Codex cannot renew: the token expired, was used, was revoked, or belongs to
// another account. A renewal that failed at the server says `Failed to refresh token: <status>`.
const codexSignIn =
  /^(?:Your access token could not be refreshed(?:\.| because )|Your authentication session could not be refreshed automatically\.)/u;
// The conversation, or the prompt alone, is too long for the model. To send it again does not help.
const codexNoRoom = /^Codex ran out of room in the model['’]s context window\./u;
// Codex 0.180.0 without a login prints only this stderr line; older versions send the call.
const codexNotLoggedIn = /^Error: (Not logged in\. .*)$/mu;
// Codex cannot open the conversation that it is to continue, and prints only this stderr line. When it
// can, but its session does not start, the text goes on with `error resuming thread` instead.
const codexNoConversation =
  /^Error: thread\/resume: (thread\/resume failed: (?:failed to read thread|no rollout found)\b.*)$/mu;
const codexRateLimitReconnect = /^Reconnecting\.\.\. \d+\/\d+ \(rate limit exceeded/iu;
const codexStatus = /^(?:unexpected status|exceeded retry limit, last status:) (\d{3}) /u;
// These two carry no status. In the source of those versions, only HTTP 500 gives the first one, and
// only the error code `server_is_overloaded` (HTTP 503, or inside the stream) gives the second.
const codexOverloaded: ReadonlySet<string> = new Set([
  'We’re currently experiencing high demand, which may cause temporary errors.',
  'Selected model is at capacity. Please try a different model.',
]);
// A connection that Codex could not make, or lost before the answer was complete: whole messages, the
// same on 0.157.1, 0.160.0 and 0.180.0. Codex starts the server's own sentence for a failure inside
// the stream with the same words, so any other ending stays `unknown`.
const codexNetwork: ReadonlySet<string> = new Set(
  [
    'error sending request',
    'Transport error: network error: error decoding response body',
    'stream closed before response.completed',
  ].map((cause) => `stream disconnected before completion: ${cause}`),
);
// While it cannot reach the server Codex prints this again and again, and never gives up by itself.
const codexWaiting = 'Reconnecting... waiting for network (';
// What Claude Code names in the field `api_error`, from 2.1.314 or earlier on. New values are added
// over time, and one that is not listed here says nothing. The three timeouts are its own limits.
const claudeErrorKinds: ReadonlyMap<unknown, ErrorKind> = new Map<unknown, ErrorKind>([
  ['connection_failed', 'network'],
  ['computer_slept', 'network'],
  ['request_timeout', 'timeout'],
  ['no_response', 'timeout'],
  ['stream_idle_timeout', 'timeout'],
  ['usage_limit_reached', 'rate-limit'],
]);
// The sentences of older versions, which have no such field, up to the error code of the connection.
const claudeNetwork =
  /^API Error: (?:Connection dropped|Connection refused — a firewall or proxy may be blocking it|Can't reach the API server — check your internet or DNS|No internet route — check your connection or VPN|Couldn't connect through your proxy|Connection to the API was lost) \(\w+\)/u;
// Its limits on a request, before that field, and on the silence inside an answer, which has no field
// on any version.
const claudeTimeout = /^(?:Request timed out$|API Error: stream idle: no bytes for \d+ms\b)/u;
// Claude Code tags an unknown model on its own stderr line.
const claudeUnknownModel = /^\[claude-code:unrecognized_model\]/mu;

/** Unwrap a Codex error, with the HTTP status that Codex writes before the server's own text. */
function codexError(value: unknown): ApiError {
  const error = apiError(value);
  // A message in JSON is the server's body, so text inside it is never read for a status.
  const text = record(value)?.['message'] ?? value;
  const status = typeof text === 'string' ? codexStatus.exec(text)?.[1] : undefined;
  return status === undefined ? error : { ...error, status: Number(status) };
}

/** Adapter-owned failure kind for Codex prose that carries no status. */
function codexKind(error: ApiError | undefined, notices: readonly string[]): ErrorKind | undefined {
  if (error === undefined)
    return codexRateLimitReconnect.test(notices.at(-1) ?? '') ? 'rate-limit' : undefined;
  if (error.type === 'invalid_request_error' || codexNoRoom.test(error.reason))
    return 'invalid-request';
  if (codexOverloaded.has(error.reason)) return 'overloaded';
  if (codexNetwork.has(error.reason)) return 'network';
  if (codexSignIn.test(error.reason)) return 'authentication';
  return codexRateLimit.test(error.reason) || codexUsageLimit.test(error.reason)
    ? 'rate-limit'
    : undefined;
}

/** The kind that a failed Claude `result` envelope names beside its HTTP status, if any. */
function claudeKind(data: Readonly<Record<string, unknown>>): ErrorKind | undefined {
  if (data['terminal_reason'] !== 'api_error') return undefined;
  if (data['api_error'] !== undefined) return claudeErrorKinds.get(data['api_error']);
  if (data['api_error_status'] != null) return undefined;
  const result = string(data['result']) ?? '';
  if (claudeNetwork.test(result)) return 'network';
  return claudeTimeout.test(result) ? 'timeout' : undefined;
}

/**
 * Classify one decoded Claude `result` envelope; a malformed one is unparseable, never thrown. The
 * caller computes `usage` from the same envelope, so a stream keeps it when the answer is unusable.
 * Real agent failures normally accompany exit 1.
 */
function classifyClaudeResult(
  data: Readonly<Record<string, unknown>>,
  structured: boolean,
  usage: AgentUsage,
): ProtocolOutcome {
  return classify(() => {
    const turns = number(data['num_turns']);
    const metadata = {
      ...(turns === null ? {} : { turns }),
      ...(Array.isArray(data['permission_denials'])
        ? { permissionDenials: data['permission_denials'].length }
        : {}),
      sessionId: string(data['session_id']),
      usage,
    };
    if (data['is_error'] === true || data['subtype'] !== 'success') {
      const kind = claudeKind(data);
      return {
        kind: 'failure',
        failure: {
          ...metadata,
          reason: message(data['errors'] ?? data['result'] ?? 'agent failure'),
          subtype: string(data['subtype']),
          terminalReason: string(data['terminal_reason']),
          apiStatus: number(data['api_error_status']),
          ...(kind === undefined ? {} : { kind }),
        },
      };
    }
    let text: string;
    if (structured) {
      if (!Object.hasOwn(data, 'structured_output'))
        throw new Error('Claude did not return structured_output for the requested schema.');
      text = JSON.stringify(data['structured_output']);
    } else {
      if (typeof data['result'] !== 'string')
        throw new Error('Claude result is missing final text.');
      text = data['result'];
    }
    return { kind: 'success', response: { text, ...metadata } };
  });
}

/** Most characters kept of a refused answer; the runtime saves at most 256 KiB of one. */
const maxRefusedAnswer = 300_000;

/**
 * The last answer that Claude Code's own schema check refused, as JSON text. The answers of a
 * structured call go through a synthetic `StructuredOutput` tool, whose error result refuses one.
 */
class RefusedAnswer {
  #id: unknown;
  #text: string | null = null;

  public get text(): string | null {
    return this.#text;
  }
  public feed(data: Record<string, unknown>): void {
    if (data['type'] !== 'assistant' && data['type'] !== 'user') return;
    const content = record(data['message'])?.['content'];
    for (const item of Array.isArray(content) ? content : []) {
      const block = record(item);
      if (block?.['type'] === 'tool_use' && block['name'] === 'StructuredOutput') {
        this.#id = block['id'];
        this.#text = JSON.stringify(block['input'] ?? null).slice(0, maxRefusedAnswer);
      } else if (
        block?.['type'] === 'tool_result' &&
        block['tool_use_id'] === this.#id &&
        block['is_error'] !== true
      )
        this.#text = null;
    }
  }
}

/** Classify buffered Claude stdout: one terminal envelope, or stream-json lines with one. */
export function parseClaude(
  stdout: string,
  structured: boolean,
  requested: string | null = null,
): ProtocolOutcome {
  return classify(() => {
    let data: Record<string, unknown>;
    try {
      data = parse(stdout, 'Claude');
    } catch {
      const state = new ClaudeProtocol(structured, requested);
      for (const line of stdout.split(/\r?\n/u).filter((line) => line.trim()))
        state.feed(parse(line, 'Claude'));
      return state.finish();
    }
    if (data['type'] !== 'result') throw new Error('Claude did not return a terminal result.');
    return classifyClaudeResult(data, structured, claudeUsage(data, requested));
  });
}

/** Incremental Claude terminal state; startup and post-result events are accepted. @internal */
export class ClaudeProtocol {
  readonly #structured: boolean;
  readonly #requested: string | null;
  #outcome: ProtocolOutcome | undefined;
  #sessionId: string | null = null;
  #usage: AgentUsage | null = null;
  #text: string | null = null;
  // Has its own bound, so it is not part of retainedBytes: evidence must not fail a valid call.
  readonly #refused = new RefusedAnswer();
  /** What a continued conversation had cost before this session; undefined for a new one. */
  #earlier: EarlierTotals | undefined;

  public constructor(
    structured: boolean,
    requested: string | null = null,
    earlier?: EarlierTotals,
  ) {
    this.#structured = structured;
    this.#requested = requested;
    this.#earlier = earlier;
  }
  public get sessionId(): string | null {
    return this.#sessionId;
  }
  public get usage(): AgentUsage | null {
    return this.#usage;
  }
  public get text(): string | null {
    return this.#outcome?.kind === 'success' ? this.#outcome.response.text : this.#text;
  }
  public get retainedBytes(): number {
    return Buffer.byteLength(
      JSON.stringify({
        outcome: this.#outcome,
        sessionId: this.#sessionId,
        usage: this.#usage,
        text: this.#text,
      }),
    );
  }
  /** Consume one line decoded by `JSON.parse`. Its values are classified as they are. */
  public feed(data: Record<string, unknown>): void {
    if (typeof data['type'] !== 'string') throw new Error('Claude event is missing its type.');
    this.#sessionId ??= string(data['session_id']);
    if (this.#structured) this.#refused.feed(data);
    if (data['type'] !== 'result') return;
    if (this.#earlier && this.#usage === null) this.#earlier = claudeEarlier(data, this.#earlier);
    this.#usage = claudeUsage(data, this.#requested, this.#earlier);
    this.#outcome = classifyClaudeResult(data, this.#structured, this.#usage);
    this.#text = this.#outcome.kind === 'success' ? null : string(data['result']);
    if (
      this.#outcome.kind === 'failure' &&
      this.#outcome.failure.subtype === structuredRetriesSubtype
    )
      this.#text ??= this.#refused.text;
  }
  /**
   * The terminal outcome. `stderr`, when given, lets a failure without a kind be classified from
   * Claude Code's own `[claude-code:unrecognized_model]` tag.
   */
  public finish(stderr = ''): ProtocolOutcome {
    const outcome = this.#outcome ?? {
      kind: 'unparseable',
      reason: 'Claude did not return a terminal result.',
    };
    if (
      outcome.kind === 'failure' &&
      outcome.failure.kind === undefined &&
      claudeUnknownModel.test(stderr)
    )
      return { kind: 'failure', failure: { ...outcome.failure, kind: 'invalid-request' } };
    return outcome;
  }
}

/** Incremental Codex protocol state; command output and unknown events are never retained. @internal */
export class CodexProtocol {
  readonly #requested: string | null;
  readonly #textOptional: boolean;
  readonly #earlier: EarlierTotals | undefined;
  /**
   * `textOptional`: the answer comes another way, so a turn without a last message is a success.
   * `earlier`: what a continued conversation had used before this session.
   */
  public constructor(
    requested: string | null = null,
    textOptional = false,
    earlier?: EarlierTotals,
  ) {
    this.#requested = requested;
    this.#textOptional = textOptional;
    this.#earlier = earlier;
  }
  #text: string | undefined;
  #sessionId: string | null = null;
  #sawEvent = false;
  #completed = false;
  #tokens: AgentUsage | null = null;
  #failed: ApiError | undefined;
  #lastError: ApiError | undefined;
  readonly #notices: string[] = [];
  #waitingForNetwork = false;

  public get sessionId(): string | null {
    return this.#sessionId;
  }
  public get usage(): AgentUsage | null {
    return this.#tokens;
  }
  public get text(): string | null {
    return this.#text ?? null;
  }
  /** Whether the last thing that Codex printed says that it cannot reach the server. */
  public get waitingForNetwork(): boolean {
    return this.#waitingForNetwork;
  }
  public get retainedBytes(): number {
    return Buffer.byteLength(
      JSON.stringify({
        text: this.#text,
        sessionId: this.#sessionId,
        tokens: this.#tokens,
        failed: this.#failed,
        lastError: this.#lastError,
        notices: this.#notices,
      }),
    );
  }

  public feed(data: Record<string, unknown>): void {
    if (typeof data['type'] !== 'string') throw new Error('Codex event is missing its type.');
    this.#sawEvent = true;
    this.#waitingForNetwork = false;
    switch (data['type']) {
      case 'thread.started':
        if (typeof data['thread_id'] === 'string') this.#sessionId ??= data['thread_id'];
        break;
      case 'item.completed': {
        const item = record(data['item']);
        if (item?.['type'] === 'agent_message') {
          if (typeof item['text'] !== 'string')
            throw new Error('Codex agent_message is missing final text.');
          this.#text = item['text'];
        }
        break;
      }
      case 'turn.completed':
        this.#completed = true;
        this.#tokens = codexUsage(data['usage'], this.#requested, this.#earlier);
        break;
      case 'turn.failed':
        this.#failed = codexError(data['error'] ?? 'agent failure');
        if (data['usage'] !== undefined)
          this.#tokens = codexUsage(data['usage'], this.#requested, this.#earlier);
        break;
      case 'error': {
        const error = codexError(data['message'] ?? data['error'] ?? 'agent failure');
        this.#notices.push(error.reason);
        this.#waitingForNetwork = error.reason.startsWith(codexWaiting);
        if (this.#notices.length > 32) this.#notices.shift();
        if (!error.reason.startsWith('Reconnecting...')) this.#lastError = error;
        break;
      }
    }
  }

  /**
   * The terminal outcome. Codex reports its failures on stdout, except a missing login and a
   * conversation that it cannot open: those are a line of `stderr`, and count only when Codex sent no
   * event.
   */
  public finish(stderr = ''): ProtocolOutcome {
    return classify(() => {
      const early = [
        [codexNotLoggedIn, 'authentication'],
        [codexNoConversation, 'invalid-request'],
      ] as const;
      for (const [line, kind] of this.#sawEvent ? [] : early) {
        const reason = line.exec(stderr)?.[1];
        if (reason !== undefined)
          return {
            kind: 'failure',
            failure: {
              reason,
              subtype: null,
              terminalReason: null,
              apiStatus: null,
              sessionId: null,
              usage: null,
              kind,
            },
          };
      }
      if (this.#failed !== undefined || (!this.#completed && this.#notices.length > 0)) {
        const error = this.#failed ?? this.#lastError;
        const kind =
          error === undefined && this.#waitingForNetwork
            ? 'network'
            : codexKind(error, this.#notices);
        const history = this.#notices
          .filter((notice) => notice !== error?.reason)
          .join('; ')
          .slice(-4096);
        return {
          kind: 'failure',
          failure: {
            reason: `${error?.reason ?? 'Codex output ended without turn.completed; the call may have been interrupted.'}${history ? `; notices: ${history}` : ''}`,
            subtype: this.#failed === undefined ? 'error' : 'turn.failed',
            terminalReason: null,
            apiStatus: error?.status ?? null,
            apiCode: error?.code ?? null,
            sessionId: this.#sessionId,
            usage: this.#tokens,
            ...(kind === undefined ? {} : { kind }),
          },
        };
      }
      if (!this.#completed)
        throw new Error(
          'Codex output ended without turn.completed; the call may have been interrupted.',
        );
      if (this.#text === undefined && !this.#textOptional)
        throw new Error('Codex completed without a final agent_message.');
      return {
        kind: 'success',
        response: {
          text: this.#text ?? '',
          sessionId: this.#sessionId,
          usage: this.#tokens ?? codexUsage(undefined, this.#requested),
          ...(this.#notices.length ? { warnings: [...this.#notices] } : {}),
        },
      };
    });
  }
}

/** Classify buffered Codex JSONL through the same incremental protocol state. */
export function parseCodex(stdout: string, requested: string | null = null): ProtocolOutcome {
  return classify(() => {
    const state = new CodexProtocol(requested);
    for (const line of stdout.split(/\r?\n/u).filter((line) => line.trim()))
      state.feed(parse(line, 'Codex'));
    return state.finish();
  });
}
