import { z } from 'zod';
import { errorMessage } from './fan-out.js';
import { boundedResponse, HarnessError } from './harness-error.js';
import { issueLines } from './issue-format.js';
import { jsonValue } from './json.js';
import type { HarnessResponse, JsonValue, ReportPort, ReportVerdict } from './model.js';
import type { AttemptReport } from './record.js';

/** Refused reports after which a session gets no further try. @internal */
export const maxRejectedReports = 5;
/** Refusals in a row for the same rules at the same places after which it gets none. @internal */
export const maxEqualRejections = 3;
/** How long a program may go on after a final verdict before the runtime stops it. @internal */
export const reportGraceMs = 60_000;
const maxLines = 20;
const maxLineLength = 300;
const maxReasonLength = 4096;

/** What {@link ReportGate} needs from the attempt that owns it. @internal */
export interface ReportGateOptions {
  /** Private directory of this attempt. */
  readonly directory: string;
  /** The call's original schema. */
  readonly schema: z.ZodType;
  /** The attempt's saved report; the gate keeps it up to date. */
  readonly record: AttemptReport;
  /** Save the run record. A verdict is returned only after this resolved. */
  readonly save: () => Promise<void>;
  /** Told about each refusal and the outcome, for progress. */
  readonly onVerdict?: (summary: string) => void;
}

/** The last refused report: its raw JSON text and the rules it broke. */
interface Rejection {
  readonly text: string;
  readonly issues: readonly z.core.$ZodIssue[];
}

function cut(line: string): string {
  if (line.length <= maxLineLength) return line;
  // Never leave half of a surrogate pair at the end.
  return `${line.slice(0, maxLineLength - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`;
}

/** The broken rules as the agent reads them: at most 20 lines of at most 300 characters. */
function brokenRules(issues: Rejection['issues']): string {
  const lines = issueLines(issues);
  return [
    ...lines.slice(0, maxLines).map((line) => `- ${cut(line)}`),
    ...(lines.length > maxLines ? [`- and ${String(lines.length - maxLines)} more`] : []),
  ].join('\n');
}

/**
 * Which rules a report broke, and where. Two reports with the same fingerprint failed in the same
 * way: numbers in a rule's text are left out, because such a text often quotes the wrong value.
 * @internal
 */
export function rejectionFingerprint(issues: Rejection['issues']): string {
  return JSON.stringify(
    issues
      .map((issue) => [
        issue.path.map(String).join('.'),
        issue.code,
        issueLines([{ ...issue, path: [] }])
          .join('\n')
          .replace(/\d+/gu, '#'),
      ])
      .map((entry) => JSON.stringify(entry))
      .sort(),
  );
}

/** A problem with the call of the tool itself, in the shape of a broken rule. */
function callIssue(field: string, message: string): z.core.$ZodIssue {
  return { code: 'custom', path: [field], message, input: undefined };
}

/**
 * The runtime's side of `answerBy: 'report'` for one attempt: it judges reports one at a time,
 * enforces the limits of a session, and saves each verdict before it returns it, so the agent never
 * reads "Accepted" for something that can be lost. The first accepted report or refusal stands.
 * @internal
 */
export class ReportGate implements ReportPort {
  public readonly directory: string;
  readonly #options: ReportGateOptions;
  readonly #overdue = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #state: 'open' | 'accepted' | 'declined' | 'spent' = 'open';
  #answer: JsonValue = null;
  #rejection: Rejection | undefined;
  #fingerprint: string | undefined;
  #equal = 0;
  /** What the schema threw instead of judging, such as an asynchronous refinement. */
  #broken: { readonly error: unknown } | undefined;

  public constructor(options: ReportGateOptions) {
    this.directory = options.directory;
    this.#options = options;
  }

  /** Aborts {@link reportGraceMs} after a final verdict, unless {@link close} was called. */
  public get overdue(): AbortSignal {
    return this.#overdue.signal;
  }

  /** Whether a final verdict was given, so how the program ends no longer matters. */
  public get final(): boolean {
    return this.#state !== 'open';
  }

  /** Whether an answer was accepted. */
  public get accepted(): boolean {
    return this.#state === 'accepted';
  }

  public submit(result: unknown): Promise<ReportVerdict> {
    return this.#next(() => this.#judge(result));
  }

