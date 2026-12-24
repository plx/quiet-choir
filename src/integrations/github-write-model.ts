/**
 * Pure parts of the reconciled `quiet-choir/github` writes
 * ([ADR 0046](../../docs/decisions/0046-reconciled-github-writes.md)) and the pull request and
 * check writes ([ADR 0047](../../docs/decisions/0047-pull-request-writes-and-head-pinned-merge.md)):
 * the marker, the request builders and their stdin bodies, the response and result schemas, and the
 * decisions each write makes from its reads. No I/O, clock or process access; an ESLint block enforces it. The step
 * callbacks in `github-writes.ts` run the commands and call these functions.
 *
 * Response schemas list their enums and union branches in the order that makes a `--dry-run`
 * synthesis take the write path: an open issue, an unresolved thread, an unlinked sub-issue.
 */
import { z } from '../index.js';
import {
  apiArgv,
  connection,
  graphqlArgv,
  incomplete,
  INCOMPLETE_COLLECTION_PARAM,
  untriagedThreads,
  type GithubCodeScanning,
  type GithubCodeScanningAlert,
  type GithubPullRequestHead,
  type GithubRepo,
  type GithubReviewThread,
} from './github-model.js';

// ---------------------------------------------------------------------------------------------
// Options and results

/** Arguments of `comment`. */
export interface GithubCommentOptions {
  /** Issue or pull request number. */
  readonly number: number;
  /** Markdown body, nonempty and without NUL; the marker is appended after a blank line. */
  readonly body: string;
}

/** Arguments of `thread.reply`. */
export interface GithubThreadReplyOptions {
  /** The review thread's GraphQL node ID, such as `PRRT_...` from `pr.reviewThreads`. */
  readonly threadId: string;
  /** Markdown body, nonempty and without NUL; the marker is appended after a blank line. */
  readonly body: string;
  /**
   * Resolve the thread after replying. Defaults to whether the thread's first comment is by a bot:
   * bot threads are resolved, human threads stay open for their author. `false` never unresolves
   * a thread that is already resolved.
   */
  readonly resolve?: boolean;
}

/** Arguments of `issue.create`. */
export interface GithubIssueCreateOptions {
  /** Title, nonempty and without NUL. */
  readonly title: string;
  /** Markdown body, nonempty and without NUL; the marker is appended after a blank line. */
  readonly body: string;
  /** Label names to set on creation; each nonempty. */
  readonly labels?: readonly string[];
  /** An issue number in the same repository to make the new issue a sub-issue of. */
  readonly parent?: number;
  /** See {@link GithubKeyedIssueCreateOptions}, which gives `key`. */
  readonly key?: undefined;
}

/**
 * Arguments of `issue.create` with a `key`: a name for the issue that stays the same across runs,
 * so a run started again under a new run ID finds the open issue an earlier run filed.
 */
export interface GithubKeyedIssueCreateOptions extends Omit<GithubIssueCreateOptions, 'key'> {
  /**
   * What the issue is, chosen by the caller and unique in the repository, such as
   * `release-notes/1.4`: 1 to 200 letters, digits, `.`, `_`, `:`, `/` and `-`, starting with a
   * letter or digit. It enters the body in a second hidden comment.
   */
  readonly key: string;
}

/** How `issue.close` closes an issue. */
export type GithubIssueCloseReason = 'completed' | 'not_planned';

/** Arguments of `issue.close`. */
export interface GithubIssueCloseOptions {
  /** Issue number. */
  readonly number: number;
  /** A comment posted, reconciled by its marker, just before the issue is closed. */
  readonly comment?: string;
  /** State reason, default `completed`. */
  readonly reason?: GithubIssueCloseReason;
  /** The precondition: act only when the issue is open. The only allowed value, and the default. */
  readonly ifState?: 'open';
}

/** Arguments of `issue.reopen`. */
export interface GithubIssueReopenOptions {
  /** Issue number. */
  readonly number: number;
  /** A comment posted, reconciled by its marker, just before the issue is reopened. */
  readonly comment?: string;
  /** The precondition: act only when the issue is closed. The only allowed value, and the default. */
  readonly ifState?: 'closed';
}

/** Arguments of `issue.edit`; at least one of `title` and `body` is required. */
export interface GithubIssueEditOptions {
  /** Issue number. */
  readonly number: number;
  /** New title, nonempty and without NUL. */
  readonly title?: string;
  /** New body, nonempty and without NUL; sent as given, without a marker. Needs `expectBody`. */
  readonly body?: string;
  /**
   * The body `body` was made from, as `issue.view` returned it (it may be empty): when the issue's
   * body is neither this nor `body`, nothing changes. Required with `body`, refused without it.
   */
  readonly expectBody?: string;
}

/** A field `issue.edit` changes. */
export type GithubIssueEditField = 'title' | 'body';

/** Arguments of `issue.addLabels` and `issue.removeLabels`. */
export interface GithubIssueLabelsOptions {
  /** Issue number. */
  readonly number: number;
  /** Label names, at least one, each nonempty; compared without case, as GitHub does. */
  readonly labels: readonly string[];
}

/** Result of `issue.addLabels` and `issue.removeLabels`. */
export interface GithubIssueLabelsResult {
  /** Issue number. */
  readonly number: number;
  /** The labels this attempt added or removed, a subset of the given ones. */
  readonly labels: readonly string[];
  /**
   * Whether this attempt changed the issue. After a crash it can be false although an earlier
   * attempt of the same step changed it.
   */
  readonly acted: boolean;
}

/** Arguments of `label.ensure`. */
export interface GithubLabelEnsureOptions {
  /** Label name, nonempty. */
  readonly name: string;
  /** Colour of a new label: six hexadecimal digits without `#`. GitHub picks one by default. */
  readonly color?: string;
  /** Description of a new label, nonempty, at most 100 characters. */
  readonly description?: string;
}

/** Result of `label.ensure`. */
export interface GithubLabelEnsureResult {
  /** The label's name as GitHub spells it. */
  readonly name: string;
  /** Whether this attempt created it; false when the repository already had it. */
  readonly created: boolean;
}

/** A code-scanning dismissal reason, as GitHub spells it. */
export type GithubAlertDismissReason = 'false positive' | 'used in tests' | "won't fix";

/** Arguments of `alert.dismiss`. */
export interface GithubAlertDismissOptions {
  /** Code-scanning alert number. */
  readonly number: number;
  /** Dismissal comment, nonempty; truncated to GitHub's 280 characters. */
  readonly comment: string;
  /**
   * Explicit reason. Without one the reason is `used in tests` for an alert whose most recent
   * instance is in a test-only path (see {@link alertDismissReason}) and `false positive` otherwise.
   */
  readonly reason?: GithubAlertDismissReason;
}

/** Result of `comment`, and the comment of `issue.close` and `issue.reopen`. */
export interface GithubCommentResult {
  /** REST comment ID. */
  readonly id: number;
  /** Web URL. */
  readonly url: string;
  /** Whether this attempt posted it; false when an earlier attempt's marked comment was found. */
  readonly created: boolean;
}

/** Result of `thread.reply`. */
export interface GithubThreadReplyResult {
  /** The reply. */
  readonly comment: {
    /** GraphQL node ID of the reply. */
    readonly id: string;
    /** Web URL. */
    readonly url: string;
  };
  /** Whether this attempt posted the reply; false when the marked reply was found. */
  readonly created: boolean;
  /** Whether the thread is resolved now. */
  readonly resolved: boolean;
}

/** Result of `issue.create`. */
export interface GithubIssueCreateResult {
  /** Issue number. */
  readonly number: number;
  /** Web URL. */
  readonly url: string;
  /** GraphQL node ID. */
  readonly nodeId: string;
  /** Whether this attempt created it; false when an earlier attempt's marked issue was found. */
  readonly created: boolean;
  /**
   * The requested parent, now linked; null when none was requested, or when the parent already has
   * the 100 sub-issues GitHub allows, so the issue is filed without the link.
   */
  readonly parent: number | null;
}

/** Result of `issue.create` with a `key`. */
export interface GithubKeyedIssueCreateResult extends Omit<GithubIssueCreateResult, 'parent'> {
  /**
   * The requested parent, now linked; null when none was requested, when `parentConflict` is set, or
   * when the parent already has the 100 sub-issues GitHub allows.
   */
  readonly parent: number | null;
  /**
   * The other parent of an issue that was found and is already a sub-issue elsewhere, which is
   * never moved; otherwise null.
   */
  readonly parentConflict: {
    /** The other parent's issue number. */
    readonly number: number;
    /** Its `OWNER/REPO`. */
    readonly repository: string;
  } | null;
}

