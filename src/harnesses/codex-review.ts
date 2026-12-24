import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import { reviewVerdict, tomlLiteral, z } from '../harness-kit.js';
import type { AgentUsage, ReviewAnswer, ReviewFinding, ReviewRequest } from '../harness-kit.js';
import type { ProtocolOutcome } from './protocol.js';
import { codexUsage } from './usage.js';

/*
 * Codex's own code review, `codex exec review` (ADR 0072). Its printed answer drops the verdict and
 * the priority numbers, prints an unusable reply exactly like a clean review, and reports zero
 * tokens. The session files in CODEX_HOME hold all of it, so a review runs in a private home without
 * --ephemeral and is read from there: from the thread's own file the structured review, and from the
 * file of its review subagent the token count. Their format is not documented. When a file is
 * missing or has another shape, the findings are read from the printed text instead.
 */

/** The configuration of a review, for the arguments in front of the `review` command. @internal */
export function codexReviewConfig(review: ReviewRequest, model: string | undefined): string[] {
  return [
    // A review_model in Codex's defaults would win over --model for a review.
    ...(model === undefined ? [] : [`review_model=${tomlLiteral(model)}`]),
    // Codex refuses a prompt next to a target, and passes these to its reviewer.
    ...(review.focus === null ? [] : [`developer_instructions=${tomlLiteral(review.focus)}`]),
  ].flatMap((setting) => ['--config', setting]);
}

/** The command and its target, the last arguments. @internal */
export function codexReviewCommand({ target, from, to }: ReviewRequest): string[] {
  return target === 'base' ? ['review', '--base', from] : ['review', '--commit', to];
}

const severities = ['critical', 'high', 'medium', 'low'] as const;

/** Codex's priority 0 to 3 as a severity. Any other label counts as `high`, so no gate misses it. */
function severity(priority: number | null): ReviewFinding['severity'] {
  return severities[priority ?? 1] ?? 'high';
}

const priorityTag = /^\[P(\d)\]\s*/u;

/** The number in a title's `[P1]` tag, or null. */
function taggedPriority(title: string): number | null {
  const digit = priorityTag.exec(title)?.[1];
  return digit === undefined ? null : Number(digit);
}

const lineNumber = (value: number | undefined): number | null =>
  value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : null;

/**
 * A path as the reviewer wrote it, relative to the repository `root`. The reviewer builds absolute
 * paths from its working directory, which can be spelled through a symbolic link.
 */
async function repositoryPath(path: string, root: string): Promise<string> {
  if (!isAbsolute(path)) return normalize(path).split(sep).join('/');
  for (const place of [path, await realpath(path).catch(() => path)]) {
    const inside = relative(root, place);
    if (inside !== '' && inside.split(sep)[0] !== '..' && !isAbsolute(inside))
      return inside.split(sep).join('/');
  }
  return path;
}

const sessionReview = z.object({
  findings: z.array(
    z.object({
      title: z.string(),
      body: z.string(),
      priority: z.number().nullish(),
      confidence_score: z.number().nullish(),
      code_location: z.object({
        absolute_file_path: z.string(),
        line_range: z.object({ start: z.number(), end: z.number() }),
      }),
    }),
  ),
  overall_correctness: z.string(),
  overall_explanation: z.string(),
});
type SessionReview = z.output<typeof sessionReview>;

/** The verdict that Codex asks its model for, or null for any other text. */
function sessionVerdict(correctness: string): ReviewAnswer['verdict'] | null {
  const said = /^\W*patch is (in)?correct\b/iu.exec(correctness);
  return said === null ? null : said[1] === undefined ? 'pass' : 'fail';
}

/** The answer in a structured review, or null when the model did not reply with one. */
function sessionAnswer(review: SessionReview): ReviewAnswer | null {
  const findings = review.findings.map((finding): ReviewFinding => {
    const priority = finding.priority ?? taggedPriority(finding.title);
    const { start, end } = finding.code_location.line_range;
    return {
      title: finding.title.replace(priorityTag, ''),
      body: finding.body,
      file: finding.code_location.absolute_file_path,
      line: lineNumber(start),
      endLine: lineNumber(end),
      severity: severity(priority),
      preExisting: false,
      native: { priority, confidence_score: finding.confidence_score ?? null },
    };
  });
  const verdict = sessionVerdict(review.overall_correctness);
  // Codex wraps a reply that is no review as an explanation without findings or a verdict.
  if (verdict === null && findings.length === 0) return null;
  return {
    verdict: verdict ?? reviewVerdict(findings),
    verdictFrom: verdict === null ? 'findings' : 'harness',
    summary: review.overall_explanation,
    findings,
    complete: true,
  };
}

/** Where Codex's printed review starts to list its findings. */
const listHeading = /^(?:Full review comments|Review comment):$/mu;
/** `- [P1] Title — /absolute/path:10-12` */
const printedFinding = /^- (.*) — (.+):(\d+)-(\d+)$/u;

/** The answer in a printed review, or null when it lists no finding that can be read. */
function printedAnswer(text: string): ReviewAnswer | null {
  const heading = listHeading.exec(text);
  if (heading === null) return null;
  const findings: (ReviewFinding & { body: string })[] = [];
  let complete = true;
  for (const line of text.slice(heading.index + heading[0].length).split('\n')) {
    const head = printedFinding.exec(line);
    if (head) {
      const [, title = '', path = '', start, end] = head;
      const priority = taggedPriority(title);
      findings.push({
        title: title.replace(priorityTag, ''),
        body: '',
        file: path,
        line: lineNumber(Number(start)),
        endLine: lineNumber(Number(end)),
        severity: severity(priority),
        preExisting: false,
        native: { priority },
      });
    } else if (line.startsWith('- ')) complete = false;
    else {
      const last = findings.at(-1);
      if (last && line.startsWith('  ')) last.body += `${last.body ? '\n' : ''}${line.slice(2)}`;
    }
  }
  if (findings.length === 0) return null;
  return {
    verdict: reviewVerdict(findings),
    verdictFrom: 'findings',
    summary: text.slice(0, heading.index).trim(),
    findings,
    complete,
  };
}