  public decline(reason: string): Promise<ReportVerdict> {
    return this.#next(async () => {
      const text = reason.trim();
      if (text === '')
        return this.#reject('', [
          callIssue('reason', 'Say what stopped you, in one or two sentences.'),
        ]);
      this.#options.record.declined = {
        at: new Date().toISOString(),
        reason: text.slice(0, maxReasonLength),
      };
      return this.#finish('declined', 'Noted: this task ends without a result. End your turn now.');
    });
  }

  /** The program has ended: stop the clock. */
  public close(): void {
    clearTimeout(this.#timer);
  }

  /**
   * The raw JSON of the accepted answer, for the call's schema. Without one it throws the failure
   * of the attempt: `declined` with the agent's reason, `schema` when the last report was refused,
   * else `no-report`.
   */
  public answer(harness: string, response: HarnessResponse): JsonValue {
    if (this.#state === 'accepted') return this.#answer;
    if (this.#broken) throw this.#broken.error;
    const { declined } = this.#options.record;
    if (declined) throw this.#failure(harness, 'declined', declined.reason, response);
    if (this.#rejection) {
      // What `schema.parse` throws: an `Error`, which a plain `ZodError` is not, with its frames.
      const error = new z.ZodRealError([...this.#rejection.issues]);
      Error.captureStackTrace(error);
      throw error;
    }
    throw this.#failure(
      harness,
      'no-report',
      `${harness} ended its session without a report. Its last message is saved as the attempt's response.`,
      response,
    );
  }

  /** The last refused report, bounded like any other rejected response, or undefined. */
  public rejected(): ReturnType<typeof boundedResponse> | undefined {
    return this.#state === 'accepted' || this.#state === 'declined' || !this.#rejection
      ? undefined
      : boundedResponse(this.#rejection.text);
  }

  #failure(
    harness: string,
    kind: 'declined' | 'no-report',
    message: string,
    response: HarnessResponse,
  ): HarnessError {
    const error = new HarnessError({
      harness,
      kind,
      exit: { code: 0, signal: null },
      failure: null,
      reason: message,
      stderr: '',
      stdout: '',
      rawText: response.text,
      sessionId: response.sessionId,
    });
    error.message = message;
    return error;
  }

  /** Judge one call at a time, and none after a final verdict. */
  #next(judge: () => Promise<ReportVerdict>): Promise<ReportVerdict> {
    const verdict = this.#queue.then(() => {
      if (this.#state === 'open') return judge();
      const taken = this.#state === 'accepted' || this.#state === 'declined';
      return {
        accepted: taken,
        final: true,
        message: taken
          ? 'Your first report stands. End your turn now.'
          : 'No more reports are read. End your turn now.',
      };
    });
    this.#queue = verdict.catch(() => undefined);
    return verdict;
  }

  async #judge(result: unknown): Promise<ReportVerdict> {
    if (result === undefined)
      return this.#reject('', [callIssue('result', 'Missing. Put the whole answer in `result`.')]);
    const text = JSON.stringify(result);
    let answer: JsonValue;
    try {
      answer = jsonValue(result, 'The result', { canonical: false });
    } catch (error) {
      return this.#reject(text, [callIssue('result', errorMessage(error))]);
    }
    let parsed: z.ZodSafeParseResult<unknown>;
    try {
      parsed = this.#options.schema.safeParse(answer);
    } catch (error) {
      this.#broken = { error };
      return this.#finish('spent', 'The report could not be checked. End your turn now.');
    }
    if (!parsed.success) return this.#reject(text, parsed.error.issues);
    this.#answer = answer;
    this.#options.record.accepted = { at: new Date().toISOString(), value: answer };
    return this.#finish('accepted', 'Accepted. Your task is finished. End your turn now.');
  }

  async #reject(text: string, issues: Rejection['issues']): Promise<ReportVerdict> {
    const { record } = this.#options;
    const fingerprint = rejectionFingerprint(issues);
    this.#equal = fingerprint === this.#fingerprint ? this.#equal + 1 : 1;
    this.#fingerprint = fingerprint;
    this.#rejection = { text, issues };
    record.rejected++;
    const count = `Rejected (${String(record.rejected)} of ${String(maxRejectedReports)}).`;
    const rules = brokenRules(issues);
    this.#options.onVerdict?.(`Report rejected: ${rules.split('\n')[0]?.slice(2) ?? ''}`);
    if (record.rejected >= maxRejectedReports || this.#equal >= maxEqualRejections)
      return this.#finish(
        'spent',
        `${count} No more reports are read. End your turn now. The report broke these rules:\n${rules}`,
      );
    await this.#options.save();
    return {
      accepted: false,
      final: false,
      message: `${count} Fix these and call report again:\n${rules}`,
    };
  }

  async #finish(state: 'accepted' | 'declined' | 'spent', message: string): Promise<ReportVerdict> {
    await this.#options.save();
    this.#state = state;
    if (state !== 'spent') this.#options.onVerdict?.(`Report ${state}`);
    this.#timer = setTimeout(() => {
      this.#overdue.abort(
        new Error(
          `The program was stopped because it had not ended ${String(reportGraceMs / 1000)} seconds after its final report.`,
        ),
      );
    }, reportGraceMs);
    return { accepted: state !== 'spent', final: true, message };
  }
}