/** Result of `issue.close` and `issue.reopen`. */
export interface GithubIssueStateResult {
  /** Issue number. */
  readonly number: number;
  /** The issue's state after the op. */
  readonly state: 'OPEN' | 'CLOSED';
  /** GitHub's state reason, such as `COMPLETED`, `NOT_PLANNED` or `REOPENED`, or null. */
  readonly stateReason: string | null;
  /**
   * Whether this attempt changed the state. After a crash it can be false although an earlier
   * attempt of the same step changed it: the retry finds the state no longer matching `ifState`.
   */
  readonly acted: boolean;
  /** The comment, when one was requested and the op acted; otherwise null. */
  readonly comment: GithubCommentResult | null;
}

/** Result of `issue.edit`. */
export interface GithubIssueEditResult {
  /** Issue number. */
  readonly number: number;
  /** Whether this attempt sent the edit. */
  readonly edited: boolean;
  /**
   * Why nothing was sent: `body-changed` (someone else edited the body, so it is neither
   * `expectBody` nor `body`: read it and make the edit again); null when the edit was sent or
   * nothing differed.
   */
  readonly reason: 'body-changed' | null;
  /** The fields this attempt changed, in `title`, `body` order. */
  readonly changed: readonly GithubIssueEditField[];
}

/** Result of `alert.dismiss`. */
export interface GithubAlertDismissResult {
  /** Alert number. */
  readonly number: number;
  /** The alert's state after the op, such as `dismissed` or `fixed`. */
  readonly state: string;
  /** The dismissal reason, or null when the alert is not dismissed. */
  readonly reason: string | null;
  /** Whether this attempt dismissed it; false for an alert already dismissed or fixed. */
  readonly dismissed: boolean;
}

const commentResult = z.object({
  id: z.int().nonnegative(),
  url: z.string(),
  created: z.boolean(),
});

/** Step schema of `comment`. @internal */
export const commentResultSchema: z.ZodType<GithubCommentResult> = commentResult;

/** Step schema of `thread.reply`. @internal */
export const threadReplyResultSchema: z.ZodType<GithubThreadReplyResult> = z.object({
  comment: z.object({ id: z.string(), url: z.string() }),
  created: z.boolean(),
  resolved: z.boolean(),
});

const issueCreateResult = z.object({
  number: z.int().positive(),
  url: z.string(),
  nodeId: z.string(),
  created: z.boolean(),
  parent: z.int().positive().nullable(),
});

/** Step schema of `issue.create`. @internal */
export const issueCreateResultSchema: z.ZodType<GithubIssueCreateResult> = issueCreateResult;

/** Step schema of `issue.create` with a `key`. @internal */
export const keyedIssueCreateResultSchema: z.ZodType<GithubKeyedIssueCreateResult> =
  issueCreateResult.extend({
    parentConflict: z.object({ number: z.int().positive(), repository: z.string() }).nullable(),
  });

/** Step schema of `issue.close` and `issue.reopen`. @internal */
export const issueStateResultSchema: z.ZodType<GithubIssueStateResult> = z.object({
  number: z.int().positive(),
  state: z.enum(['OPEN', 'CLOSED']),
  stateReason: z.string().nullable(),
  acted: z.boolean(),
  comment: commentResult.nullable(),
});

/** Step schema of `issue.edit`. @internal */
export const issueEditResultSchema: z.ZodType<GithubIssueEditResult> = z.object({
  number: z.int().positive(),
  edited: z.boolean(),
  reason: z.enum(['body-changed']).nullable(),
  changed: z.array(z.enum(['title', 'body'])),
});

/** Step schema of `issue.addLabels` and `issue.removeLabels`. @internal */
export const issueLabelsResultSchema: z.ZodType<GithubIssueLabelsResult> = z.object({
  number: z.int().positive(),
  labels: z.array(z.string()),
  acted: z.boolean(),
});

/** Step schema of `label.ensure`. @internal */
export const labelEnsureResultSchema: z.ZodType<GithubLabelEnsureResult> = z.object({
  name: z.string(),
  created: z.boolean(),
});

/** Step schema of `alert.dismiss`. @internal */
export const alertDismissResultSchema: z.ZodType<GithubAlertDismissResult> = z.object({
  number: z.int().positive(),
  state: z.string(),
  reason: z.string().nullable(),
  dismissed: z.boolean(),
});

// ---------------------------------------------------------------------------------------------
// Marker

/** GitHub's limit on an issue, comment or reply body, in characters. @internal */
export const GITHUB_BODY_LIMIT = 65_536;

/** A step's idempotency key: a run ID and a scoped step ID, which cannot contain `>`. */
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;

/**
 * The marker of a write: `<!-- quiet-choir:RUN/STEP -->`, an HTML comment that GitHub does not
 * render. The key is the step's idempotency key; its characters cannot end the comment early.
 * @internal
 */
export function githubMarker(idempotencyKey: string): string {
  if (!keyPattern.test(idempotencyKey))
    throw new Error(`Invalid idempotency key ${JSON.stringify(idempotencyKey)} for a marker.`);
  return `<!-- quiet-choir:${idempotencyKey} -->`;
}

/**
 * The hidden comment that carries an `issue.create` `key`: `<!-- quiet-choir-key:KEY -->`. Its
 * prefix is not the step marker's, so neither can be read as the other. @internal
 */
export function githubKeyMarker(key: string): string {
  if (!keyPattern.test(key) || key.length > 200)
    throw new Error(
      `github issue.create key ${JSON.stringify(key)} must be 1 to 200 letters, digits, ".", "_", ":", "/" and "-", starting with a letter or digit.`,
    );
  return `<!-- quiet-choir-key:${key} -->`;
}

/** Whether `body` carries the exact, full marker of `idempotencyKey`. @internal */
export function hasMarker(body: string | null | undefined, idempotencyKey: string): boolean {
  return typeof body === 'string' && body.includes(githubMarker(idempotencyKey));
}

/** The first item whose body carries the marker. @internal */
export function findMarked<T extends { readonly body?: string | null | undefined }>(
  items: readonly T[],
  idempotencyKey: string,
): T | undefined {
  return items.find((item) => hasMarker(item.body, idempotencyKey));
}

const characters = (value: string): number => Array.from(value).length;

/**
 * Throw unless `body` alone fits GitHub's 65536-character limit; checked before the step opens.
 * The step checks again with its marker, before any write. @internal
 */
export function checkBodyLength(body: string, label: string): void {
  if (characters(body) > GITHUB_BODY_LIMIT)
    throw new Error(`${label} exceeds GitHub's ${String(GITHUB_BODY_LIMIT)}-character limit.`);
}

/**
 * `body`, a blank line, the marker of `key` when given, and the step's marker. Throws a plain Error,
 * before any write, when the result exceeds GitHub's 65536-character limit. @internal
 */
export function withMarker(body: string, idempotencyKey: string, key?: string | null): string {
  const keyed = key == null ? '' : `${githubKeyMarker(key)}\n`;
  const marked = `${body}\n\n${keyed}${githubMarker(idempotencyKey)}`;
  const length = characters(marked);
  if (length > GITHUB_BODY_LIMIT)
    throw new Error(
      `GitHub body with its marker is ${String(length)} characters; GitHub accepts at most ${String(GITHUB_BODY_LIMIT)}.`,
    );
  return marked;
}

// ---------------------------------------------------------------------------------------------
// Decisions

/**
 * Whether `thread.reply` resolves the thread: `resolve` when given, otherwise whether the first
 * comment's author is a bot (merge-down's rule). @internal
 */
export function shouldResolve(
  firstAuthor: { readonly __typename: string } | null | undefined,
  resolve: boolean | undefined,
): boolean {
  return resolve ?? firstAuthor?.__typename === 'Bot';
}

/**
 * The issue `issue.create` returns instead of filing one, from one page of the viewer's issues: one
 * this step filed, in any state; else, with a `key`, an open one that carries the key. A closed
 * issue with the key is passed over, so finished work can be filed again. Pull requests, which the
 * REST list includes, never match. @internal
 */
export function findFiled<
  T extends {
    readonly body?: string | null | undefined;
    readonly state?: string | undefined;
    readonly pull_request?: unknown;
  },
>(rows: readonly T[], idempotencyKey: string, key: string | null): T | undefined {
  const issues = rows.filter((row) => row.pull_request === undefined || row.pull_request === null);
  const own = findMarked(issues, idempotencyKey);
  if (own !== undefined || key === null) return own;
  const marker = githubKeyMarker(key);
  return issues.find((row) => row.state === 'open' && row.body?.includes(marker) === true);
}

/**
 * Sub-issues GitHub allows under one parent, as it documents:
 * https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues
 */
