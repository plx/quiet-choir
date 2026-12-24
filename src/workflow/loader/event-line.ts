import type { DecisionStepSummary } from '../runtime/decision-summary.js';
import type { ErrorKind, JsonValue } from '../runtime/model.js';
import { failureKind } from './failure-kind.js';

/** Hard cap on the UTF-8 byte length of one event line, without its newline. @internal */
export const EVENT_LINE_MAX_BYTES = 512;

/** Encoded byte budget of `msg` before the hard cap applies, so a typical line stays near 300. @internal */
export const EVENT_MESSAGE_BUDGET_BYTES = 200;

/** The event types `--events` writes; every other `WorkflowEvent` type is dropped. @internal */
export const eventLineTypes = [
  'run.started',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'run.suspended',
  'step.completed',
  'step.failed',
  'step.settled',
  'wait.opened',
  'wait.tolerated',
  'phase',
  'log',
] as const;

/** One written event type. @internal */
export type EventLineType = (typeof eventLineTypes)[number];

const lineTypes: ReadonlySet<string> = new Set(eventLineTypes);

/** Whether an event type is one the stream writes. @internal */
export function isEventLineType(type: string): type is EventLineType {
  return lineTypes.has(type);
}

/**
 * One line of the `--events` stream and of `workflow events`, in this key order. Absent fields are
 * omitted, never null, with one exception: `errorKind` is null on a `step.failed` line whose
 * attempt recorded no kind.
 * @internal
 */
export interface EventLine {
  /** ISO time of the event (`WorkflowEvent.at`, or the recorded time a follower derives it from). */
  readonly t: string;
  /** Run ID. */
  readonly run: string;
  /** Event type. */
  readonly ev: EventLineType;
  /** Full durable step ID; `run.failed` can name its root effect. */
  readonly step?: string;
  /** Persisted attempt count, on `step.failed` and `step.settled` only. */
  readonly attempt?: number;
  /**
   * The recorded failure kind, on `step.failed` and on `run.failed` that names a root effect.
   * Null on `step.failed` when no kind was recorded; absent on every other line.
   */
  readonly errorKind?: ErrorKind | null;
  /**
   * Whether `errorKind` is in the transient set (rate-limit, overloaded, network, timeout,
   * idle-timeout), as in failure documents. It does not promise the runtime will retry. Present exactly when
   * `errorKind` is.
   */
  readonly retryable?: boolean;
  /** The event's harness, or the one last seen on an `agent.*` event for this step. */
  readonly harness?: string;
  /**
   * Duration in milliseconds. `--events` measures it in its own process since the step's or the
   * execution's start; a record follower uses the recorded attempt or execution duration.
   */
  readonly ms?: number;
  /** Reported cost of a completed agent step. */
  readonly costUsd?: number;
  /**
   * The attempt's reported tool-call count (`diagnostics.toolUses`), on the `step.completed`,
   * `step.failed` and `step.settled` lines of an agent step whose attempt reported a count. Absent
   * when the count is unknown, such as for a registered adapter that does not count tools.
   */
  readonly toolUses?: number;
  /** Phase at the call site. */
  readonly phase?: string;
  /**
   * Truncated message: the run error, the step error on `step.failed` and `step.settled`, the
   * step's warnings on `step.completed` (`no-tool-use:` first, joined with `; `) or, for a
   * completed decision step, its {@link decisionMessage}, phase title, log text plus data, the open
   * question, or the tolerated poll error with its count.
   */
  readonly msg?: string;
}

/**
 * The raw values of one line before normalization and bounding. Both the live `--events` sink and
 * the record follower map their sources onto these fields and format them with
 * {@link formatEventFields}, so the two streams share one shape and one truncation rule. Empty,
 * null and non-finite values are omitted. @internal
 */
export interface EventLineFields {
  readonly t: string;
  readonly run: string;
  readonly ev: EventLineType;
  readonly step?: string | null | undefined;
  /** Kept only on `step.failed` and `step.settled`. */
  readonly attempt?: number | undefined;
  /**
   * Kept only on `step.failed` (where undefined means no recorded kind, written as null) and on
   * `run.failed` with a `step` (where undefined means the source has no kind, so the pair is omitted).
   */
  readonly errorKind?: ErrorKind | null | undefined;
  readonly harness?: string | undefined;
  readonly ms?: number | undefined;
  readonly costUsd?: number | null | undefined;
  /** Kept only on `step.completed`, `step.failed` and `step.settled`, and only as a non-negative safe integer. */
  readonly toolUses?: number | null | undefined;
  readonly phase?: string | null | undefined;
  /** The untruncated message; see {@link eventMessage}. */
  readonly msg?: string | undefined;
}