/** What the session files of one review say. */
interface SessionEvidence {
  /** The structured review; null when Codex ended without one, undefined when it was not found. */
  readonly review: SessionReview | null | undefined;
  /** Codex's own token totals of the reviewer, or undefined. */
  readonly tokens: unknown;
}

/** Past this size a session file is not read: its text would not fit into one string. */
const maxSessionBytes = 256 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** One line of a session file. */
interface SessionLine {
  readonly type: unknown;
  readonly payload: Record<string, unknown>;
}

/** The lines of a session file that mention one of `names`, in order. */
async function sessionLines(path: string, names: readonly string[]): Promise<SessionLine[]> {
  if ((await stat(path)).size > maxSessionBytes) return [];
  const lines: SessionLine[] = [];
  for (const text of (await readFile(path, 'utf8')).split('\n')) {
    if (!names.some((name) => text.includes(`"${name}"`))) continue;
    try {
      const line = record(JSON.parse(text));
      const payload = record(line?.['payload']);
      if (payload) lines.push({ type: line?.['type'], payload });
    } catch {
      // A program that was stopped leaves half a line.
    }
  }
  return lines;
}

/** The token totals in a reviewer's session file, or undefined when it counted nothing. */
function tokenTotals(lines: readonly SessionLine[]): unknown {
  const info = lines
    .map(({ payload }) => record(payload['info']))
    .findLast((value) => value !== undefined);
  const totals = record(info?.['total_token_usage']);
  return Object.values(totals ?? {}).some((count) => typeof count === 'number' && count > 0)
    ? totals
    : undefined;
}

/**
 * Read the review of thread `threadId` from the session files below `home`. Nothing here fails the
 * call: what cannot be found or read is left out.
 */
async function readSessionEvidence(
  home: string,
  threadId: string | null,
): Promise<SessionEvidence> {
  let review: SessionEvidence['review'];
  const reviewers: unknown[] = [];
  try {
    const directory = join(home, 'sessions');
    for (const file of threadId === null ? [] : await readdir(directory, { recursive: true })) {
      if (!file.endsWith('.jsonl')) continue;
      const path = join(directory, file);
      if (file.endsWith(`${String(threadId)}.jsonl`)) {
        const exit = (await sessionLines(path, ['ExitedReviewMode']))
          .map(({ payload }) => record(payload['item']))
          .findLast((item) => item?.['type'] === 'ExitedReviewMode');
        const parsed = sessionReview.nullable().safeParse(exit?.['review_output']);
        if (parsed.success) review = parsed.data;
        continue;
      }
      const lines = await sessionLines(path, ['session_meta', 'token_count']);
      const meta = lines.find(({ type }) => type === 'session_meta')?.payload;
      if (
        meta?.['parent_thread_id'] === threadId &&
        record(meta['source'])?.['subagent'] === 'review'
      )
        reviewers.push(tokenTotals(lines));
    }
  } catch {
    // The caller has a fallback for whatever is missing.
  }
  return { review, tokens: reviewers.length === 1 ? reviewers[0] : undefined };
}

/** What {@link codexReviewOutcome} needs to know about the call. */
interface ReviewContext {
  readonly review: ReviewRequest;
  /** The private CODEX_HOME of the call. */
  readonly home: string;
  readonly sessionId: string | null;
  readonly requestedModel: string | null;
}

/**
 * Turn the protocol outcome of a review into one whose text is a {@link ReviewAnswer} as JSON. A
 * reply that has no readable findings and no readable verdict is a failure of kind `schema`, never a
 * clean review. The usage comes from the session file, and is unknown without it. @internal
 */
export async function codexReviewOutcome(
  outcome: ProtocolOutcome,
  { review, home, sessionId, requestedModel }: ReviewContext,
): Promise<ProtocolOutcome> {
  if (outcome.kind === 'unparseable') return outcome;
  const evidence = await readSessionEvidence(home, sessionId);
  const usage: AgentUsage = codexUsage(evidence.tokens, requestedModel);
  if (outcome.kind === 'failure')
    return { kind: 'failure', failure: { ...outcome.failure, usage } };
  const { response } = outcome;
  const answer =
    evidence.review === undefined
      ? printedAnswer(response.text)
      : evidence.review && sessionAnswer(evidence.review);
  if (!answer)
    return {
      kind: 'failure',
      failure: {
        reason: `Codex returned no review that can be read: ${JSON.stringify(response.text.trim().slice(0, 512))}`,
        subtype: 'review',
        terminalReason: null,
        apiStatus: null,
        sessionId: response.sessionId,
        usage,
        kind: 'schema',
      },
    };
  const findings = await Promise.all(
    answer.findings.map(async (finding) => ({
      ...finding,
      file: await repositoryPath(finding.file, review.root),
    })),
  );
  return {
    kind: 'success',
    response: {
      ...response,
      text: JSON.stringify({ ...answer, findings } satisfies ReviewAnswer),
      usage,
      ...(evidence.review === undefined
        ? {
            warnings: [
              ...(response.warnings ?? []),
              'Codex left no session file that quiet-choir can read. The findings come from its printed review, so the verdict is worked out from them.',
            ],
          }
        : {}),
    },
  };
}