const SUB_ISSUE_LIMIT = 100;

/** What `issue.create` does about `parent`. @internal */
export type ParentDecision = 'same' | 'link' | 'full' | 'different';

/**
 * Compare the issue's current parent with the wanted one by node ID: already linked, unlinked (link
 * it, or leave it when the wanted parent is full), or linked elsewhere (never moved). A wanted parent
 * without a count is taken to have room; GitHub always sends one, a fixture may not. @internal
 */
export function parentDecision(
  current: { readonly id: string } | null,
  wanted: {
    readonly id: string;
    readonly subIssuesSummary?: { readonly total: number } | undefined;
  },
): ParentDecision {
  if (current === null)
    return (wanted.subIssuesSummary?.total ?? 0) >= SUB_ISSUE_LIMIT ? 'full' : 'link';
  return current.id === wanted.id ? 'same' : 'different';
}

/** Whether a GraphQL issue state matches the precondition. @internal */
export function stateMatches(state: string, ifState: 'open' | 'closed'): boolean {
  return state === ifState.toUpperCase();
}

/**
 * What `issue.edit` sends: the fields that differ, as the PATCH body and the changed names, or null
 * when the body is to change but is no longer `expectBody` (someone else edited it). A body that
 * already is the wanted one does not differ, which is what a retry after a committed PATCH reads.
 * @internal
 */
export function issueEdit(
  issue: { readonly title: string; readonly body: string },
  wanted: { readonly title: string | null; readonly body: string | null },
  expectBody: string | null,
): { readonly changed: GithubIssueEditField[]; readonly patch: Record<string, string> } | null {
  const { changed, patch } = differing(['title', 'body'], issue, wanted);
  return changed.includes('body') && issue.body !== expectBody ? null : { changed, patch };
}

/** The `fields` whose wanted value is given and differs from the current one, in order. */
function differing<F extends string>(
  fields: readonly F[],
  current: Readonly<Record<F, string>>,
  wanted: Readonly<Record<F, string | null>>,
): { readonly changed: F[]; readonly patch: Record<string, string> } {
  const changed: F[] = [];
  const patch: Record<string, string> = {};
  for (const field of fields) {
    const value = wanted[field];
    if (value === null || value === current[field]) continue;
    changed.push(field);
    patch[field] = value;
  }
  return { changed, patch };
}

/** `labels` without repeats, comparing without case as GitHub does; the first spelling wins. @internal */
export function uniqueLabels(labels: readonly string[]): string[] {
  const byKey = new Map<string, string>();
  for (const label of labels)
    if (!byKey.has(label.toLowerCase())) byKey.set(label.toLowerCase(), label);
  return [...byKey.values()];
}

/** The `labels` that the issue has (`present`), or that it lacks. @internal */
export function labelsWhere(
  labels: readonly string[],
  current: readonly string[],
  present: boolean,
): string[] {
  const has = new Set(current.map((label) => label.toLowerCase()));
  return labels.filter((label) => has.has(label.toLowerCase()) === present);
}

/** Whether GitHub answered 404; a GitHub Enterprise Server body may carry no status. @internal */
export function isMissing(error: GithubErrorBody): boolean {
  return error.status === undefined
    ? /not found|does not exist/iu.test(error.message)
    : String(error.status) === '404';
}

/** Whether an alert needs no dismissal: it is already dismissed or fixed. @internal */
export function alertSettled(state: string): boolean {
  return state === 'dismissed' || state === 'fixed';
}

/**
 * Whether a path is test-only: a directory segment is `test`, `tests` or `__tests__`, or the file
 * name ends in `.test` or `.spec` plus `.js`, `.ts`, `.cjs`, `.mjs`, `.cts` or `.mts`. @internal
 */
export function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]s$/u.test(path);
}

/**
 * The reason `alert.dismiss` sends: an explicit `reason` wins; otherwise `used in tests` when the
 * alert's path is test-only (a `test`, `tests` or `__tests__` directory segment, or a
 * `.test`/`.spec` JavaScript or TypeScript file), and `false positive` otherwise, including for an
 * alert without a path.
 */
export function alertDismissReason(
  path: string | null,
  reason?: GithubAlertDismissReason,
): GithubAlertDismissReason {
  if (reason !== undefined) return reason;
  return path !== null && isTestPath(path) ? 'used in tests' : 'false positive';
}

/** GitHub's limit on a code-scanning dismissal comment, in characters. @internal */
export const DISMISS_COMMENT_LIMIT = 280;

/** Truncate a dismissal comment to 280 code points, never splitting a surrogate pair. @internal */
export function truncateDismissComment(comment: string): string {
  const points = Array.from(comment);
  return points.length <= DISMISS_COMMENT_LIMIT
    ? comment
    : points.slice(0, DISMISS_COMMENT_LIMIT).join('');
}

// ---------------------------------------------------------------------------------------------
// Requests

/** One gh command a write runs: argv, and its request body for stdin. @internal */
export interface GithubWriteRequest {
  /** Pure `gh api` argv; never holds the body. */
  readonly argv: [string, ...string[]];
  /** JSON request body, delivered on stdin through `--input -`. */
  readonly input: string;
}

/** A REST write: `gh api [--hostname H] -X METHOD PATH --input -` with a JSON body. @internal */
export function restWrite(
  repo: GithubRepo,
  method: 'POST' | 'PATCH',
  path: string,
  body: Readonly<Record<string, unknown>>,
): GithubWriteRequest {
  return {
    argv: apiArgv(repo, '-X', method, `repos/${repo.owner}/${repo.name}/${path}`, '--input', '-'),
    input: JSON.stringify(body),
  };
}

/** A GraphQL mutation: `gh api [--hostname H] graphql --input -` with `{ query, variables }`. @internal */
export function graphqlWrite(
  repo: GithubRepo,
  query: string,
  variables: Readonly<Record<string, unknown>>,
): GithubWriteRequest {
  return {
    argv: apiArgv(repo, 'graphql', '--input', '-'),
    input: JSON.stringify({ query, variables }),
  };
}

const compact = (query: string): string => query.replace(/\s+/gu, ' ').trim();

/**
 * A review thread with every comment, paginated over `comments` (the only connection, so gh's
 * `--paginate` follows it). @internal
 */
export const THREAD_QUERY: string = compact(`
query($threadId: ID!, $endCursor: String) {
  node(id: $threadId) {
    __typename
    ... on PullRequestReviewThread {
      isResolved
      comments(first: 100, after: $endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id url body author { login __typename } }
      }
    }
  }
}`);

/** Reply to a review thread. @internal */
export const REPLY_MUTATION: string = compact(`
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id url }
  }
}`);

/** Resolve a review thread. @internal */
export const RESOLVE_MUTATION: string = compact(`
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } }
}`);

/** The wanted parent's node ID and how many sub-issues it has, closed ones included. @internal */
export const PARENT_ID_QUERY: string = compact(`
query($owner: String!, $name: String!, $parent: Int!) {
  repository(owner: $owner, name: $name) {
    wanted: issue(number: $parent) { id number subIssuesSummary { total } }
  }
}`);

/** An issue's node ID and parent. @internal */
export const PARENT_QUERY: string = compact(`
query($owner: String!, $name: String!, $child: Int!) {
  repository(owner: $owner, name: $name) {
    child: issue(number: $child) {
      id number
      parent { id number repository { nameWithOwner } }
    }
  }
}`);

/** Link a sub-issue, without `replaceParent`. @internal */
export const ADD_SUB_ISSUE_MUTATION: string = compact(`
mutation($issueId: ID!, $subIssueId: ID!) {
  addSubIssue(input: { issueId: $issueId, subIssueId: $subIssueId }) {
    issue { number }
    subIssue { number }
  }
}`);

/** An issue's state and state reason. @internal */
export const ISSUE_STATE_QUERY: string = compact(`
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) { number state stateReason }
  }
}`);

/** An issue's title and body, from the source `issue.view` reads. @internal */
export const ISSUE_TEXT_QUERY: string = compact(`
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) { number title body }
  }
}`);

/** An issue's label names; GitHub allows an issue 100. @internal */
export const ISSUE_LABELS_QUERY: string = compact(`
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) { number labels(first: 100) { pageInfo { hasNextPage } nodes { name } } }
  }
}`);

/** The thread read argv; the thread ID goes in as a raw `-f` string. @internal */
export function threadReadArgv(repo: GithubRepo, threadId: string): [string, ...string[]] {
  return apiArgv(
    repo,
    'graphql',
    '--paginate',
    '--slurp',
    '-f',
    `query=${THREAD_QUERY}`,
    '-f',
    `threadId=${threadId}`,
  );
}

