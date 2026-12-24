import { ConfigurationError, reviewVerdict, z } from '../harness-kit.js';
import type {
  AgentUsage,
  ClaudeOptions,
  PromptText,
  ReviewAnswer,
  ReviewFinding,
  ReviewRequest,
} from '../harness-kit.js';
import type { ProtocolOutcome } from './protocol.js';
import { repositoryPath } from './repository-path.js';
import { isOlderVersion } from './tested-versions.js';

/*
 * Claude Code's own code review, `/code-review` (ADR 0072). Sent as the prompt, the command prints
 * nothing until it ends, reports a rate limit or a failed login as a success, and ignores the dollar
 * limit. So a short outer call starts it through the Skill tool instead: one tool call, and then a
 * closing word. The findings come from the tool's own result. No permission rule can hold the outer
 * agent to that one call, so this module reads each line as it arrives and throws when the agent does
 * something else, which stops the program.
 */

/**
 * The oldest Claude Code that can review for a workflow. Before 2.1.328 findings have no severity, and
 * before 2.1.339 the flags that keep nits and old bugs in the list are read as part of the target.
 */
const oldestReviewer = '2.1.339';

/** Refuse a Claude Code that is known to be too old. An unknown version is checked again at its init. */
export function checkClaudeReviewer(version: string | null | undefined): void {
  if (version != null && isOlderVersion(version, oldestReviewer))
    throw new ConfigurationError(
      `A Claude review needs Claude Code ${oldestReviewer} or newer, and this one is ${version}. Update Claude Code, then resume the run.`,
    );
}

/**
 * The options of the outer call. The reviewer has the same tools, and in `dontAsk` mode Claude Code
 * itself refuses every shell command that does more than read. @internal
 */
export function claudeReviewOptions(options: PromptText<ClaudeOptions>): PromptText<ClaudeOptions> {
  return {
    ...options,
    tools: ['Read', 'Grep', 'Glob', 'Bash', 'Skill'],
    allowedTools: ['Read', 'Grep', 'Glob'],
    permissionMode: 'dontAsk',
    // The role's effort is the level of the review; starting it needs none.
    effort: 'low',
    // Claude Code does not count the reviewer's turns.
    maxTurns: 10,
  };
}

/**
 * Variables of the person's own environment that would give the review another level or the reviewer
 * another model than the role names. A role that sets one in `env` keeps it. @internal
 */
export const claudeReviewScrub: readonly string[] = [
  'CLAUDE_CODE_EFFORT_LEVEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
];

/**
 * What the outer agent must pass to `/code-review`. Without a level or a limit of findings, the
 * command takes the ones that the person typed last, also in an earlier session. @internal
 */
export function claudeReviewArguments(
  { target, from, to, focus }: ReviewRequest,
  { effort }: Pick<ClaudeOptions, 'effort'>,
): string {
  return [
    effort ?? 'high',
    `${from}${target === 'base' ? '...' : '..'}${to}`,
    '--include-nits',
    '--include-pre-existing',
    '--max-findings default',
    // The command takes every word that starts with -- as a flag, unless it is quoted.
    ...(focus ?? '')
      .split(/\s+/u)
      .filter(Boolean)
      .map((word) => (word.startsWith('--') ? `\`${word}\`` : word)),
  ].join(' ');
}

/** The prompt of the outer call. @internal */
export function claudeReviewPrompt(args: string): string {
  return `Call the Skill tool once, with exactly this input:

${JSON.stringify({ skill: 'code-review', args })}

Change nothing in it, and do nothing else before it. When the tool has returned, reply with the single word done.
`;
}

const severities: ReadonlyMap<string | null, ReviewFinding['severity']> = new Map([
  ['important', 'high'],
  ['pre_existing', 'medium'],
  ['nit', 'low'],
]);

