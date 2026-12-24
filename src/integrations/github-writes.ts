/**
 * Reconciled GitHub writes of `quiet-choir/github`
 * ([ADR 0046](../../docs/decisions/0046-reconciled-github-writes.md)) and its pull request and
 * check writes ([ADR 0047](../../docs/decisions/0047-pull-request-writes-and-head-pinned-merge.md)).
 * Each op is exactly one `ctx.step` under the caller's ID, identified by a versioned constant such
 * as `github.comment/1` instead of callback text. Its callback reads first and writes only what an
 * earlier attempt did not: a write that creates something carries the step's marker and is found
 * by it, a state change is conditional on a preceding read, and a merge is pinned to a head SHA.
 * Every gh call goes through `StepContext.exec`, with request bodies on stdin, so a `--dry-run`
 * lists the reads and writes and spawns nothing.
 */
import { setTimeout as delay } from 'node:timers/promises';
// The helper-refinements key is a cross-instance contract, not runtime state: a rehearsal skips the marked schemas.
import { helperRefinements } from '../workflow/runtime/helper-refinements.js';
import {
  ExecError,
  type ExecOptions,
  type JsonValue,
  type StepContext,
  type WorkflowContext,
  type z,
} from '../index.js';
import {
  choice,
  codeScanningRead,
  fullSha,
  issueCommentsRestRead,
  positiveInteger,
  prHeadRead,
  repoInfoRead,
  reviewThreadsRead,
  text,
  type GithubReadSpec,
  type GithubRepo,
} from './github-model.js';
import {
  addSubIssueResponseSchema,
  ADD_SUB_ISSUE_MUTATION,
  alertDismissReason,
  alertDismissResultSchema,
  alertPatchResponseSchema,
  alertReadArgv,
  alertResponseSchema,
  alertSettled,
  alertsRefusal,
  checkBodyLength,
  checksRefusal,
  commentPostResponseSchema,
  commentResultSchema,
  createDecision,
  editChanges,
  findFiled,
  findMarked,
  githubKeyMarker,
  graphqlWrite,
  guardedPrMergeResultSchema,
  issueCreateResultSchema,
  isMissing,
  issueEdit,
  issueEditResultSchema,
  issueLabelsArgv,
  issueLabelsResponseSchema,
  issueLabelsResultSchema,
  issueListArgv,
  issueListPageSchema,
  ISSUE_PAGE_SIZE,
  issuePatchResponseSchema,
  issuePostResponseSchema,
  issueStateArgv,
  issueStateResponseSchema,
  issueStateResultSchema,
  issueTextArgv,
  issueTextResponseSchema,
  keyedIssueCreateResultSchema,
  labelEnsureResultSchema,
  labelPostResponseSchema,
  labelReadArgv,
  labelReadResponseSchema,
  labelRemoveArgv,
  labelRemoveResponseSchema,
  labelsPostResponseSchema,
  labelsWhere,
  mergeArgv,
  mergeAsyncArgv,
  mergeAsyncResultArgv,
  asyncMergeResponseSchema,
  stackedPullReadArgv,
  stackedPullResponseSchema,
  stackedRefusal,
  mergeFailure,
  mergePrecheck,
  mergeResponseSchema,
  parentDecision,
  parentIdReadArgv,
  parentIdResponseSchema,
  parentReadArgv,
  parentReadResponseSchema,
  prCloseResultSchema,
  prCreateResultSchema,
  prEditResultSchema,
  prMergeResultSchema,
  pullCloseResponseSchema,
  pullListArgv,
  pullListResponseSchema,
  pullListState,
  pullPatchResponseSchema,
  pullPostResponseSchema,
  pullReadArgv,
  pullResponseSchema,
  pullState,
  replyResponseSchema,
  REPLY_MUTATION,
  rerunArgv,
  rerunConfirmed,
  rerunFailedResultSchema,
  rerunSelection,
  retryCanHelp,
  runRefOf,
  runsListArgv,
  runsListResponseSchema,
  resolveResponseSchema,
  RESOLVE_MUTATION,
  restWrite,
  shouldResolve,
  stateMatches,
  threadReadArgv,
  threadReadResponseSchema,
  threadReplyResultSchema,
  threadsRefusal,
  truncateDismissComment,
  uniqueLabels,
  uniqueRuns,
  withMarker,
  type GithubAlertDismissOptions,
  type GithubAlertDismissReason,
  type GithubAlertDismissResult,
  type GithubCommentOptions,
  type GithubCommentResult,
  type GithubIssueCloseOptions,
  type GithubIssueCloseReason,
  type GithubIssueCreateOptions,
  type GithubErrorBody,
  type GithubGuardedPrMergeOptions,
  type GithubGuardedPrMergeResult,
  type GithubIssueCreateResult,
  type GithubIssueEditOptions,
  type GithubIssueEditResult,
  type GithubIssueLabelsOptions,
  type GithubIssueLabelsResult,
  type GithubIssueReopenOptions,
  type GithubIssueStateResult,
  type GithubKeyedIssueCreateOptions,
  type GithubKeyedIssueCreateResult,
  type GithubLabelEnsureOptions,
  type GithubLabelEnsureResult,
  type GithubPrCloseOptions,
  type GithubPrCloseResult,
  type GithubPrCreateOptions,
  type GithubPrCreateResult,
  type GithubPrEditOptions,
  type GithubPrEditResult,
  type GithubPrMergeMethod,
  type GithubPrMergeOptions,
  type GithubPrMergeResult,
  type GithubRerunFailedOptions,
  type GithubRerunFailedResult,
  type GithubThreadReplyOptions,
  type GithubThreadReplyResult,
  type GithubWriteRequest,
  type GuardedMerge,
  type MergeFailure,
  type PullResponse,
} from './github-write-model.js';

/** The policy a write's step and commands use, validated by `github.ts`. @internal */
export interface GithubWriteSettings {
  /** Per-command deadline. */
  readonly timeoutMs?: number;
  /** Per-command stdout cap. */
  readonly maxOutputBytes?: number;
  /** The step's retry policy. */
  readonly retry?: ExecOptions['retry'];
}