/** One page of the viewer's issues in the repository, newest first. @internal */
export function issueListArgv(
  repo: GithubRepo,
  login: string,
  page: number,
): [string, ...string[]] {
  return apiArgv(
    repo,
    `repos/${repo.owner}/${repo.name}/issues?creator=${encodeURIComponent(login)}&state=all&sort=created&direction=desc&per_page=${String(ISSUE_PAGE_SIZE)}&page=${String(page)}`,
  );
}

/** Rows per page of the issue list; a shorter page is the last. @internal */
export const ISSUE_PAGE_SIZE = 100;

/** The wanted parent's node ID read argv. @internal */
export function parentIdReadArgv(repo: GithubRepo, parent: number): [string, ...string[]] {
  return graphqlArgv(repo, PARENT_ID_QUERY, false, {}, { parent });
}

/** The parent read argv. @internal */
export function parentReadArgv(repo: GithubRepo, child: number): [string, ...string[]] {
  return graphqlArgv(repo, PARENT_QUERY, false, {}, { child });
}

/** The issue state read argv. @internal */
export function issueStateArgv(repo: GithubRepo, number: number): [string, ...string[]] {
  return graphqlArgv(repo, ISSUE_STATE_QUERY, false, {}, { number });
}

/** The issue title and body read argv. @internal */
export function issueTextArgv(repo: GithubRepo, number: number): [string, ...string[]] {
  return graphqlArgv(repo, ISSUE_TEXT_QUERY, false, {}, { number });
}

/** The issue labels read argv. @internal */
export function issueLabelsArgv(repo: GithubRepo, number: number): [string, ...string[]] {
  return graphqlArgv(repo, ISSUE_LABELS_QUERY, false, {}, { number });
}

/** `DELETE repos/O/R/issues/N/labels/NAME`. @internal */
export function labelRemoveArgv(
  repo: GithubRepo,
  number: number,
  label: string,
): [string, ...string[]] {
  return apiArgv(
    repo,
    '-X',
    'DELETE',
    `repos/${repo.owner}/${repo.name}/issues/${String(number)}/labels/${encodeURIComponent(label)}`,
  );
}

/** `GET repos/O/R/labels/NAME`. @internal */
export function labelReadArgv(repo: GithubRepo, name: string): [string, ...string[]] {
  return apiArgv(repo, `repos/${repo.owner}/${repo.name}/labels/${encodeURIComponent(name)}`);
}

/** The alert read argv. @internal */
export function alertReadArgv(repo: GithubRepo, number: number): [string, ...string[]] {
  return apiArgv(repo, `repos/${repo.owner}/${repo.name}/code-scanning/alerts/${String(number)}`);
}

// ---------------------------------------------------------------------------------------------
// Response schemas: only the fields used; unknown keys are stripped, so a real response with more
// fields never fails a write that GitHub already committed.

const id = z.int().nonnegative();
const issueNumber = z.int().positive();

/** `POST repos/O/R/issues/N/comments` response. @internal */
export const commentPostResponseSchema = z.object({ id, html_url: z.string() });

/** `thread.reply`'s thread read: every page, the last reporting no next page. @internal */
export const threadReadResponseSchema = z
  .array(
    z.object({
      data: z.object({
        node: z
          .object({
            __typename: z.literal('PullRequestReviewThread'),
            isResolved: z.boolean(),
            comments: z.object({
              pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
              nodes: z.array(
                z.object({
                  id: z.string(),
                  url: z.string(),
                  body: z.string(),
                  author: z.object({ login: z.string(), __typename: z.string() }).nullable(),
                }),
              ),
            }),
          })
          .nullable(),
      }),
    }),
  )
  .min(1)
  .superRefine((pages, ctx) => {
    // gh stopped before the end, for example on a page limit: fail instead of a partial list.
    const last = pages.length - 1;
    if (pages[last]?.data.node?.comments.pageInfo.hasNextPage === true)
      ctx.addIssue({
        code: 'custom',
        message:
          'reviewThread.comments has more items than one read returned (pageInfo.hasNextPage is true).',
        path: [last, 'data', 'node', 'comments', 'pageInfo', 'hasNextPage'],
        params: { [INCOMPLETE_COLLECTION_PARAM]: 'reviewThread.comments' },
      });
  });

/** A validated thread read. @internal */
export type ThreadReadResponse = z.infer<typeof threadReadResponseSchema>;

/** `addPullRequestReviewThreadReply` response. @internal */
export const replyResponseSchema = z.object({
  data: z.object({
    addPullRequestReviewThreadReply: z.object({
      comment: z.object({ id: z.string(), url: z.string() }),
    }),
  }),
});

/** `resolveReviewThread` response. @internal */
export const resolveResponseSchema = z.object({
  data: z.object({
    resolveReviewThread: z.object({ thread: z.object({ isResolved: z.boolean() }) }),
  }),
});

/** One page of the REST issue list; pull requests carry `pull_request`. @internal */
export const issueListPageSchema = z.array(
  z.object({
    number: issueNumber,
    html_url: z.string(),
    node_id: z.string(),
    state: z.string().optional(),
    body: z.string().nullish(),
    pull_request: z.unknown().optional(),
  }),
);

/** `POST repos/O/R/issues` response. @internal */
export const issuePostResponseSchema = z.object({
  number: issueNumber,
  html_url: z.string(),
  node_id: z.string(),
});

const childFields = { id: z.string(), number: issueNumber };

/** The parent read; the unlinked branch comes first, so synthesis takes the link path. @internal */
export const parentReadResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      child: z.union([
        z.object({ ...childFields, parent: z.null() }),
        z.object({
          ...childFields,
          parent: z.object({
            id: z.string(),
            number: issueNumber,
            repository: z.object({ nameWithOwner: z.string() }),
          }),
        }),
      ]),
    }),
  }),
});

/** The wanted parent's node ID and sub-issue count read. @internal */
export const parentIdResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      wanted: z.object({
        id: z.string(),
        number: issueNumber,
        // Optional for fixtures recorded before the read asked for it; see parentDecision.
        subIssuesSummary: z.object({ total: z.int().nonnegative() }).optional(),
      }),
    }),
  }),
});

/** `addSubIssue` response. @internal */
export const addSubIssueResponseSchema = z.object({
  data: z.object({
    addSubIssue: z.object({
      issue: z.object({ number: issueNumber }),
      subIssue: z.object({ number: issueNumber }),
    }),
  }),
});

/** The issue state read; `OPEN` comes first, so synthesis takes `close`'s write path. @internal */
export const issueStateResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      issue: z.object({
        number: issueNumber,
        state: z.enum(['OPEN', 'CLOSED']),
        stateReason: z.string().nullable(),
      }),
    }),
  }),
});

/** The issue title and body read. @internal */
export const issueTextResponseSchema = z.object({
  data: z.object({
    repository: z.object({
      issue: z.object({ number: issueNumber, title: z.string(), body: z.string() }),
    }),
  }),
});

/** The issue labels read. @internal */
export const issueLabelsResponseSchema = z
  .object({
    data: z.object({
      repository: z.object({
        issue: z.object({
          number: issueNumber,
          labels: connection(z.object({ name: z.string() })),
        }),
      }),
    }),
  })
  .superRefine((response, ctx) => {
    if (response.data.repository.issue.labels.pageInfo.hasNextPage)
      incomplete(ctx, 'issue.labels', ['data', 'repository', 'issue', 'labels']);
  });

/** GitHub's error body, printed on stdout when gh exits 1. */
const errorBody = z.object({
  message: z.string(),
  status: z.union([z.string(), z.int()]).optional(),
});

/** GitHub's error body. @internal */
export type GithubErrorBody = z.infer<typeof errorBody>;

/** The labels of the issue after a label is added or removed. */
const labelNames = z.array(z.object({ name: z.string() }));

/** `POST repos/O/R/issues/N/labels` response. @internal */
export const labelsPostResponseSchema = labelNames;

/** `DELETE repos/O/R/issues/N/labels/NAME` under `okExitCodes: [0, 1]`. @internal */
export const labelRemoveResponseSchema = z.union([labelNames, errorBody]);

/**
 * `GET repos/O/R/labels/NAME` under `okExitCodes: [0, 1]`. The 404 comes first, so a rehearsed
 * `label.ensure` takes the write path. @internal
 */
export const labelReadResponseSchema = z.union([
  z.object({ message: z.string(), status: z.literal('404') }),
  z.object({ name: z.string() }),
  errorBody,
]);

/** `POST repos/O/R/labels` response. @internal */
export const labelPostResponseSchema = z.object({ name: z.string() });