/** One finding. Any label but the three known ones counts as `high`, so no gate misses it. */
function finding(
  fields: Pick<ReviewFinding, 'title' | 'body' | 'file' | 'line' | 'endLine'>,
  severity: string | null,
  category: string | null,
): ReviewFinding {
  return {
    ...fields,
    severity: severities.get(severity) ?? 'high',
    preExisting: severity === 'pre_existing',
    native: { severity, category },
  };
}

const lineNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;

const list = z.array(
  z.object({
    file: z.string(),
    line: z.unknown(),
    summary: z.string(),
    failure_scenario: z.string().nullish(),
    severity: z.string().nullish(),
    category: z.string().nullish(),
  }),
);

/** The findings in a JSON list, or null when the text is none. */
function listedFindings(text: string): ReviewFinding[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = list.safeParse(value);
  return parsed.success
    ? parsed.data.map((item) =>
        finding(
          {
            title: item.summary,
            body: item.failure_scenario ?? '',
            file: item.file,
            line: lineNumber(item.line),
            endLine: null,
          },
          item.severity ?? null,
          item.category ?? null,
        ),
      )
    : null;
}

/** A fenced block. Its closing fence ends a line, which no text inside a JSON string can. */
const fenced = /^```\w*[^\S\n]*\n([\s\S]*?)```[^\S\n]*$/gmu;
/** From the first line that opens a list to the last one that closes it. */
const bare = /^[^\S\n]*(\[[\s\S]*\])[^\S\n]*$/mu;
/** `math.ts:12 — important — [security] What is wrong. Fix: …`, the form of a `low` review. */
const findingLine =
  /^(?:[-*]\s+)?`?([^`]+?):(\d+)(?:-(\d+))?`?\s+[—–-]\s+(?:(important|pre_existing|nit)\s+[—–-]\s+)?(?:\[([\w-]+)\]\s+)?(.+)$/u;

/** What a reviewer's reply holds. */
interface Reply {
  readonly findings: ReviewFinding[];
  /** The lines beside the findings. */
  readonly notes: string[];
  /** Whether each finding is a line of text, so that a note could be a finding in another form. */
  readonly lines: boolean;
}

const textLines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !/^```\w*$/u.test(line));

/** Read a reviewer's reply: a JSON list, with or without a fence, or lines. Null when it is neither. */
function readReply(text: string): Reply | null {
  for (const match of [[...text.matchAll(fenced)].at(-1), bare.exec(text)]) {
    const findings = match && listedFindings(match[1] ?? '');
    if (findings)
      return {
        findings,
        notes: textLines(
          `${text.slice(0, match.index)}\n${text.slice(match.index + match[0].length)}`,
        ),
        lines: false,
      };
  }
  const findings: ReviewFinding[] = [];
  const notes: string[] = [];
  let none = false;
  for (const line of textLines(text)) {
    const [, file, start, end, severity, category, title] = findingLine.exec(line) ?? [];
    if (file !== undefined && title !== undefined)
      findings.push(
        finding(
          {
            title,
            body: '',
            file,
            line: lineNumber(Number(start)),
            endLine: lineNumber(Number(end)),
          },
          severity ?? null,
          category ?? null,
        ),
      );
    else if (line === '(none)') none = true;
    else notes.push(line);
  }
  return findings.length > 0 || none ? { findings, notes, lines: true } : null;
}