/** Whether a recorded tool count is a usable non-negative safe integer. @internal */
export function validToolUses(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const ellipsis = '…';

function encodedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - 2;
}

/** Cut at a code point so the JSON-encoded text plus a trailing ellipsis fits `max` bytes. */
function truncateEnd(text: string, max: number): string {
  if (encodedBytes(text) <= max) return text;
  const budget = max - encodedBytes(ellipsis);
  if (budget < 0) return '';
  let used = 0;
  let kept = '';
  for (const point of text) {
    const size = encodedBytes(point);
    if (used + size > budget) break;
    used += size;
    kept += point;
  }
  return kept + ellipsis;
}

/** Keep both ends of an identifier, joined by an ellipsis, within `max` encoded bytes. */
function truncateMiddle(text: string, max: number): string {
  if (encodedBytes(text) <= max) return text;
  const budget = max - encodedBytes(ellipsis);
  if (budget < 0) return '';
  const points = Array.from(text);
  const headBudget = Math.ceil(budget / 2);
  let head = 0;
  let used = 0;
  while (head < points.length) {
    const size = encodedBytes(points[head] ?? '');
    if (used + size > headBudget) break;
    used += size;
    head++;
  }
  let tail = points.length;
  while (tail > head) {
    const size = encodedBytes(points[tail - 1] ?? '');
    if (used + size > budget) break;
    used += size;
    tail--;
  }
  return `${points.slice(0, head).join('')}${ellipsis}${points.slice(tail).join('')}`;
}

/** Shrink `msg`, then `step` and `phase`, then `run`, until the line fits the hard cap. */
function fit(line: Record<string, unknown>): string {
  let text = JSON.stringify(line);
  for (const [key, cut] of [
    ['msg', truncateEnd],
    ['step', truncateMiddle],
    ['phase', truncateMiddle],
    ['run', truncateMiddle],
  ] as const) {
    const excess = Buffer.byteLength(text) - EVENT_LINE_MAX_BYTES;
    if (excess <= 0) return text;
    const value = line[key];
    if (typeof value !== 'string' || !value) continue;
    // Each cut removes at least `excess` encoded bytes; an undefined value drops the key.
    line[key] = cut(value, Math.max(0, encodedBytes(value) - excess)) || undefined;
    text = JSON.stringify(line);
  }
  return text;
}

/**
 * The step's warnings as one `msg`: `no-tool-use:` warnings first, then the rest in record order,
 * joined with `; `. Undefined when there are none. A `no-tool-use` warning therefore survives the
 * `msg` truncation however many other warnings precede it in the record. @internal
 */
export function warningsMessage(warnings: readonly string[] | undefined): string | undefined {
  if (warnings === undefined || warnings.length === 0) return undefined;
  const priority = (warning: string): boolean => warning.startsWith('no-tool-use:');
  return [...warnings.filter(priority), ...warnings.filter((warning) => !priority(warning))].join(
    '; ',
  );
}

/** A number as two decimals, or `?` when it is not finite. */
function decimals(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '?';
}

/**
 * A completed decision step as one `msg`: a header, `decision PROVIDER MODEL->SERVED IN/OUT tok N
 * att` (`-` for an absent provider, requested or served model, `?` for an unknown token total),
 * then `: ` and the questions joined with `, `, each `NAME=HEADLINE` followed by ` cC` when it has a
 * confidence. A score's headline is its value and level, as in `grade=2.10 good c0.70`. The header
 * comes first so it survives the `msg` truncation. @internal
 */
export function decisionMessage(summary: DecisionStepSummary): string {
  const tokens = (count: number | null): string => (count === null ? '?' : String(count));
  const { usage } = summary;
  const header = `decision ${summary.provider ?? '-'} ${summary.requestedModel ?? '-'}->${summary.servedModel ?? '-'} ${tokens(usage.inputTokens)}/${tokens(usage.outputTokens)} tok ${String(usage.attempts)} att`;
  const questions = summary.questions.map((question) => {
    const answer =
      typeof question.answer === 'number' ? decimals(question.answer) : (question.answer ?? '?');
    const headline =
      question.kind === 'score' && question.level !== undefined
        ? `${answer} ${question.level}`
        : answer;
    return `${question.name}=${headline}${question.confidence === undefined ? '' : ` c${decimals(question.confidence)}`}`;
  });
  return questions.length ? `${header}: ${questions.join(', ')}` : header;
}