/** `PATCH repos/O/R/issues/N` response. @internal */
export const issuePatchResponseSchema = z.object({ number: issueNumber });

/** `GET repos/O/R/code-scanning/alerts/N` response. @internal */
export const alertResponseSchema = z.object({
  number: issueNumber,
  state: z.string(),
  dismissed_reason: z.string().nullish(),
  most_recent_instance: z
    .object({ location: z.object({ path: z.string().optional() }).optional() })
    .optional(),
});

/** `PATCH repos/O/R/code-scanning/alerts/N` response. @internal */
export const alertPatchResponseSchema = z.object({
  number: issueNumber,
  state: z.string(),
  dismissed_reason: z.string().nullish(),
});

// ---------------------------------------------------------------------------------------------
// Pull request and check writes (ADR 0047)

/** Arguments of `pr.create`. */
export interface GithubPrCreateOptions {
  /** Head branch in the same repository, without an `OWNER:` prefix; cross-fork heads throw. */
  readonly head: string;
  /** Base branch. */
  readonly base: string;
  /** Title, nonempty and without NUL. */
  readonly title: string;
  /** Markdown body, nonempty and without NUL; the marker is appended after a blank line. */
  readonly body: string;
  /** Open the pull request as a draft; default false. */
  readonly draft?: boolean;
}

/** A pull request's state as the PR writes report it. */
export type GithubPrState = 'open' | 'closed' | 'merged';

/** Result of `pr.create`. */
export interface GithubPrCreateResult {
  /** Pull request number. */
  readonly number: number;
  /** Web URL. */
  readonly url: string;
  /** GraphQL node ID. */
  readonly nodeId: string;
  /** Its state when the step found or created it. */
  readonly state: GithubPrState;
  /**
   * Whether this attempt created it; false when a pull request carrying the step's marker, or an
   * unmarked open one for the same head and base, already existed.
   */
  readonly created: boolean;
}

/** Arguments of `pr.edit`; at least one of `title`, `body` and `base` is required. */
export interface GithubPrEditOptions {
  /** Pull request number. */
  readonly number: number;
  /** The full 40-character head SHA the pull request must still have; otherwise nothing changes. */
  readonly expectHead: string;
  /** New title, nonempty and without NUL. */
  readonly title?: string;
  /** New body, nonempty and without NUL; sent as given, without a marker. */
  readonly body?: string;
  /** New base branch. */
  readonly base?: string;
}

/** A field `pr.edit` changes. */
export type GithubPrEditField = 'title' | 'body' | 'base';

/** Result of `pr.edit`. */
export interface GithubPrEditResult {
  /** Pull request number. */
  readonly number: number;
  /** Whether this attempt sent the edit. */
  readonly edited: boolean;
  /**
   * Why nothing was sent: `closed` (closed or merged) or `head-moved` (the head is not
   * `expectHead`); null when the edit was sent or nothing differed.
   */
  readonly reason: 'closed' | 'head-moved' | null;
  /** The head SHA the read observed. */
  readonly head: string;
  /** The fields this attempt changed, in `title`, `body`, `base` order. */
  readonly changed: readonly GithubPrEditField[];
}

/** Arguments of `pr.close`. */
export interface GithubPrCloseOptions {
  /** Pull request number. */
  readonly number: number;
  /** A comment posted, reconciled by its marker, just before the pull request is closed. */
  readonly comment?: string;
}

/** Result of `pr.close`. */
export interface GithubPrCloseResult {
  /** Pull request number. */
  readonly number: number;
  /** Its state after the op: `merged` when it was merged instead, before or meanwhile. */
  readonly state: 'closed' | 'merged';
  /**
   * Whether this attempt closed it. After a crash it can be false although an earlier attempt of
   * the same step closed it: the retry finds it no longer open.
   */
  readonly acted: boolean;
  /** The comment, when one was requested and the op found the pull request open; otherwise null. */
  readonly comment: GithubCommentResult | null;
}

/** How `pr.merge` merges. */
export type GithubPrMergeMethod = 'squash' | 'merge' | 'rebase';

/** Arguments of `pr.merge`. */
export interface GithubPrMergeOptions {
  /** Pull request number. */
  readonly number: number;
  /** The full 40-character head SHA to merge; GitHub refuses the merge when the head differs. */
  readonly sha: string;
  /** Merge method, default `squash`. */
  readonly method?: GithubPrMergeMethod;
  /**
   * The base branch name the merge expects; when given, every attempt refuses with
   * `base-changed`, before the `PUT`, a pull request that now targets another base.
   */
  readonly base?: string;
  /** See {@link GithubGuardedPrMergeOptions}, which gives `guards`. */
  readonly guards?: undefined;
}

/**
 * What must hold for `pr.merge` to merge, read again in every attempt right before the merge; at
 * least one. They are checked in this order, and the first that does not hold refuses the merge.
 */
export interface GithubPrMergeGuards {
  /**
   * No check of `sha` failed or is pending, by the rules of {@link summarizeChecks}, and every name
   * in `required` is among them. With `true`, or with nothing required, a commit without checks
   * passes.
   */
  readonly checks?:
    | boolean
    | {
        /** Names of the checks that must be on `sha`; may be empty. */
        readonly required: readonly string[];
      };
  /** Every unresolved review thread has its last comment from the authenticated viewer. */
  readonly threads?: boolean;
  /**
   * No code-scanning alert is open on `refs/pull/N/merge`. A repository without code scanning, or
   * without an analysis yet, passes.
   */
  readonly alerts?: boolean;
}

/** Arguments of `pr.merge` with `guards`. */
export interface GithubGuardedPrMergeOptions extends Omit<GithubPrMergeOptions, 'guards'> {
  /** What must hold right before the merge; at least one. */
  readonly guards: GithubPrMergeGuards;
}

/** Why `pr.merge` did not merge. */
export type GithubPrMergeRefusal = 'head-moved' | 'not-mergeable' | 'closed' | 'base-changed';

/** Result of `pr.merge`: merged at `sha`, or a refusal as data. */
export type GithubPrMergeResult =
  | {
      /** Merged at `sha`. */
      readonly merged: true;
      /** Pull request number. */
      readonly number: number;
      /** The merge commit, or null when GitHub reports none. */
      readonly mergeCommit: string | null;
      /** The merged head, always `sha`. */
      readonly head: string;
      /**
       * Whether this attempt merged it; false when the pull request was already merged at `sha`,
       * for example by an earlier attempt that crashed before its checkpoint.
       */
      readonly acted: boolean;
    }
  | {
      /** Not merged. */
      readonly merged: false;
      /** Pull request number. */
      readonly number: number;
      /**
       * `head-moved`: the head is not `sha`. `not-mergeable`: GitHub refused (HTTP 405, or a
       * failed or queued asynchronous merge of a stacked pull request), for example for conflicts,
       * required checks or reviews, a draft or a merge queue; or the merge of a stacked pull
       * request would also merge open ones below it. `closed`: closed without merging.
       * `base-changed`: open at `sha` but into a base other than `base`.
       */
      readonly reason: GithubPrMergeRefusal;
      /** The head SHA the step observed. */
      readonly head: string;
      /** Why the merge was refused, in GitHub's words when it refused; null when a read did. */
      readonly message: string | null;
    };

/** A review thread that refused a merge. */
export type GithubUnansweredThread = Pick<
  GithubReviewThread,
  'id' | 'path' | 'line' | 'author' | 'title' | 'url'
>;

/** Why a guard of `pr.merge` did not let it merge; `reason` is the guard's name. */
export type GithubPrMergeGuardRefusal = {
  /**
   * Not merged, and this attempt requested no merge. An asynchronous merge that an earlier attempt
   * requested is not withdrawn, so GitHub may still merge.
   */
  readonly merged: false;
  /** Pull request number. */
  readonly number: number;
  /** The head SHA the step observed, always `sha`. */
  readonly head: string;
  /** What the guard found, in one line. */
  readonly message: string;
} & (
  | {
      /** The `checks` guard refused. */
      readonly reason: 'checks';
      /**
       * `failure` or `pending`: the named checks are. `missing`: the named required checks are
       * not on the commit. `stale`: GitHub still reported the checks of another commit.
       */
      readonly state: 'failure' | 'pending' | 'missing' | 'stale';
      /** The checks' names; empty for `stale`. */
      readonly checks: readonly string[];
    }
  | {
      /** The `threads` guard refused. */
      readonly reason: 'threads';
      /** The unresolved threads whose last comment is not the viewer's. */
      readonly threads: readonly GithubUnansweredThread[];
    }
  | {
      /** The `alerts` guard refused. */
      readonly reason: 'alerts';
      /** The open alerts. */
      readonly alerts: readonly GithubCodeScanningAlert[];
    }
);