/** The answer in a reviewer's reply and what to warn about, or null when the reply is no review. */
function reviewAnswer(
  text: string,
  looked: boolean,
): { readonly answer: ReviewAnswer; readonly warnings: string[] } | null {
  const reply = readReply(text);
  if (reply === null) return null;
  const { findings, notes, lines } = reply;
  // Claude Code writes the first line itself. It has the reviewer write the ones on REVIEW.md.
  const cutShort = notes.filter((note) => /^Second look didn.t finish\b/u.test(note));
  const rules = notes.filter((note) => !cutShort.includes(note) && note.includes('REVIEW.md'));
  const others = notes.filter((note) => !cutShort.includes(note) && !rules.includes(note));
  const missing = [
    ...(cutShort.length ? ['Claude did not finish its second look at the change.'] : []),
    // Such as that it could not read the change: it is told to say so and to report nothing.
    ...(others.length && (lines || findings.length === 0)
      ? [`Claude also wrote: ${others.join(' ').slice(0, 1024)}`]
      : []),
    ...(looked || findings.length
      ? []
      : ['Claude listed no finding, but its reviewer never read the change.']),
  ];
  return {
    answer: {
      verdict: reviewVerdict(findings),
      verdictFrom: 'findings',
      summary: notes.join('\n'),
      findings,
      complete: missing.length === 0,
    },
    warnings: [
      ...missing.map((reason) => `The review is not complete. ${reason}`),
      ...rules.filter((note) => !note.startsWith('Followed REVIEW.md')),
    ],
  };
}