/** What `github.ts` lends the writes: policy validation and its incomplete-collection rethrow. @internal */
export interface GithubWriteHelpers {
  /** Validate the third argument. */
  readonly policy: (policy: unknown) => GithubWriteSettings;
  /** Rethrow an exec schema failure that names a truncated connection as `IncompleteCollectionError`. */
  readonly rethrow: (error: unknown, id: string) => never;
  /** The wait between confirmation reads; tests inject one that does not wait. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** The write ops of the client, before `github.ts` adds the reads to `issue`. @internal */
export interface GithubWriteOps {
  /** See `GithubClient.comment`. */
  readonly comment: (
    id: string,
    args: GithubCommentOptions,
    policy?: GithubWriteSettings,
  ) => Promise<GithubCommentResult>;
  /** See `GithubClient.thread`. */
  readonly thread: {
    readonly reply: (
      id: string,
      args: GithubThreadReplyOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubThreadReplyResult>;
  };
  /** See `GithubClient.issue`. */
  readonly issue: {
    readonly create: {
      (
        id: string,
        args: GithubKeyedIssueCreateOptions,
        policy?: GithubWriteSettings,
      ): Promise<GithubKeyedIssueCreateResult>;
      (
        id: string,
        args: GithubIssueCreateOptions,
        policy?: GithubWriteSettings,
      ): Promise<GithubIssueCreateResult>;
    };
    readonly close: (
      id: string,
      args: GithubIssueCloseOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubIssueStateResult>;
    readonly reopen: (
      id: string,
      args: GithubIssueReopenOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubIssueStateResult>;
    readonly edit: (
      id: string,
      args: GithubIssueEditOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubIssueEditResult>;
    readonly addLabels: (
      id: string,
      args: GithubIssueLabelsOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubIssueLabelsResult>;
    readonly removeLabels: (
      id: string,
      args: GithubIssueLabelsOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubIssueLabelsResult>;
  };
  /** See `GithubClient.label`. */
  readonly label: {
    readonly ensure: (
      id: string,
      args: GithubLabelEnsureOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubLabelEnsureResult>;
  };
  /** See `GithubClient.alert`. */
  readonly alert: {
    readonly dismiss: (
      id: string,
      args: GithubAlertDismissOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubAlertDismissResult>;
  };
  /** See `GithubPullRequestWrites`. */
  readonly pr: {
    readonly create: (
      id: string,
      args: GithubPrCreateOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubPrCreateResult>;
    readonly edit: (
      id: string,
      args: GithubPrEditOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubPrEditResult>;
    readonly close: (
      id: string,
      args: GithubPrCloseOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubPrCloseResult>;
    readonly merge: {
      (
        id: string,
        args: GithubGuardedPrMergeOptions,
        policy?: GithubWriteSettings,
      ): Promise<GithubGuardedPrMergeResult>;
      (
        id: string,
        args: GithubPrMergeOptions,
        policy?: GithubWriteSettings,
      ): Promise<GithubPrMergeResult>;
    };
  };
  /** See `GithubChecksWrites`. */
  readonly checks: {
    readonly rerunFailed: (
      id: string,
      args: GithubRerunFailedOptions,
      policy?: GithubWriteSettings,
    ) => Promise<GithubRerunFailedResult>;
  };
}

/** Bounds of a confirmation: 20 reads 3 seconds apart by default. @internal */
export interface ConfirmBounds {
  /** Reads, the first at once. */
  readonly attempts: number;
  /** Milliseconds between reads. */
  readonly delayMs: number;
  /** The wait between reads. */
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Aborts the wait. */
  readonly signal: AbortSignal;
}

/** The default bounds' counts. @internal */
export const CONFIRM_ATTEMPTS = 20;
/** @internal */
export const CONFIRM_DELAY_MS = 3_000;

/** Wait `ms`, rejecting with the signal's reason when it aborts. @internal */
export async function signalSleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    throw error;
  }
}

/**
 * Read until `done` holds, at most `attempts` reads with `delayMs` between them, the first at
 * once. Returns whether it held and the last value read; a read that throws rejects. @internal
 */
export async function confirm<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  bounds: ConfirmBounds,
): Promise<{ readonly done: boolean; readonly last: T | undefined }> {
  let last: T | undefined;
  for (let index = 0; index < bounds.attempts; index++) {
    if (index > 0) await bounds.sleep(bounds.delayMs, bounds.signal);
    last = await read();
    if (done(last)) return { done: true, last };
  }
  return { done: false, last };
}

/**
 * Polls of an asynchronous merge (#747), the first at once: ten minutes at the default bounds'
 * pace, since a stack's merge can take minutes. @internal
 */
export const ASYNC_MERGE_POLLS = 120;
/** Milliseconds between polls of an asynchronous merge. @internal */
export const ASYNC_MERGE_DELAY_MS = 5_000;

/**
 * Version constants of the write steps. They are part of the replay contract: bump one only for a
 * deliberate change of the op's recorded behaviour or result, never for a refactor, since a bump
 * makes completed steps of that op refuse on resume. test/builtin-identity.test.ts pins them.
 */
const VERSIONS = {
  comment: 'github.comment/1',
  'thread.reply': 'github.thread.reply/1',
  'issue.create': 'github.issue.create/1',
  'issue.close': 'github.issue.close/1',
  'issue.reopen': 'github.issue.reopen/1',
  'issue.edit': 'github.issue.edit/1',
  'issue.addLabels': 'github.issue.addLabels/1',
  'issue.removeLabels': 'github.issue.removeLabels/1',
  'label.ensure': 'github.label.ensure/1',
  'alert.dismiss': 'github.alert.dismiss/1',
  'pr.create': 'github.pr.create/1',
  'pr.edit': 'github.pr.edit/1',
  'pr.close': 'github.pr.close/1',
  'pr.merge': 'github.pr.merge/2',
  'checks.rerunFailed': 'github.checks.rerunFailed/2',
} as const;

type WriteOp = keyof typeof VERSIONS;

const closeReasons: readonly GithubIssueCloseReason[] = ['completed', 'not_planned'];
const dismissReasons: readonly GithubAlertDismissReason[] = [
  'false positive',
  'used in tests',
  "won't fix",
];
const mergeMethods: readonly GithubPrMergeMethod[] = ['squash', 'merge', 'rebase'];

/** A branch name: nonempty text without NUL; a cross-fork `OWNER:BRANCH` head throws. */
function branch(value: unknown, label: string): string {
  const name = text(value, label);
  if (name.includes(':'))
    throw new Error(`${label} must be a branch in the same repository, without an OWNER: prefix.`);
  return name;
}

function options(value: unknown, op: WriteOp): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object')
    throw new Error(`github ${op} arguments must be an object.`);
  return value as Readonly<Record<string, unknown>>;
}

/**
 * Validate the `attempts` option of `checks.rerunFailed`: a plain object whose keys are canonical
 * decimal run IDs and whose values are positive integers. The record is the recorded step input,
 * keyed in ascending numeric order (run IDs past 2^32 are not array indices, so insertion order is
 * kept); the map is what selection reads.
 */
function runAttempts(
  value: unknown,
  op: WriteOp,
): { readonly record: Record<string, number>; readonly map: Map<number, number> } {
  const label = `github ${op} attempts`;
  const record: Record<string, number> = {};
  const map = new Map<number, number>();
  if (value === undefined) return { record, map };
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} must be an object of run ID to attempt.`);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    throw new Error(`${label} must be an object of run ID to attempt.`);
  const entries = Object.entries(value as Record<string, unknown>).map(([key, attempt]) => {
    if (!/^[1-9][0-9]*$/.test(key) || !Number.isSafeInteger(Number(key)))
      throw new Error(`${label} key ${JSON.stringify(key)} must be a positive integer run ID.`);
    return [Number(key), positiveInteger(attempt, `${label}[${key}]`)] as const;
  });
  for (const [id, attempt] of entries.sort(([left], [right]) => left - right)) {
    record[String(id)] = attempt;
    map.set(id, attempt);
  }
  return { record, map };
}

/** The guards of a merge as they enter its recorded input; null or false for one not asked for. */
interface MergeGuards extends Readonly<Record<string, JsonValue>> {
  readonly checks: { readonly required: string[] } | null;
  readonly threads: boolean;
  readonly alerts: boolean;
}

/** Refuse a key of `value` that is not in `known`: a misspelled guard must not pass as one unasked. */
function onlyKeys(value: object, known: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !known.includes(key));
  if (unknown.length)
    throw new Error(`${label} accepts only ${known.join(', ')}; got ${unknown.join(', ')}.`);
}

/**
 * Validate the `guards` option of `pr.merge`: null without it, otherwise at least one guard and no
 * unknown one.
 */
function mergeGuards(value: unknown): MergeGuards | null {
  if (value === undefined) return null;
  const label = 'github pr.merge guards';
  if (value === null || typeof value !== 'object') throw new Error(`${label} must be an object.`);
  onlyKeys(value, ['checks', 'threads', 'alerts'], label);
  const given = value as Readonly<Record<string, unknown>>;
  const flag = (name: string): boolean => {
    const wanted = given[name];
    if (wanted !== undefined && typeof wanted !== 'boolean')
      throw new Error(`${label}.${name} must be a boolean.`);
    return wanted === true;
  };
  const checks = given['checks'];
  let required: string[] | null;
  if (typeof checks === 'object' && checks !== null) {
    const names: unknown = Reflect.get(checks, 'required');
    if (!Array.isArray(names))
      throw new Error(`${label}.checks.required must be an array of check names.`);
    onlyKeys(checks, ['required'], `${label}.checks`);
    required = names.map((name) => text(name, `${label}.checks.required name`));
  } else required = flag('checks') ? [] : null;
  const guards = {
    checks: required === null ? null : { required },
    threads: flag('threads'),
    alerts: flag('alerts'),
  };
  if (guards.checks === null && !guards.threads && !guards.alerts)
    throw new Error(`${label} needs at least one of checks, threads and alerts.`);
  return guards;
}

function optionalText(value: unknown, label: string): string | null {
  return value === undefined ? null : text(value, label);
}

function labelList(value: unknown, op: WriteOp): string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw new Error(`github ${op} labels must be an array of strings.`);
  return (value as unknown[]).map((label) => text(label, `github ${op} label`));
}

/** ` (HTTP N)` for an error message, or nothing when GitHub's body has no status. */
const httpStatus = (error: GithubErrorBody): string =>
  error.status === undefined ? '' : ` (HTTP ${String(error.status)})`;

/**
 * The error for a write that GitHub has not finished or does not show yet. It is a timeout, so the
 * retry recommended for writes, `on: ['process', 'timeout']`, runs the step again.
 */
const notYet = (message: string): Error => new ExecError(message, 'timeout');

/**
 * The error for an HTTP answer that a write reads itself and does not settle on. That retry repeats
 * it as it repeats a failed gh, unless {@link retryCanHelp} takes the status as final.
 */
const unaccepted = (message: string, status: string | number | undefined): Error =>
  retryCanHelp(status) ? new ExecError(message, 'process') : new Error(message);

/** `repo` as it enters a write's identity: `HOST/OWNER/REPO` or `OWNER/REPO`. */
const repoKey = (repo: GithubRepo): string =>
  repo.host === null ? repo.nameWithOwner : `${repo.host}/${repo.nameWithOwner}`;

/** Build the write ops for `repo`. @internal */
export function githubWrites(
  ctx: Pick<WorkflowContext, 'step'>,
  repo: GithubRepo,
  helpers: GithubWriteHelpers,
): GithubWriteOps {
  const key = repoKey(repo);

  /** One version-identified step per op. */
  function step<T>(
    op: WriteOp,
    id: string,
    input: Readonly<Record<string, JsonValue>>,
    schema: z.ZodType<T>,
    settings: GithubWriteSettings,
    run: (gh: Gh) => Promise<T>,
  ): Promise<T> {
    return ctx.step(id, {
      // Identified by the op's version, not callback text (see VERSIONS).
      version: VERSIONS[op],
      identity: 'version',
      input: { repo: key, ...input },
      schema,
      meta: { integration: 'github', op },
      ...(settings.retry === undefined ? {} : { retry: settings.retry }),
      run: (context) => run(commands(context, id, settings)),
    });
  }

  /** The commands of one attempt, with the per-command policy. */
  interface Gh {
    /** The step's idempotency key, the marker's content. */
    readonly key: string;
    /** Run a read. */
    read<R>(argv: [string, ...string[]], schema: z.ZodType<R>): Promise<R>;
    /** Run one of the client's own reads. */
    get<R, T>(spec: GithubReadSpec<R, T>): Promise<T>;
    /** Run a write with its body on stdin. */
    write<R>(request: GithubWriteRequest, schema: z.ZodType<R>): Promise<R>;
    /** Run a write without a body whose stdout is JSON, accepting `okExitCodes`. */
    json<R>(
      argv: [string, ...string[]],
      schema: z.ZodType<R>,
      okExitCodes: readonly number[],
    ): Promise<R>;
    /** Run a write without a body whose stdout is empty; a nonzero exit throws. */
    run(argv: [string, ...string[]]): Promise<void>;
    /** The bounds of a confirmation loop. */
    readonly bounds: ConfirmBounds;
  }

  function commands(context: StepContext, id: string, settings: GithubWriteSettings): Gh {
    const limits = {
      ...(settings.timeoutMs === undefined ? {} : { timeoutMs: settings.timeoutMs }),
      ...(settings.maxOutputBytes === undefined ? {} : { maxOutputBytes: settings.maxOutputBytes }),
    };
    async function read<R>(
      argv: [string, ...string[]],
      schema: z.ZodType<R>,
      okExitCodes: readonly number[] = [0],
    ): Promise<R> {
      try {
        return await context.exec.json(argv, {
          schema: helperRefinements(schema),
          okExitCodes,
          ...limits,
        });
      } catch (error) {
        return helpers.rethrow(error, id);
      }
    }
    return {
      key: context.idempotencyKey,
      read: (argv, schema) => read(argv, schema),
      get: async (spec) => spec.map(await read(spec.argv, spec.schema, spec.okExitCodes)),
      write: (request, schema) =>
        context.exec.json(request.argv, {
          schema: helperRefinements(schema),
          input: request.input,
          ...limits,
        }),
      json: (argv, schema, okExitCodes) =>
        context.exec.json(argv, { schema: helperRefinements(schema), okExitCodes, ...limits }),
      async run(argv) {
        await context.exec(argv, limits);
      },
      bounds: {
        attempts: CONFIRM_ATTEMPTS,
        delayMs: CONFIRM_DELAY_MS,
        sleep: helpers.sleep ?? signalSleep,
        signal: context.signal,
      },
    };
  }

  /** Find the marked comment on an issue or pull request, or post it. */
  async function reconcileComment(
    gh: Gh,
    number: number,
    body: string,
  ): Promise<GithubCommentResult> {
    const marked = withMarker(body, gh.key);
    const existing = findMarked(await gh.get(issueCommentsRestRead(repo, number)), gh.key);
    if (existing !== undefined) return { id: existing.id, url: existing.url, created: false };
    const posted = await gh.write(
      restWrite(repo, 'POST', `issues/${String(number)}/comments`, { body: marked }),
      commentPostResponseSchema,
    );
    return { id: posted.id, url: posted.html_url, created: true };
  }

  /**
   * The first guard of a merge that refuses it, from this attempt's own reads, or null when all
   * pass. The viewer is read only when an unresolved thread needs it.
   */
  async function refusedGuard(
    gh: Gh,
    merge: GuardedMerge,
    { checks, threads, alerts }: MergeGuards,
  ): Promise<GithubGuardedPrMergeResult | null> {
    if (checks !== null) {
      const head = await gh.get(prHeadRead(repo, merge.number));
      const refused = checksRefusal(merge, head, checks.required);
      if (refused !== null) return refused;
    }
    if (threads) {
      const read = await gh.get(reviewThreadsRead(repo, merge.number));
      if (read.some((thread) => !thread.isResolved)) {
        const { viewer } = await gh.get(repoInfoRead(repo));
        const refused = threadsRefusal(merge, read, viewer);
        if (refused !== null) return refused;
      }
    }
    if (!alerts) return null;
    const ref = `refs/pull/${String(merge.number)}/merge`;
    return alertsRefusal(merge, await gh.get(codeScanningRead(repo, { ref })));
  }

  /** File an issue, or find the one filed before, and link it to its parent. */
  function createIssue(
    id: string,
    args: unknown,
    policy: unknown,
  ): Promise<GithubIssueCreateResult | GithubKeyedIssueCreateResult> {
    const given = options(args, 'issue.create');
    const settings = helpers.policy(policy);
    const title = text(given['title'], 'github issue.create title');
    const body = text(given['body'], 'github issue.create body');
    const labels = labelList(given['labels'], 'issue.create');
    const parent =
      given['parent'] === undefined
        ? null
        : positiveInteger(given['parent'], 'github issue.create parent');
    const issueKey = optionalText(given['key'], 'github issue.create key');
    if (issueKey !== null) githubKeyMarker(issueKey);
    checkBodyLength(body, 'github issue.create body');
    return step<GithubIssueCreateResult | GithubKeyedIssueCreateResult>(
      'issue.create',
      id,
      // A create without a key keeps the input, and so the identity, it had before keys existed.
      { title, body, labels, parent, ...(issueKey === null ? {} : { key: issueKey }) },
      issueKey === null ? issueCreateResultSchema : keyedIssueCreateResultSchema,
      settings,
      async (gh) => {
        // Read the wanted parent first, so a parent that does not exist (or is a pull request)
        // fails before any write instead of leaving an unlinked issue behind.
        const wanted =
          parent === null
            ? null
            : (await gh.read(parentIdReadArgv(repo, parent), parentIdResponseSchema)).data
                .repository.wanted;
        const marked = withMarker(body, gh.key, issueKey);
        const { viewer } = await gh.get(repoInfoRead(repo));
        // The REST list, not search: search's index lags, and would miss exactly the issue a
        // crashed attempt has just created. Newest first, so that issue is on the first page.
        let found: { number: number; html_url: string; node_id: string } | undefined;
        for (let page = 1; found === undefined; page++) {
          const rows = await gh.read(issueListArgv(repo, viewer, page), issueListPageSchema);
          found = findFiled(rows, gh.key, issueKey);
          if (rows.length < ISSUE_PAGE_SIZE) break;
        }
        const issue =
          found ??
          (await gh.write(
            restWrite(repo, 'POST', 'issues', {
              title,
              body: marked,
              ...(labels === null ? {} : { labels }),
            }),
            issuePostResponseSchema,
          ));
        const result = {
          number: issue.number,
          url: issue.html_url,
          nodeId: issue.node_id,
          created: found === undefined,
          parent,
          ...(issueKey === null ? {} : { parentConflict: null }),
        };
        if (wanted === null) return result;
        // A fresh issue has no parent. If something links it first, or fills the parent, addSubIssue
        // refuses, and the retry finds the issue and reads both again.
        const { id: childId, parent: current } =
          found === undefined
            ? { id: issue.node_id, parent: null }
            : (await gh.read(parentReadArgv(repo, issue.number), parentReadResponseSchema)).data
                .repository.child;
        const decision = parentDecision(current, wanted);
        // Data, not a failure: GitHub would refuse the link on every retry and resume (#876).
        if (decision === 'full') return { ...result, parent: null };
        if (decision === 'link')
          await gh.write(
            graphqlWrite(repo, ADD_SUB_ISSUE_MUTATION, { issueId: wanted.id, subIssueId: childId }),
            addSubIssueResponseSchema,
          );
        if (decision !== 'different' || current === null) return result;
        const repository = current.repository.nameWithOwner;
        if (issueKey !== null)
          return {
            ...result,
            parent: null,
            parentConflict: { number: current.number, repository },
          };
        throw new Error(
          `github issue.create ${id}: issue #${String(issue.number)} already has parent ${repository}#${String(current.number)}, not #${String(parent)}; it is never moved.`,
        );
      },
    );
  }

  /** Close or reopen when the state matches. */
  function changeState(
    op: 'issue.close' | 'issue.reopen',
    id: string,
    args: unknown,
    policy: unknown,
  ): Promise<GithubIssueStateResult> {
    const close = op === 'issue.close';
    const given = options(args, op);
    const settings = helpers.policy(policy);
    const number = positiveInteger(given['number'], `github ${op} number`);
    const comment = optionalText(given['comment'], `github ${op} comment`);
    const expected = close ? 'open' : 'closed';
    const ifState = choice(given['ifState'] ?? expected, [expected], `github ${op} ifState`);
    const reason = close
      ? choice(given['reason'] ?? 'completed', closeReasons, `github ${op} reason`)
      : null;
    if (comment !== null) checkBodyLength(comment, `github ${op} comment`);
    return step(
      op,
      id,
      { number, comment, ifState, ...(close ? { reason } : {}) },
      issueStateResultSchema,
      settings,
      async (gh) => {
        const issue = (await gh.read(issueStateArgv(repo, number), issueStateResponseSchema)).data
          .repository.issue;
        if (!stateMatches(issue.state, ifState))
          return {
            number,
            state: issue.state,
            stateReason: issue.stateReason,
            acted: false,
            comment: null,
          };
        // The comment goes first: after a crash past the state change, a retry sees the state no
        // longer matching and skips, so a comment posted after it could be lost.
        const posted = comment === null ? null : await reconcileComment(gh, number, comment);
        await gh.write(
          restWrite(
            repo,
            'PATCH',
            `issues/${String(number)}`,
            close ? { state: 'closed', state_reason: reason } : { state: 'open' },
          ),
          issuePatchResponseSchema,
        );
        return {
          number,
          state: close ? 'CLOSED' : 'OPEN',
          stateReason: close ? (reason ?? 'completed').toUpperCase() : 'REOPENED',
          acted: true,
          comment: posted,
        };
      },
    );
  }

  /** Add the labels the issue lacks, or remove the ones it has. */
  function changeLabels(
    op: 'issue.addLabels' | 'issue.removeLabels',
    id: string,
    args: unknown,
    policy: unknown,
  ): Promise<GithubIssueLabelsResult> {
    const adding = op === 'issue.addLabels';
    const given = options(args, op);
    const settings = helpers.policy(policy);
    const number = positiveInteger(given['number'], `github ${op} number`);
    const labels = uniqueLabels(labelList(given['labels'], op) ?? []);
    if (!labels.length) throw new Error(`github ${op} needs at least one label.`);
    return step(op, id, { number, labels }, issueLabelsResultSchema, settings, async (gh) => {
      const { issue } = (await gh.read(issueLabelsArgv(repo, number), issueLabelsResponseSchema))
        .data.repository;
      const current = issue.labels.nodes.map((label) => label.name);
      const wanted = labelsWhere(labels, current, !adding);
      const changed: string[] = [];
      if (adding && wanted.length > 0) {
        await gh.write(
          restWrite(repo, 'POST', `issues/${String(number)}/labels`, { labels: wanted }),
          labelsPostResponseSchema,
        );
        changed.push(...wanted);
      }
      if (!adding)
        for (const label of wanted) {
          const answer = await gh.json(
            labelRemoveArgv(repo, number, label),
            labelRemoveResponseSchema,
            [0, 1],
          );
          if (!('message' in answer)) changed.push(label);
          // The issue exists, since its labels were just read: someone else removed the label.
          else if (!isMissing(answer))
            throw unaccepted(
              `github ${op} ${id}: GitHub did not remove ${JSON.stringify(label)} from #${String(number)}${httpStatus(answer)}: ${answer.message}`,
              answer.status,
            );
        }
      return { number, labels: changed, acted: changed.length > 0 };
    });
  }

  return {
    comment: (id, args, policy) => {
      const given = options(args, 'comment');
      const settings = helpers.policy(policy);
      const number = positiveInteger(given['number'], 'github comment number');
      const body = text(given['body'], 'github comment body');
      checkBodyLength(body, 'github comment body');
      return step('comment', id, { number, body }, commentResultSchema, settings, (gh) =>
        reconcileComment(gh, number, body),
      );
    },

    thread: {
      reply: (id, args, policy) => {
        const given = options(args, 'thread.reply');
        const settings = helpers.policy(policy);
        const threadId = text(given['threadId'], 'github thread.reply threadId');
        const body = text(given['body'], 'github thread.reply body');
        const resolve = given['resolve'];
        if (resolve !== undefined && typeof resolve !== 'boolean')
          throw new Error('github thread.reply resolve must be a boolean.');
        checkBodyLength(body, 'github thread.reply body');
        return step(
          'thread.reply',
          id,
          { threadId, body, resolve: resolve ?? null },
          threadReplyResultSchema,
          settings,
          async (gh) => {
            const marked = withMarker(body, gh.key);
            const pages = await gh.read(threadReadArgv(repo, threadId), threadReadResponseSchema);
            const thread = pages[0]?.data.node ?? null;
            if (thread === null)
              throw new Error(`github thread.reply ${id}: no review thread ${threadId}.`);
            const comments = pages.flatMap((page) => page.data.node?.comments.nodes ?? []);
            const existing = findMarked(comments, gh.key);
            const reply =
              existing ??
              (
                await gh.write(
                  graphqlWrite(repo, REPLY_MUTATION, { threadId, body: marked }),
                  replyResponseSchema,
                )
              ).data.addPullRequestReviewThreadReply.comment;
            const wanted = shouldResolve(comments[0]?.author, resolve);
            const resolving = wanted && !thread.isResolved;
            if (resolving)
              await gh.write(
                graphqlWrite(repo, RESOLVE_MUTATION, { threadId }),
                resolveResponseSchema,
              );
            return {
              comment: { id: reply.id, url: reply.url },
              created: existing === undefined,
              resolved: thread.isResolved || resolving,
            };
          },
        );
      },
    },

    issue: {
      create: createIssue as GithubWriteOps['issue']['create'],
      close: (id, args, policy) => changeState('issue.close', id, args, policy),
      reopen: (id, args, policy) => changeState('issue.reopen', id, args, policy),
      edit: (id, args, policy) => {
        const given = options(args, 'issue.edit');
        const settings = helpers.policy(policy);
        const number = positiveInteger(given['number'], 'github issue.edit number');
        const title = optionalText(given['title'], 'github issue.edit title');
        const body = optionalText(given['body'], 'github issue.edit body');
        const expectBody = given['expectBody'] ?? null;
        if (title === null && body === null)
          throw new Error('github issue.edit needs at least one of title and body.');
        // An issue without a body reads as '', so an empty expectBody is a value, not a mistake.
        if (body === null ? expectBody !== null : typeof expectBody !== 'string')
          throw new Error(
            'github issue.edit needs expectBody, a string (empty for an issue without a body), exactly when it gets a body.',
          );
        if (body !== null) checkBodyLength(body, 'github issue.edit body');
        const expected = expectBody as string | null;
        return step(
          'issue.edit',
          id,
          { number, expectBody: expected, title, body },
          issueEditResultSchema,
          settings,
          async (gh) => {
            const { issue } = (await gh.read(issueTextArgv(repo, number), issueTextResponseSchema))
              .data.repository;
            const edit = issueEdit(issue, { title, body }, expected);
            if (edit === null)
              return { number, edited: false, reason: 'body-changed', changed: [] };
            const { changed, patch } = edit;
            if (changed.length > 0)
              await gh.write(
                restWrite(repo, 'PATCH', `issues/${String(number)}`, patch),
                issuePatchResponseSchema,
              );
            return { number, edited: changed.length > 0, reason: null, changed };
          },
        );
      },
      addLabels: (id, args, policy) => changeLabels('issue.addLabels', id, args, policy),
      removeLabels: (id, args, policy) => changeLabels('issue.removeLabels', id, args, policy),
    },

    label: {
      ensure: (id, args, policy) => {
        const given = options(args, 'label.ensure');
        const settings = helpers.policy(policy);
        const name = text(given['name'], 'github label.ensure name');
        const color = optionalText(given['color'], 'github label.ensure color');
        if (color !== null && !/^[0-9a-f]{6}$/iu.test(color))
          throw new Error(
            'github label.ensure color must be six hexadecimal digits, without the leading #.',
          );
        const description = optionalText(given['description'], 'github label.ensure description');
        if (description !== null && Array.from(description).length > 100)
          throw new Error("github label.ensure description exceeds GitHub's 100 characters.");
        return step(
          'label.ensure',
          id,
          { name, color, description },
          labelEnsureResultSchema,
          settings,
          async (gh) => {
            // gh exits 1 on an HTTP error and prints GitHub's error body.
            const found = await gh.json(labelReadArgv(repo, name), labelReadResponseSchema, [0, 1]);
            if ('name' in found) return { name: found.name, created: false };
            if (!isMissing(found))
              throw unaccepted(
                `github label.ensure ${id}: GitHub did not say whether ${JSON.stringify(name)} exists${httpStatus(found)}: ${found.message}`,
                found.status,
              );
            // Someone else creating it since the read makes GitHub answer 422; the attempt fails,
            // and a retry finds the label.
            const label = await gh.write(
              restWrite(repo, 'POST', 'labels', {
                name,
                ...(color === null ? {} : { color }),
                ...(description === null ? {} : { description }),
              }),
              labelPostResponseSchema,
            );
            return { name: label.name, created: true };
          },
        );
      },
    },

    alert: {
      dismiss: (id, args, policy) => {
        const given = options(args, 'alert.dismiss');
        const settings = helpers.policy(policy);
        const number = positiveInteger(given['number'], 'github alert.dismiss number');
        const comment = truncateDismissComment(
          text(given['comment'], 'github alert.dismiss comment'),
        );
        const reason =
          given['reason'] === undefined
            ? null
            : choice(given['reason'], dismissReasons, 'github alert.dismiss reason');
        return step(
          'alert.dismiss',
          id,
          { number, comment, reason },
          alertDismissResultSchema,
          settings,
          async (gh) => {
            const alert = await gh.read(alertReadArgv(repo, number), alertResponseSchema);
            if (alertSettled(alert.state))
              return {
                number,
                state: alert.state,
                reason: alert.dismissed_reason ?? null,
                dismissed: false,
              };
            const dismissedReason = alertDismissReason(
              alert.most_recent_instance?.location?.path ?? null,
              reason ?? undefined,
            );
            await gh.write(
              restWrite(repo, 'PATCH', `code-scanning/alerts/${String(number)}`, {
                state: 'dismissed',
                dismissed_reason: dismissedReason,
                dismissed_comment: comment,
              }),
              alertPatchResponseSchema,
            );
            return { number, state: 'dismissed', reason: dismissedReason, dismissed: true };
          },
        );
      },
    },

    pr: {
      create: (id, args, policy) => {
        const given = options(args, 'pr.create');
        const settings = helpers.policy(policy);
        const head = branch(given['head'], 'github pr.create head');
        const base = branch(given['base'], 'github pr.create base');
        const title = text(given['title'], 'github pr.create title');
        const body = text(given['body'], 'github pr.create body');
        const draft = given['draft'] ?? false;
        if (typeof draft !== 'boolean')
          throw new Error('github pr.create draft must be a boolean.');
        checkBodyLength(body, 'github pr.create body');
        return step(
          'pr.create',
          id,
          { head, base, title, body, draft },
          prCreateResultSchema,
          settings,
          async (gh) => {
            const marked = withMarker(body, gh.key);
            const rows = await gh.read(pullListArgv(repo, head), pullListResponseSchema);
            const decision = createDecision(rows, gh.key, base);
            if (decision.kind !== 'create') {
              const { row } = decision;
              return {
                number: row.number,
                url: row.html_url,
                nodeId: row.node_id,
                state: pullListState(row),
                created: false,
              };
            }
            // An open pull request for head and base that appeared since the list makes GitHub
            // answer 422; the attempt fails, and a retry finds it.
            const pull = await gh.write(
              restWrite(repo, 'POST', 'pulls', { title, head, base, body: marked, draft }),
              pullPostResponseSchema,
            );
            return {
              number: pull.number,
              url: pull.html_url,
              nodeId: pull.node_id,
              state: 'open',
              created: true,
            };
          },
        );
      },

      edit: (id, args, policy) => {
        const given = options(args, 'pr.edit');
        const settings = helpers.policy(policy);
        const number = positiveInteger(given['number'], 'github pr.edit number');
        const expectHead = fullSha(given['expectHead'], 'github pr.edit expectHead');
        const title = optionalText(given['title'], 'github pr.edit title');
        const body = optionalText(given['body'], 'github pr.edit body');
        const base =
          given['base'] === undefined ? null : branch(given['base'], 'github pr.edit base');
        if (title === null && body === null && base === null)
          throw new Error('github pr.edit needs at least one of title, body and base.');
        if (body !== null) checkBodyLength(body, 'github pr.edit body');
        return step(
          'pr.edit',
          id,
          { number, expectHead, title, body, base },
          prEditResultSchema,
          settings,
          async (gh) => {
            const pull = await gh.read(pullReadArgv(repo, number), pullResponseSchema);
            const head = pull.head.sha;
            if (pullState(pull) !== 'open')
              return { number, edited: false, reason: 'closed', head, changed: [] };
            if (head !== expectHead)
              return { number, edited: false, reason: 'head-moved', head, changed: [] };
            // Only the fields that differ: nothing differs after a committed PATCH, so a retry
            // sends none.
            const { changed, patch } = editChanges(pull, { title, body, base });
            if (changed.length > 0)
              await gh.write(
                restWrite(repo, 'PATCH', `pulls/${String(number)}`, patch),
                pullPatchResponseSchema,
              );
            return { number, edited: changed.length > 0, reason: null, head, changed };
          },
        );
      },

      close: (id, args, policy) => {
        const given = options(args, 'pr.close');
        const settings = helpers.policy(policy);
        const number = positiveInteger(given['number'], 'github pr.close number');
        const comment = optionalText(given['comment'], 'github pr.close comment');
        if (comment !== null) checkBodyLength(comment, 'github pr.close comment');
        return step(
          'pr.close',
          id,
          { number, comment },
          prCloseResultSchema,
          settings,
          async (gh) => {
            const state = pullState(await gh.read(pullReadArgv(repo, number), pullResponseSchema));
            if (state !== 'open') return { number, state, acted: false, comment: null };
            // The comment goes first, as for issue.close.
            const posted = comment === null ? null : await reconcileComment(gh, number, comment);
            const after = pullState(
              await gh.write(
                restWrite(repo, 'PATCH', `pulls/${String(number)}`, { state: 'closed' }),
                pullCloseResponseSchema,
              ),
            );
            if (after === 'open')
              throw notYet(
                `github pr.close ${id}: GitHub still reports pull request #${String(number)} open after the PATCH; a retry reads it again.`,
              );
            // Merged between the read and the PATCH, which then changed nothing.
            return { number, state: after, acted: after === 'closed', comment: posted };
          },
        );
      },

      merge: ((id: string, args: unknown, policy: unknown) => {
        const given = options(args, 'pr.merge');
        const settings = helpers.policy(policy);
        const number = positiveInteger(given['number'], 'github pr.merge number');
        const sha = fullSha(given['sha'], 'github pr.merge sha');
        const method = choice(given['method'] ?? 'squash', mergeMethods, 'github pr.merge method');
        const base =
          given['base'] === undefined ? null : branch(given['base'], 'github pr.merge base');
        const guards = mergeGuards(given['guards']);
        return step<GithubGuardedPrMergeResult>(
          'pr.merge',
          id,
          // A merge without guards keeps the input and schema, and so the identity, it had before.
          {
            number,
            sha,
            method,
            ...(base === null ? {} : { base }),
            ...(guards === null ? {} : { guards }),
          },
          guards === null ? prMergeResultSchema : guardedPrMergeResultSchema,
          settings,
          async (gh) => {
            const read = () => gh.read(pullReadArgv(repo, number), pullResponseSchema);
            /** A decision that needs no PUT, from a read. */
            const settled = (
              pull: PullResponse,
              decision: Exclude<MergeFailure, 'unknown'>,
              message: string | null,
            ): GithubPrMergeResult => {
              if (decision === 'merged')
                return {
                  merged: true,
                  number,
                  mergeCommit: pull.merge_commit_sha,
                  head: sha,
                  acted: false,
                };
              if (decision === 'merged-elsewhere')
                throw new Error(
                  `github pr.merge ${id}: pull request #${String(number)} is merged at head ${pull.head.sha}, not ${sha}.`,
                );
              return { merged: false, number, reason: decision, head: pull.head.sha, message };
            };
            const before = await read();
            // Every attempt reads the base again, so a retry cannot merge a pull request that was
            // retargeted after an earlier attempt failed.
            const precheck = mergePrecheck(before, sha, base);
            if (precheck !== 'put') return settled(before, precheck, null);
            const refused =
              guards === null ? null : await refusedGuard(gh, { number, sha }, guards);
            if (refused !== null) return refused;
            // gh exits 1 on an HTTP error and prints GitHub's error body.
            const response = await gh.json(
              mergeArgv(repo, number, method, sha),
              mergeResponseSchema,
              [0, 1],
            );
            if (!('merged' in response) && stackedRefusal(response)) {
              // A pull request in a native stack merges only asynchronously (#747), and takes the open
              // ones below it along, whose heads nobody pinned: merge only the lowest open one. That
              // is the one that targets the stack's own base, since each of the others targets the
              // branch below it. A landed pull request keeps its place, so `position` does not say.
              const stacked = await gh.read(
                stackedPullReadArgv(repo, number),
                stackedPullResponseSchema,
              );
              const again = mergePrecheck(stacked, sha, base);
              if (again !== 'put') return settled(stacked, again, null);
              const stackBase = stacked.stack?.base.ref;
              if (stackBase === undefined)
                throw notYet(
                  `github pr.merge ${id}: GitHub asked for an asynchronous merge of #${String(number)} but reports no stack for it; a retry asks again.`,
                );
              if (stacked.base.ref !== stackBase)
                return {
                  merged: false,
                  number,
                  reason: 'not-mergeable',
                  head: sha,
                  message: `#${String(number)} targets ${stacked.base.ref}, not ${stackBase}, the base of its stack: merging it would also merge the open pull requests below it. Merge those first.`,
                };
              let result = await gh.json(
                mergeAsyncArgv(repo, number, method, sha),
                asyncMergeResponseSchema,
                [0, 1],
              );
              const uuid = result.details?.uuid ?? null;
              // 409: a request for this pull request is already pending (a retry's); poll it.
              if (String(result.status ?? '') === '409' && uuid !== null)
                result = { ...result, status: 'pending' };
              if (result.status === 'pending' && uuid !== null)
                result =
                  (
                    await confirm(
                      () =>
                        gh.read(mergeAsyncResultArgv(repo, number, uuid), asyncMergeResponseSchema),
                      (polled) => polled.status !== 'pending',
                      { ...gh.bounds, attempts: ASYNC_MERGE_POLLS, delayMs: ASYNC_MERGE_DELAY_MS },
                    )
                  ).last ?? result;
              if (result.status === 'pending')
                throw notYet(
                  `github pr.merge ${id}: GitHub's asynchronous merge of #${String(number)} (${String(uuid)}) is still pending; a retry finds the merge.`,
                );
              if (result.status === 'merged') {
                const seen = await confirm(read, (pull) => pull.merged, gh.bounds);
                if (!seen.done || seen.last === undefined)
                  throw notYet(
                    `github pr.merge ${id}: GitHub merged #${String(number)} asynchronously but it did not report merged after ${String(gh.bounds.attempts)} reads; a retry finds the merge.`,
                  );
                if (seen.last.head.sha !== sha) return settled(seen.last, 'merged-elsewhere', null);
                const mergeCommit = seen.last.merge_commit_sha;
                return { merged: true, number, mergeCommit, head: sha, acted: true };
              }
              const reread = await read();
              const outcome = mergePrecheck(reread, sha, base);
              if (outcome !== 'put') return settled(reread, outcome, null);
              const why =
                `${String(result.status ?? 'no status')}: ${result.details?.message ?? result.message ?? ''}`.trim();
              // Only GitHub's own verdicts settle the step; an HTTP error or an unknown answer
              // throws, so a retry or a resume can ask again instead of replaying a refusal.
              if (result.status !== 'failed' && result.status !== 'enqueued')
                throw unaccepted(
                  `github pr.merge ${id}: GitHub did not accept the asynchronous merge of #${String(number)} (${why})${retryCanHelp(result.status) ? '; a retry asks again' : ''}.`,
                  result.status,
                );
              return {
                merged: false,
                number,
                reason: 'not-mergeable',
                head: reread.head.sha,
                message: `GitHub's asynchronous merge ended ${why}`,
              };
            }
            if ('merged' in response) {
              // Merged now: wait until the pull request says so, so a following read never sees it
              // open.
              const seen = await confirm(read, (pull) => pull.merged, gh.bounds);
              if (!seen.done)
                throw notYet(
                  `github pr.merge ${id}: GitHub merged #${String(number)} but it did not report merged after ${String(gh.bounds.attempts)} reads; a retry finds the merge.`,
                );
              return { merged: true, number, mergeCommit: response.sha, head: sha, acted: true };
            }
            const after = await read();
            const failure = mergeFailure(response, after, sha, base);
            if (failure === 'unknown')
              throw unaccepted(
                `github pr.merge ${id}: GitHub refused to merge #${String(number)}${httpStatus(response)}: ${response.message}`,
                response.status,
              );
            return settled(after, failure, failure === 'merged' ? null : response.message);
          },
        );
      }) as GithubWriteOps['pr']['merge'],
    },

    checks: {
      rerunFailed: (id, args, policy) => {
        const given = options(args, 'checks.rerunFailed');
        const settings = helpers.policy(policy);
        const sha = fullSha(given['sha'], 'github checks.rerunFailed sha');
        const attempt =
          given['attempt'] === undefined
            ? 1
            : positiveInteger(given['attempt'], 'github checks.rerunFailed attempt');
        const attempts = runAttempts(given['attempts'], 'checks.rerunFailed');
        return step(
          'checks.rerunFailed',
          id,
          { sha, attempt, attempts: attempts.record },
          rerunFailedResultSchema,
          settings,
          async (gh) => {
            const list = async () =>
              uniqueRuns(await gh.read(runsListArgv(repo, sha), runsListResponseSchema));
            const selection = rerunSelection(await list(), attempt, attempts.map);
            const rerun = selection.rerun.map(runRefOf);
            // GitHub answers 201 with no body, so a plain exec.
            for (const run of rerun) await gh.run(rerunArgv(repo, run.id));
            // Best effort: a following waitChecks should not read the failure just rerun.
            const confirmed =
              rerun.length === 0 ||
              (await confirm(list, (runs) => rerunConfirmed(runs, rerun), gh.bounds)).done;
            return { rerun, skipped: selection.skipped.map(runRefOf), confirmed };
          },
        );
      },
    },
  };
}