/** Result of `pr.merge` with `guards`: also what a guard refused. */
export type GithubGuardedPrMergeResult = GithubPrMergeResult | GithubPrMergeGuardRefusal;

/** Arguments of `checks.rerunFailed`. */
export interface GithubRerunFailedOptions {
  /** The full 40-character commit SHA whose workflow runs to rerun. */
  readonly sha: string;
  /**
   * The baseline: the run attempt the caller observed failing, a positive integer, default 1.
   * Only failed runs at or below it are rerun; a run whose attempt is past it was rerun already.
   * Pass 2 for a second round after a first rerun. It applies to every run not listed in
   * {@link GithubRerunFailedOptions.attempts}.
   */
  readonly attempt?: number;
  /**
   * Per-run baselines: workflow run ID to the run attempt the caller saw that run fail, each a
   * positive integer. A run in the map is rerun only when it is a completed failure at exactly its
   * baseline, and is skipped (rerun already) once its attempt is past it; a run below its baseline
   * is left alone. A run not in the map follows `attempt`. A mapped ID that is not among the
   * commit's runs is ignored. Use it when runs failed at different attempts, so a crash between the
   * `POST` and the checkpoint can never rerun a run twice. For the next round, build the map from
   * the previous result, carrying over both lists, because a retried or resumed step reports its own
   * committed reruns as `skipped`: skipped runs at their reported attempt and rerun runs at
   * `attempt + 1`, that is
   * `Object.fromEntries([...previous.skipped.map((run) => [run.id, run.attempt]), ...previous.rerun.map((run) => [run.id, run.attempt + 1])])`.
   */
  readonly attempts?: Readonly<Record<number, number>>;
}

/** A workflow run `checks.rerunFailed` acted on or skipped. */
export interface GithubWorkflowRunRef {
  /** Actions run ID. */
  readonly id: number;
  /** Workflow name, or null. */
  readonly name: string | null;
  /** The run attempt the list reported. */
  readonly attempt: number;
}

/** Result of `checks.rerunFailed`. */
export interface GithubRerunFailedResult {
  /** The failed runs this attempt asked GitHub to rerun (their failed jobs). */
  readonly rerun: readonly GithubWorkflowRunRef[];
  /**
   * Runs past the baseline that failed again or are still running: rerun already, so never rerun
   * again.
   */
  readonly skipped: readonly GithubWorkflowRunRef[];
  /**
   * Whether a later list showed every rerun run queued, running or at a higher attempt; true when
   * nothing was rerun. False after the bounded confirmation found a run unchanged.
   */
  readonly confirmed: boolean;
}

const prState = z.enum(['open', 'closed', 'merged']);

/** Step schema of `pr.create`. @internal */
export const prCreateResultSchema: z.ZodType<GithubPrCreateResult> = z.object({
  number: issueNumber,
  url: z.string(),
  nodeId: z.string(),
  state: prState,
  created: z.boolean(),
});

/** Step schema of `pr.edit`. @internal */
export const prEditResultSchema: z.ZodType<GithubPrEditResult> = z.object({
  number: issueNumber,
  edited: z.boolean(),
  reason: z.enum(['closed', 'head-moved']).nullable(),
  head: z.string(),
  changed: z.array(z.enum(['title', 'body', 'base'])),
});

/** Step schema of `pr.close`. @internal */
export const prCloseResultSchema: z.ZodType<GithubPrCloseResult> = z.object({
  number: issueNumber,
  state: z.enum(['closed', 'merged']),
  acted: z.boolean(),
  comment: commentResult.nullable(),
});

/** Step schema of `pr.merge`. @internal */
export const prMergeResultSchema: z.ZodType<GithubPrMergeResult> = z.discriminatedUnion('merged', [
  z.object({
    merged: z.literal(true),
    number: issueNumber,
    mergeCommit: z.string().nullable(),
    head: z.string(),
    acted: z.boolean(),
  }),
  z.object({
    merged: z.literal(false),
    number: issueNumber,
    reason: z.enum(['head-moved', 'not-mergeable', 'closed', 'base-changed']),
    head: z.string(),
    message: z.string().nullable(),
  }),
]);

const guardRefusal = z.object({
  merged: z.literal(false),
  number: issueNumber,
  head: z.string(),
  message: z.string(),
});

/** Step schema of `pr.merge` with `guards`. @internal */
export const guardedPrMergeResultSchema: z.ZodType<GithubGuardedPrMergeResult> = z.union([
  prMergeResultSchema,
  guardRefusal.extend({
    reason: z.literal('checks'),
    state: z.enum(['failure', 'pending', 'missing', 'stale']),
    checks: z.array(z.string()),
  }),
  guardRefusal.extend({
    reason: z.literal('threads'),
    threads: z.array(
      z.object({
        id: z.string(),
        path: z.string(),
        line: z.int().nullable(),
        author: z.string(),
        title: z.string(),
        url: z.string().nullable(),
      }),
    ),
  }),
  guardRefusal.extend({
    reason: z.literal('alerts'),
    alerts: z.array(
      z.object({
        number: issueNumber,
        rule: z.string().nullable(),
        severity: z.string().nullable(),
        path: z.string().nullable(),
        line: z.int().nullable(),
        message: z.string(),
        state: z.string(),
        url: z.string(),
      }),
    ),
  }),
]);

const runRef = z.object({ id, name: z.string().nullable(), attempt: z.int().positive() });

/** Step schema of `checks.rerunFailed`. @internal */
export const rerunFailedResultSchema: z.ZodType<GithubRerunFailedResult> = z.object({
  rerun: z.array(runRef),
  skipped: z.array(runRef),
  confirmed: z.boolean(),
});

// Requests

/** `GET repos/O/R/pulls/N`. @internal */
export function pullReadArgv(repo: GithubRepo, number: number): [string, ...string[]] {
  return apiArgv(repo, `repos/${repo.owner}/${repo.name}/pulls/${String(number)}`);
}

/**
 * Every pull request, in any state and into any base, from the same-repository branch `head`.
 * There is no `base` filter: GitHub applies it to the current base and a pull request can be
 * retargeted, so a filtered list could hide the step's own marked pull request. The `head` filter
 * is owner-qualified, so a fork's branch of the same name never matches; the value is URL-encoded,
 * so a branch name cannot add query parameters. Plain `--paginate` without `--slurp`, as for
 * code-scanning alerts: a failed later page leaves the merged array unclosed, so the read rejects
 * instead of returning part of the list. @internal
 */
export function pullListArgv(repo: GithubRepo, head: string): [string, ...string[]] {
  return apiArgv(
    repo,
    '--paginate',
    `repos/${repo.owner}/${repo.name}/pulls?head=${encodeURIComponent(`${repo.owner}:${head}`)}&state=all&per_page=100`,
  );
}

/**
 * The head-pinned merge: `PUT repos/O/R/pulls/N/merge` with `merge_method` and `sha` as `-f`
 * fields. Both are validated tokens, never free text, and `sha` stays visible in argv. Never
 * `gh pr merge`, which can enable auto-merge or enqueue the pull request instead. @internal
 */
export function mergeArgv(
  repo: GithubRepo,
  number: number,
  method: GithubPrMergeMethod,
  sha: string,
): [string, ...string[]] {
  return apiArgv(
    repo,
    '-X',
    'PUT',
    `repos/${repo.owner}/${repo.name}/pulls/${String(number)}/merge`,
    '-f',
    `merge_method=${method}`,
    '-f',
    `sha=${sha}`,
  );
}

/**
 * GitHub's answer to the synchronous merge of a pull request in a native stack (#747): stacks merge
 * only through the asynchronous endpoint. @internal
 */
export const STACKED_MERGE_REFUSAL = /asynchronous merge endpoint/iu;

/** The REST API version that documents the asynchronous merge endpoint. @internal */
export const ASYNC_MERGE_API_VERSION = '2026-03-10';

/** Whether a refused synchronous merge must go through the asynchronous endpoint. @internal */
export function stackedRefusal(error: {
  readonly message: string;
  readonly status?: string | number | undefined;
}): boolean {
  return String(error.status ?? '') === '403' && STACKED_MERGE_REFUSAL.test(error.message);
}

/**
 * Request an asynchronous direct merge pinned to `sha` (`PUT pulls/N/merge-async`), the only merge
 * GitHub accepts for a pull request in a native stack. The request is GitHub's to run; its result
 * is polled with {@link mergeAsyncResultArgv}. @internal
 */