/**
 * The untruncated `msg` of an event: the compact JSON of `question` in a `wait.opened` payload,
 * the message plus the compact JSON of non-null data for `log`, `tolerated N/LIMIT: message` (with
 * ` [code]` after LIMIT when the error had a code) for `wait.tolerated`, the bounded step `error`
 * (or nothing) for `step.failed` and `step.settled`, the {@link decisionMessage} of a completed
 * decision step, else the step's {@link warningsMessage} (or nothing) for `step.completed`, and the
 * message otherwise.
 * A `wait.tolerated` entry whose data lacks the counts falls back to its message.
 * @internal
 */
export function eventMessage(event: {
  readonly type: string;
  readonly message?: string | null | undefined;
  readonly error?: string | null | undefined;
  readonly data?: JsonValue | undefined;
  readonly warnings?: readonly string[] | undefined;
  readonly decision?: DecisionStepSummary | undefined;
}): string | undefined {
  if (event.type === 'step.failed' || event.type === 'step.settled')
    return event.error ?? undefined;
  if (event.type === 'step.completed')
    return event.decision === undefined
      ? warningsMessage(event.warnings)
      : decisionMessage(event.decision);
  if (event.type === 'wait.opened') {
    const data = event.data;
    const question =
      data !== null && typeof data === 'object' && !Array.isArray(data) ? data['question'] : null;
    return question === null || question === undefined ? undefined : JSON.stringify(question);
  }
  const text = event.message ?? '';
  if (event.type === 'wait.tolerated') {
    const data = event.data;
    if (data === null || data === undefined || typeof data !== 'object' || Array.isArray(data))
      return text;
    const { consecutive, tolerate, code } = data;
    if (typeof consecutive !== 'number' || typeof tolerate !== 'number') return text;
    const suffix = typeof code === 'string' && code ? ` [${code}]` : '';
    return `tolerated ${String(consecutive)}/${String(tolerate)}${suffix}: ${text}`;
  }
  if (event.type === 'log' && event.data !== undefined && event.data !== null)
    return `${text} ${JSON.stringify(event.data)}`;
  return text;
}

/**
 * Build one compact JSON line (without its newline) from raw fields: the ordered object
 * `{t, run, ev, step, attempt, errorKind, retryable, harness, ms, costUsd, toolUses, phase, msg}` with absent
 * values omitted, `msg` cut to {@link EVENT_MESSAGE_BUDGET_BYTES}, and the whole line fitted to
 * {@link EVENT_LINE_MAX_BYTES} UTF-8 bytes. This is the only formatter of event lines. @internal
 */
export function formatEventFields(fields: EventLineFields): string {
  const { step, attempt, harness, ms, costUsd, toolUses, msg } = fields;
  const kind =
    fields.ev === 'step.failed'
      ? failureKind(fields.errorKind ?? null)
      : fields.ev === 'run.failed' &&
          step !== null &&
          step !== undefined &&
          step !== '' &&
          fields.errorKind !== undefined
        ? failureKind(fields.errorKind)
        : undefined;
  const phase = typeof fields.phase === 'string' && fields.phase ? fields.phase : undefined;
  const line: Record<string, unknown> = {
    t: fields.t,
    run: fields.run,
    ev: fields.ev,
    ...(step === null || step === undefined || step === '' ? {} : { step }),
    ...((fields.ev === 'step.failed' || fields.ev === 'step.settled') && attempt !== undefined
      ? { attempt }
      : {}),
    // The one nullable field: a step.failed attempt without a recorded kind writes null.
    ...(kind === undefined ? {} : { errorKind: kind.errorKind, retryable: kind.retryable }),
    ...(harness === undefined ? {} : { harness }),
    ...(ms === undefined || !Number.isFinite(ms) ? {} : { ms }),
    ...(typeof costUsd === 'number' && Number.isFinite(costUsd) ? { costUsd } : {}),
    ...((fields.ev === 'step.completed' ||
      fields.ev === 'step.failed' ||
      fields.ev === 'step.settled') &&
    validToolUses(toolUses)
      ? { toolUses }
      : {}),
    ...(phase === undefined ? {} : { phase }),
    ...(msg ? { msg: truncateEnd(msg, EVENT_MESSAGE_BUDGET_BYTES) } : {}),
  };
  return fit(line);
}