/** How Claude Code writes that an API call failed. It returns this as the text of the review. */
const apiFailure = /^(?:[^.\n]{1,80}\. )?API Error: (?:Request rejected \()?(\d{3})?/u;

/** The `code` of the error with which {@link ClaudeReview} stops the program. @internal */
export const reviewStopped = 'QUIET_CHOIR_REVIEW_STOPPED';

function stop(reason: string): Error {
  return Object.assign(new Error(reason), { code: reviewStopped });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The blocks of one type in a stream line's message. */
function blocks(event: Record<string, unknown>, type: string): Record<string, unknown>[] {
  const content = record(event['message'])?.['content'];
  return Array.isArray(content)
    ? content.flatMap((item) => {
        const block = record(item);
        return block?.['type'] === type ? [block] : [];
      })
    : [];
}

const shown = (value: unknown): string =>
  (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 512);
const oneLine = (text: string): string => text.trim().split(/\s+/u).join(' ');

/** Follows one outer call from its stream lines and says what became of the review. @internal */
export class ClaudeReview {
  /** The arguments that the outer agent must pass on. */
  public readonly arguments: string;
  readonly #root: string;
  /** The tool call that runs the review, once the agent has made it. */
  #call: string | undefined;
  /** Whether a tool call of the reviewer has succeeded. A refused one shows it nothing. */
  #looked = false;
  /** Whether the last report up to the end of the review says that the plan refuses requests. */
  #limited = false;
  #text: string | null = null;
  #answer: ReturnType<typeof reviewAnswer> = null;

  public constructor(review: ReviewRequest, options: Pick<ClaudeOptions, 'effort'>) {
    this.arguments = claudeReviewArguments(review, options);
    this.#root = review.root;
  }

  /** The reviewer's reply, or null when the review has not ended. */
  public get text(): string | null {
    return this.#text;
  }

  /** Read one decoded line. Throws an error of code {@link reviewStopped} to stop the program. */
  public feed(event: Record<string, unknown>): void {
    const parent = event['parent_tool_use_id'];
    if (event['type'] === 'system' && event['subtype'] === 'init') {
      const version = event['claude_code_version'];
      checkClaudeReviewer(typeof version === 'string' ? version : null);
    } else if (event['type'] === 'rate_limit_event') {
      const window = record(event['rate_limit_info']);
      // A used-up window does not stop an account that pays for extra usage.
      if (this.#text === null)
        this.#limited = window?.['status'] === 'rejected' && window['isUsingOverage'] !== true;
    } else if (typeof parent === 'string')
      this.#looked ||=
        parent === this.#call &&
        blocks(event, 'tool_result').some((block) => block['is_error'] !== true);
    else if (event['type'] === 'assistant')
      for (const block of blocks(event, 'tool_use')) this.#called(block);
    else if (event['type'] === 'user')
      for (const block of blocks(event, 'tool_result'))
        if (this.#call !== undefined && block['tool_use_id'] === this.#call)
          this.#ended(block['content'], record(event['tool_use_result']));
  }

  /** The outer agent called a tool: it may only start this review, once. */
  #called({ id, name, input }: Record<string, unknown>): void {
    // The stream can repeat a message.
    if (this.#call !== undefined && id === this.#call) return;
    const call = record(input);
    const args = call?.['args'];
    if (
      this.#call !== undefined ||
      typeof id !== 'string' ||
      name !== 'Skill' ||
      call?.['skill'] !== 'code-review' ||
      typeof args !== 'string' ||
      oneLine(args) !== this.arguments
    )
      throw stop(
        this.#call === undefined
          ? `Claude did not start the review as asked. It called ${shown(name)} with ${shown(input)}.`
          : `Claude called ${shown(name)} with ${shown(input)} after it had started the review.`,
      );
    this.#call = id;
  }

  /** The tool returned. */
  #ended(content: unknown, report: Record<string, unknown> | undefined): void {
    const printed = typeof content === 'string' ? content : JSON.stringify(content);
    const result = report?.['status'] === 'forked' ? report['result'] : undefined;
    const text =
      typeof result === 'string'
        ? result
        : /\(forked execution\)\.\s*Result:\n([\s\S]*)$/u.exec(printed)?.[1];
    if (text === undefined)
      throw stop(
        `Claude Code did not run its own reviewer, but answered: ${shown(printed)}. With isolation 'inherit', a skill of the repository or the user that is named code-review takes its place.`,
      );
    this.#text = text;
    this.#answer = reviewAnswer(text, this.#looked);
  }

  /**
   * Turn the outcome of the program into that of the review, whose text is a {@link ReviewAnswer} as
   * JSON. A list that has arrived is the answer, whatever the program did after it. Without one the
   * outcome is a failure. The session and the usage are those that the stream reported.
   */
  public async outcome(
    program: ProtocolOutcome,
    stream: { readonly sessionId: string | null; readonly usage: AgentUsage },
  ): Promise<ProtocolOutcome> {
    const { turns, permissionDenials } =
      program.kind === 'success'
        ? program.response
        : program.kind === 'failure'
          ? program.failure
          : {};
    const reported = {
      ...stream,
      ...(turns === undefined ? {} : { turns }),
      ...(permissionDenials === undefined ? {} : { permissionDenials }),
    };
    if (this.#answer) {
      const { answer, warnings } = this.#answer;
      const findings = await Promise.all(
        answer.findings.map(async (item) => ({
          ...item,
          file: await repositoryPath(item.file, this.#root),
        })),
      );
      const failed = program.kind === 'failure' ? program.failure : program;
      return {
        kind: 'success',
        response: {
          ...reported,
          text: JSON.stringify({ ...answer, findings } satisfies ReviewAnswer),
          warnings: [
            ...warnings,
            ...('reason' in failed
              ? [`The review had finished when Claude Code failed: ${failed.reason.slice(0, 1024)}`]
              : []),
          ],
        },
      };
    }
    // What the program says about itself is better than the text of a review that failed with it.
    if (program.kind === 'failure') return program;
    const text = this.#text?.trim();
    if (text === undefined && program.kind === 'unparseable') return program;
    const api = apiFailure.exec(text ?? '');
    const status = api?.[1];
    return {
      kind: 'failure',
      failure: {
        ...reported,
        reason:
          text === undefined
            ? 'Claude did not start the review.'
            : api || this.#limited
              ? text.slice(0, 1024)
              : `Claude returned no review that can be read: ${JSON.stringify(text.slice(0, 512))}`,
        subtype: 'review',
        terminalReason: null,
        apiStatus: status === undefined ? null : Number(status),
        // The text of a used-up subscription window has no status: the report before it says so.
        ...(status === undefined && this.#limited
          ? { kind: 'rate-limit' }
          : api
            ? {}
            : { kind: 'schema' }),
      },
    };
  }
}