export function mergeAsyncArgv(
  repo: GithubRepo,
  number: number,
  method: GithubPrMergeMethod,
  sha: string,
): [string, ...string[]] {
  return apiArgv(
    repo,
    '-H',
    `X-GitHub-Api-Version: ${ASYNC_MERGE_API_VERSION}`,
    '-X',
    'PUT',
    `repos/${repo.owner}/${repo.name}/pulls/${String(number)}/merge-async`,
    '-f',
    `merge_method=${method}`,
    '-f',
    'merge_action=direct_merge',
    '-f',
    `sha=${sha}`,
  );
}

/**
 * `GET repos/O/R/pulls/N` at the API version that reports the pull request's native `stack`.
 * @internal
 */
export function stackedPullReadArgv(repo: GithubRepo, number: number): [string, ...string[]] {
  return apiArgv(
    repo,
    '-H',
    `X-GitHub-Api-Version: ${ASYNC_MERGE_API_VERSION}`,
    `repos/${repo.owner}/${repo.name}/pulls/${String(number)}`,
  );
}

/** The result of the asynchronous merge request `uuid`. @internal */
export function mergeAsyncResultArgv(
  repo: GithubRepo,
  number: number,
  uuid: string,
): [string, ...string[]] {
  return apiArgv(
    repo,
    '-H',
    `X-GitHub-Api-Version: ${ASYNC_MERGE_API_VERSION}`,
    `repos/${repo.owner}/${repo.name}/pulls/${String(number)}/merge-async/${encodeURIComponent(uuid)}`,
  );
}

/**
 * An asynchronous merge request or its result (`pending`, `merged`, `enqueued` or `failed`, with
 * the request's `uuid` while pending), or GitHub's error body when gh exits 1. @internal
 */
export const asyncMergeResponseSchema = z.looseObject({
  status: z.union([z.string(), z.int()]).optional(),
  message: z.string().optional(),
  details: z
    .looseObject({
      uuid: z.string().optional(),
      message: z.string().optional(),
      sha: z.string().optional(),
    })
    .nullable()
    .optional(),
});

/** A validated asynchronous merge response. @internal */
export type AsyncMergeResponse = z.infer<typeof asyncMergeResponseSchema>;

/** Every workflow run of a commit, one slurped array of pages. @internal */
export function runsListArgv(repo: GithubRepo, sha: string): [string, ...string[]] {
  return apiArgv(
    repo,
    '--paginate',
    '--slurp',
    `repos/${repo.owner}/${repo.name}/actions/runs?head_sha=${sha}&per_page=100`,
  );
}

/** `POST repos/O/R/actions/runs/ID/rerun-failed-jobs`; GitHub answers 201 with no body. @internal */
export function rerunArgv(repo: GithubRepo, runId: number): [string, ...string[]] {
  return apiArgv(
    repo,
    '-X',
    'POST',
    `repos/${repo.owner}/${repo.name}/actions/runs/${String(runId)}/rerun-failed-jobs`,
  );
}

// Response schemas. Head SHAs stay plain strings: a synthesized head is never a SHA, so a
// rehearsed edit or merge reports `head-moved` instead of failing synthesis.

const ref = z.object({ ref: z.string(), sha: z.string() });

/**
 * `GET repos/O/R/pulls/N`. `open` comes first, so a synthesized pull request is open, unmerged
 * and at a head that is not the pinned SHA. @internal
 */
export const pullResponseSchema = z.object({
  number: issueNumber,
  html_url: z.string(),
  node_id: z.string(),
  state: z.enum(['open', 'closed']),
  merged: z.boolean(),
  merge_commit_sha: z.string().nullable(),
  title: z.string(),
  body: z.string().nullable(),
  head: ref,
  base: z.object({ ref: z.string() }),
});

/** A validated pull request read. @internal */
export type PullResponse = z.infer<typeof pullResponseSchema>;

/** `GET repos/O/R/pulls/N` with the native stack it belongs to, null outside one (#747). @internal */
export const stackedPullResponseSchema = pullResponseSchema.extend({
  stack: z.object({ base: z.object({ ref: z.string() }) }).nullish(),
});

/**
 * The pull request list for a head, across bases. `closed` comes first, so the synthesized row is a
 * closed pull request without the marker and a rehearsed create takes the create path. @internal
 */
export const pullListResponseSchema = z.array(
  z.object({
    number: issueNumber,
    html_url: z.string(),
    node_id: z.string(),
    state: z.enum(['closed', 'open']),
    merged_at: z.string().nullable(),
    body: z.string().nullable(),
    base: z.object({ ref: z.string() }),
  }),
);

/** One row of the pull request list. @internal */
export type PullListRow = z.infer<typeof pullListResponseSchema>[number];

/** `POST repos/O/R/pulls` response. @internal */
export const pullPostResponseSchema = z.object({
  number: issueNumber,
  html_url: z.string(),
  node_id: z.string(),
});

/** `PATCH repos/O/R/pulls/N` response. @internal */
export const pullPatchResponseSchema = z.object({ number: issueNumber });

/**
 * `PATCH repos/O/R/pulls/N` response to a close. `closed` comes first, so a rehearsed close ends
 * closed. @internal
 */
export const pullCloseResponseSchema = z.object({
  number: issueNumber,
  state: z.enum(['closed', 'open']),
  merged: z.boolean(),
});

/**
 * The merge PUT's stdout under `okExitCodes: [0, 1]`: GitHub's success body first, then the error
 * body gh prints on an HTTP error. Newer bodies carry `status` (`"405"`, `"409"`); older ones may
 * not. @internal
 */
export const mergeResponseSchema = z.union([
  z.object({ merged: z.literal(true), sha: z.string(), message: z.string().optional() }),
  errorBody,
]);

/** A validated merge response. @internal */
export type MergeResponse = z.infer<typeof mergeResponseSchema>;

/**
 * Every page of a commit's workflow runs. Complete or throw: fewer distinct run IDs than a
 * page's `total_count` fails as an incomplete collection. Rows are counted by ID, because a run
 * created between pages repeats a row and the repeat could otherwise hide an omitted run. More is
 * tolerated, and a synthesized list is one row with a count of 0. @internal
 */
export const runsListResponseSchema = z
  .array(
    z.object({
      total_count: z.int().nonnegative(),
      workflow_runs: z.array(
        z.object({
          id,
          name: z.string().nullish(),
          status: z.string().nullish(),
          conclusion: z.string().nullish(),
          run_attempt: z.int().positive(),
        }),
      ),
    }),
  )
  .min(1)
  .superRefine((pages, ctx) => {
    const total = Math.max(...pages.map((page) => page.total_count));
    const listed = new Set(pages.flatMap((page) => page.workflow_runs.map((run) => run.id))).size;
    if (listed < total)
      ctx.addIssue({
        code: 'custom',
        message: `actions.workflowRuns lists ${String(listed)} distinct of ${String(total)} runs.`,
        path: [pages.length - 1, 'workflow_runs'],
        params: { [INCOMPLETE_COLLECTION_PARAM]: 'actions.workflowRuns' },
      });
  });

/** One workflow run of the list. @internal */
export type WorkflowRunRow = z.infer<
  typeof runsListResponseSchema
>[number]['workflow_runs'][number];

// Decisions

/** A list row's state, `merged` when it has a merge time. @internal */
export function pullListState(row: Pick<PullListRow, 'state' | 'merged_at'>): GithubPrState {
  return row.merged_at === null ? row.state : 'merged';
}

/** A pull request read's state. @internal */
export function pullState(pull: Pick<PullResponse, 'state' | 'merged'>): GithubPrState {
  return pull.merged ? 'merged' : pull.state;
}

/** What `pr.create` does with the pull requests listed for its head. @internal */
export type CreateDecision<T> =
  | { readonly kind: 'found-marked'; readonly row: T }
  | { readonly kind: 'found-open'; readonly row: T }
  | { readonly kind: 'create' };

/**
 * `pr.create`'s order: a pull request in any state and into any base carrying the step's marker
 * (so a step never opens a second one, even after its first was closed or retargeted), then any
 * unmarked open one into the requested `base`, whoever opened it; otherwise create. @internal
 */
export function createDecision<
  T extends {
    readonly body?: string | null | undefined;
    readonly state: string;
    readonly base: { readonly ref: string };
  },
>(rows: readonly T[], idempotencyKey: string, base: string): CreateDecision<T> {
  const marked = findMarked(rows, idempotencyKey);
  if (marked !== undefined) return { kind: 'found-marked', row: marked };
  const open = rows.find((row) => row.state === 'open' && row.base.ref === base);
  return open === undefined ? { kind: 'create' } : { kind: 'found-open', row: open };
}

/** The fields `pr.edit` wants, null for a field it leaves alone. @internal */
export interface PrEditWanted {
  /** New title. */
  readonly title: string | null;
  /** New body. */
  readonly body: string | null;
  /** New base. */
  readonly base: string | null;
}

/**
 * The fields of `wanted` that differ from the pull request, as the PATCH body and the changed
 * names in `title`, `body`, `base` order. A missing body equals no body. @internal
 */
export function editChanges(
  pull: Pick<PullResponse, 'title' | 'body' | 'base'>,
  wanted: PrEditWanted,
): { readonly changed: GithubPrEditField[]; readonly patch: Record<string, string> } {
  return differing(
    ['title', 'body', 'base'],
    { title: pull.title, body: pull.body ?? '', base: pull.base.ref },
    { title: wanted.title, body: wanted.body, base: wanted.base },
  );
}

/** What `pr.merge` does after reading the pull request. @internal */
export type MergePrecheck =
  'merged' | 'merged-elsewhere' | 'closed' | 'head-moved' | 'base-changed' | 'put';

/**
 * Merged at `sha` is success with no PUT (an earlier attempt may have merged it); merged at
 * another head refuses; closed, a moved head and a base other than `base` (when given) are
 * refusals as data; otherwise PUT. @internal
 */
export function mergePrecheck(
  pull: Pick<PullResponse, 'state' | 'merged' | 'head' | 'base'>,
  sha: string,
  base: string | null = null,
): MergePrecheck {
  if (pull.merged) return pull.head.sha === sha ? 'merged' : 'merged-elsewhere';
  if (pull.state !== 'open') return 'closed';
  if (pull.head.sha !== sha) return 'head-moved';
  return base === null || pull.base.ref === base ? 'put' : 'base-changed';
}

/** What a guard refuses to merge: the pull request and its pinned head. @internal */
export interface GuardedMerge {
  /** Pull request number. */
  readonly number: number;
  /** The head SHA to merge. */
  readonly sha: string;
}

/**
 * What the `checks` guard finds in the pull request's head read, or null when it passes. The checks
 * belong to the last commit, which a lagging read can show as another one than `sha`; such a read
 * says nothing about `sha`, so it refuses. @internal
 */
export function checksRefusal(
  { number, sha }: GuardedMerge,
  read: GithubPullRequestHead,
  required: readonly string[],
): GithubGuardedPrMergeResult | null {
  if (read.headRefOid !== sha)
    return { merged: false, number, reason: 'head-moved', head: read.headRefOid, message: null };
  const refused = (
    state: 'failure' | 'pending' | 'missing' | 'stale',
    checks: readonly string[],
    message: string,
  ) => ({ merged: false, number, head: sha, message, reason: 'checks', state, checks }) as const;
  if (read.rollupOid !== sha)
    return refused(
      'stale',
      [],
      `the checks are those of ${read.rollupOid ?? 'no commit'}, not ${sha}`,
    );
  const { state, failed, pending, items } = read.checks;
  if (state === 'failure') return refused(state, failed, `failed checks: ${failed.join(', ')}`);
  if (state === 'pending') return refused(state, pending, `pending checks: ${pending.join(', ')}`);
  const present = new Set(items.map((item) => item.name));
  const missing = required.filter((name) => !present.has(name));
  if (missing.length === 0) return null;
  return refused('missing', missing, `required checks missing: ${missing.join(', ')}`);
}

/**
 * What the `threads` guard finds: the unresolved threads whose last comment is not `viewer`'s, or
 * null when it passes. @internal
 */
export function threadsRefusal(
  { number, sha }: GuardedMerge,
  read: readonly GithubReviewThread[],
  viewer: string,
): GithubPrMergeGuardRefusal | null {
  const threads = untriagedThreads(read, viewer).map(({ id, path, line, author, title, url }) => ({
    id,
    path,
    line,
    author,
    title,
    url,
  }));
  if (threads.length === 0) return null;
  const listed = threads.map(({ id, author, title }) => `${id} (${author}: ${title})`);
  const message = `unanswered review threads: ${listed.join('; ')}`;
  return { merged: false, number, head: sha, message, reason: 'threads', threads };
}

/** What the `alerts` guard finds in a read of the open alerts, or null when it passes. @internal */
export function alertsRefusal(
  { number, sha }: GuardedMerge,
  { alerts }: GithubCodeScanning,
): GithubPrMergeGuardRefusal | null {
  if (alerts.length === 0) return null;
  const listed = alerts.map(
    (alert) =>
      `#${String(alert.number)} ${String(alert.rule)} ${String(alert.path)}:${String(alert.line)}`,
  );
  const message = `open code-scanning alerts: ${listed.join('; ')}`;
  return { merged: false, number, head: sha, message, reason: 'alerts', alerts };
}

/** What a refused PUT means after the pull request is read again. @internal */
export type MergeFailure = Exclude<MergePrecheck, 'put'> | 'not-mergeable' | 'unknown';

/**
 * Classify a refused PUT from the re-read and GitHub's error body: the re-read wins (merged at
 * `sha` is success, elsewhere refuses, closed, head moved, base changed); then status 409 is
 * `head-moved` and 405 `not-mergeable`. Anything else, such as 403, 404, 422 or a body without
 * status, is `unknown`: never claimed not mergeable without GitHub saying so. @internal
 */
export function mergeFailure(
  error: { readonly status?: string | number | undefined },
  reread: Pick<PullResponse, 'state' | 'merged' | 'head' | 'base'>,
  sha: string,
  base: string | null = null,
): MergeFailure {
  const settled = mergePrecheck(reread, sha, base);
  if (settled !== 'put') return settled;
  const status = error.status === undefined ? null : String(error.status);
  if (status === '409') return 'head-moved';
  if (status === '405') return 'not-mergeable';
  return 'unknown';
}

/**
 * Whether asking again can change an answer that a write does not settle on: no for a client error
 * other than 408, 409 and 429. A 403 counts as final although GitHub also uses it for rate limits:
 * the status alone does not tell the two apart, and a retry after the default delay would not help.
 * Any other status, and an answer without one, says nothing final. @internal
 */
export function retryCanHelp(status: string | number | undefined): boolean {
  const code = Number(status);
  return !(code >= 400 && code < 500) || [408, 409, 429].includes(code);
}

/** Every run once, by ID, across the pages. @internal */
export function uniqueRuns(
  pages: readonly { readonly workflow_runs: readonly WorkflowRunRow[] }[],
): WorkflowRunRow[] {
  const byId = new Map<number, WorkflowRunRow>();
  for (const page of pages) for (const run of page.workflow_runs) byId.set(run.id, run);
  return [...byId.values()];
}

const failed = (run: WorkflowRunRow): boolean =>
  run.status === 'completed' && run.conclusion === 'failure';

/** A run as a result reference. @internal */
export function runRefOf(run: WorkflowRunRow): GithubWorkflowRunRef {
  return { id: run.id, name: run.name ?? null, attempt: run.run_attempt };
}

/**
 * Which runs `checks.rerunFailed` reruns. A run in `attempts` (run ID to the attempt the caller saw
 * it fail) is rerun when it is completed with conclusion `failure` at exactly that baseline, and is
 * `skipped` when its attempt is past it and it failed again or is still running; a run below its
 * baseline is neither. Any other run follows the scalar `attempt`: rerun when completed with
 * conclusion `failure` at or below it, `skipped` when past it and failed or still running (rerun
 * already). Successful, cancelled and other runs are neither. @internal
 */
export function rerunSelection(
  runs: readonly WorkflowRunRow[],
  attempt: number,
  attempts: ReadonlyMap<number, number> = new Map(),
): { readonly rerun: WorkflowRunRow[]; readonly skipped: WorkflowRunRow[] } {
  const baseline = (run: WorkflowRunRow): number | undefined => attempts.get(run.id);
  return {
    rerun: runs.filter((run) => {
      const mapped = baseline(run);
      return (
        failed(run) &&
        (mapped === undefined ? run.run_attempt <= attempt : run.run_attempt === mapped)
      );
    }),
    skipped: runs.filter(
      (run) =>
        run.run_attempt > (baseline(run) ?? attempt) && (failed(run) || run.status !== 'completed'),
    ),
  };
}

/**
 * Whether every rerun run now shows the rerun: not completed (queued or running) or at a higher
 * attempt than the one rerun. @internal
 */
export function rerunConfirmed(
  runs: readonly WorkflowRunRow[],
  rerun: readonly GithubWorkflowRunRef[],
): boolean {
  return rerun.every((wanted) => {
    const run = runs.find((candidate) => candidate.id === wanted.id);
    return run !== undefined && (run.status !== 'completed' || run.run_attempt > wanted.attempt);
  });
}
