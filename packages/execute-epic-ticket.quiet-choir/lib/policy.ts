// Pure decision rules of execute-epic-ticket, ported from the native script and its helper CLI.
// Nothing here imports quiet-choir or touches I/O, so test/execute-epic-ticket-package.test.ts
// checks it directly. The types below are the structural parts of quiet-choir/github's epic
// snapshot and nextTicket result that these rules read.
import { createHash } from 'node:crypto';
import { insertAfter, REF, tickBody } from '../../merge-down.quiet-choir/lib/checklist.js';
import { plain } from '../../merge-down.quiet-choir/lib/policy.js';

export { insertAfter, plain, tickBody };

/** Labels that hold a ticket back, as natively. */
export const HOLD_LABELS = ['blocked', 'needs-decision', 'on-hold'] as const;

/** The label a needs-decision question gets, and a decision removes. */
export const DECISION_LABEL = 'needs-decision';

/** The decision label as the workflow creates it in a repository that lacks it. */
export const DECISION_LABEL_DEFINITION = {
  name: DECISION_LABEL,
  color: 'BFD4F2',
  description: 'Set by the execute-epic-ticket workflow',
} as const;

/**
 * The labels that hold a ticket: input `holdLabels` (#739), else the defaults. The decision label
 * always holds, because the workflow itself sets it when it asks a question: a list without it would
 * let the next run plan the ticket, and ask, again.
 */
export function holdLabels(configured?: readonly string[]): string[] {
  return [...new Set([...(configured ?? HOLD_LABELS), DECISION_LABEL])];
}

/** An item of an epic snapshot, as these rules read it. */
export interface EpicItem {
  readonly number: number;
  /** The item's `OWNER/REPO`, which can differ from the epic's. */
  readonly repository: string;
  readonly title: string;
  readonly state: string;
  readonly labels: readonly string[];
  readonly checked: boolean | null;
  readonly dependsOn: readonly number[];
  readonly blockedBy: readonly { readonly number: number; readonly state: string }[];
  readonly pullRequests: readonly {
    readonly number: number;
    readonly state: string;
    readonly url?: string;
  }[];
  readonly split: readonly number[] | null;
}

/**
 * The items that are issues of `repository` (the snapshot's `OWNER/REPO`, compared without case):
 * a sub-issue of another repository can share a number with a ticket here, and `candidates` and the
 * linked-pull-request lookup find an item by number alone.
 */
export function homeItems<T extends Pick<EpicItem, 'repository'>>(
  items: readonly T[],
  repository: string,
): T[] {
  return items.filter((i) => i.repository.toLowerCase() === repository.toLowerCase());
}

/**
 * Whether `url` is a pull request of `repo` (`OWNER/REPO`, or `HOST/OWNER/REPO`): a closing
 * reference can link an item to another repository's pull request, whose number means nothing here.
 */
export function isRepoPull(url: string, repo: string): boolean {
  const parts = repo.split('/');
  const host = parts.length > 2 ? parts[0] : 'github.com';
  const prefix = `https://${String(host)}/${parts.slice(-2).join('/')}/pull/`;
  return url.toLowerCase().startsWith(prefix.toLowerCase());
}

/**
 * The open pull request numbered `pr` that an item links: one of `repo` when there is one (a
 * closed or foreign pull request of the same number can be listed first), else the first open one,
 * so the caller can still name the other repository's URL.
 */
export function linkedPull<P extends EpicItem['pullRequests'][number]>(
  item: { readonly pullRequests: readonly P[] },
  pr: number,
  repo: string,
): P | undefined {
  const open = item.pullRequests.filter((p) => p.number === pr && p.state === 'OPEN');
  return open.find((p) => p.url !== undefined && isRepoPull(p.url, repo)) ?? open[0];
}

/** The pick of `nextTicket`; only a ticket the run names can be held, waiting or split. */
export interface TicketPick {
  readonly number: number;
  readonly title: string;
  readonly status: Exclude<CandidateStatus, 'closed'>;
  readonly pullRequests: readonly number[];
  readonly openSlices: readonly number[];
  readonly waitingOn?: readonly number[];
}

/** An open item `nextTicket` skipped. */
export interface Skip {
  readonly number: number;
  readonly title: string;
  readonly reason: string;
  readonly waitingOn?: readonly number[];
  readonly openSlices?: readonly number[];
  readonly pullRequests?: readonly number[];
}

/** What `nextTicket` decided; `preferred` is there when the run names a ticket. */
export interface Selection {
  readonly pick: TicketPick | null;
  readonly preferred?: 'open' | 'closed' | 'absent';
  readonly skipped: readonly Skip[];
  readonly done: boolean;
}

/** A candidate's status: the selector's, or `closed` for a named ticket that is already closed. */
export type CandidateStatus =
  'ready' | 'in-flight' | 'close-split' | 'split' | 'held' | 'waiting' | 'closed';

/** A ticket this run may work on, with what its dispatch reads. */
export interface Candidate {
  readonly number: number;
  readonly title: string;
  readonly status: CandidateStatus;
  readonly labels: readonly string[];
  /** Open or unknown dependencies (for `waiting`). */
  readonly waitingOn: readonly number[];
  /** Open slices (for `split`). */
  readonly openSlices: readonly number[];
  /** Every slice (for `close-split`). */
  readonly split: readonly number[];
  /** The first open linked pull request (for `in-flight`). */
  readonly pr: number | null;
}

function candidate(
  entry: Pick<Skip, 'number' | 'title' | 'waitingOn' | 'openSlices' | 'pullRequests'>,
  status: CandidateStatus,
  items: readonly EpicItem[],
): Candidate {
  const item = items.find((i) => i.number === entry.number);
  return {
    number: entry.number,
    title: entry.title,
    status,
    labels: item?.labels ?? [],
    waitingOn: entry.waitingOn ?? [],
    openSlices: entry.openSlices ?? [],
    split: item?.split ?? [],
    pr: entry.pullRequests?.[0] ?? null,
  };
}

/**
 * The candidates for this run: the selector's pick, then later ready tickets in epic order (tried
 * only when an earlier one turns out to be blocked by a dependency nobody had declared), at most
 * `maxCandidates`. When the run names `ticket`, only that one, with its own status or `closed`; none
 * when the epic does not have it, which the workflow blocks at survey.
 */
export function candidates(
  selection: Selection,
  items: readonly EpicItem[],
  ticket: number | null,
  maxCandidates: number,
): Candidate[] {
  const { pick, preferred } = selection;
  if (preferred === 'closed')
    return items
      .filter((i) => i.number === ticket)
      .map(({ number, title }) => candidate({ number, title }, 'closed', items));
  if (pick === null) return [];
  const first = candidate(pick, pick.status, items);
  if (preferred !== undefined) return [first];
  const ready = selection.skipped
    .filter((s) => s.reason === 'ready')
    .map((s) => candidate(s, 'ready', items));
  return [first, ...ready].slice(0, Math.max(1, maxCandidates));
}

/**
 * Whether a held candidate stays held: it does unless it waits on a maintainer decision (the
 * `needs-decision` label) and the run brings one.
 */
export function stillHeld(
  c: Pick<Candidate, 'status' | 'labels'>,
  decision: string | null,
): boolean {
  return c.status === 'held' && !(c.labels.includes(DECISION_LABEL) && decision !== null);
}

/** Item counts of a survey, in the native shape. */
export interface SurveyCounts {
  readonly total: number;
  readonly open: number;
  readonly closed: number;
  readonly ready: number;
  readonly inFlight: number;
  readonly waiting: number;
  readonly held: number;
  readonly split: number;
}

/** Count the epic's items by state and status. */
export function counts(items: readonly EpicItem[], selection: Selection): SurveyCounts {
  const statuses = [
    ...(selection.pick ? [selection.pick.status as string] : []),
    ...selection.skipped.map((s) => s.reason),
  ];
  const by = (...names: string[]): number => statuses.filter((s) => names.includes(s)).length;
  const open = items.filter((i) => i.state === 'OPEN').length;
  return {
    total: items.length,
    open,
    closed: items.length - open,
    ready: by('ready'),
    inFlight: by('in-flight'),
    waiting: by('waiting'),
    held: by('held'),
    split: by('split', 'close-split'),
  };
}

const refs = (numbers: readonly number[]): string => numbers.map((n) => `#${String(n)}`).join(', ');

/** The native `stalled` headline: every open item with its status and open dependencies. */
export function waitingHeadline(epic: number, selection: Selection): string {
  const listed = selection.skipped.map(
    (s) =>
      `#${String(s.number)} ${s.reason}${s.waitingOn?.length ? ` on ${refs(s.waitingOn)}` : ''}`,
  );
  return `Nothing in #${String(epic)} is ready: ${listed.join('; ')}.`;
}

/** Each item's status for the epic table: the selector's, or `closed`. */
export function itemStatuses(selection: Selection): Map<number, string> {
  const statuses = new Map<number, string>();
  if (selection.pick) statuses.set(selection.pick.number, selection.pick.status);
  for (const s of selection.skipped) if (!statuses.has(s.number)) statuses.set(s.number, s.reason);
  return statuses;
}

/** Branch-name slug, the native algorithm: lowercase, non-alphanumeric runs to "-", at most `max` characters, cut at a dash. */
export function slugify(title: string, max = 40): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length <= max) return s || 'issue';
  if (s[max] === '-') return s.slice(0, max);
  const cut = s.slice(0, max);
  const dash = cut.lastIndexOf('-');
  return dash > 0 ? cut.slice(0, dash) : cut;
}

/** The ticket's branch prefix: every branch of epic E is `epic-E/<N>-<slug>`, by either tool. */
export function branchPrefix(epic: number): string {
  return `epic-${String(epic)}`;
}

/**
 * The head-branch prefix the ticket number follows: input `branchPrefix` (#739), else `epic-E/`.
 */
export function ticketPrefix(epic: number, configured?: string): string {
  return configured ?? `${branchPrefix(epic)}/`;
}

/**
 * The branch a new ticket gets: `epic-E/N-<slug of its title>`, as the native helper names it, or
 * `<prefix>N-<slug>` with a configured prefix (#739).
 */
export function branchName(epic: number, number: number, title: string, prefix?: string): string {
  return `${ticketPrefix(epic, prefix)}${String(number)}-${slugify(title)}`;
}

/** Which implementer slot a plan gets: the override, else the surgeon for subtle or large work. */
export function implementerSlot(
  plan: { readonly complexity: string; readonly size: string },
  override: 'auto' | 'mechanic' | 'surgeon',
): 'mechanic' | 'surgeon' {
  if (override !== 'auto') return override;
  return plan.complexity === 'subtle' || plan.size === 'large' ? 'surgeon' : 'mechanic';
}

/**
 * Criterion statuses that let a ticket publish. `verify-on-pr` is done locally but checkable only
 * once the PR exists (CI timings, alerts), and `deviation` is met in substance: the landing review
 * judges both.
 */
export const SETTLED: ReadonlySet<string> = new Set(['done', 'verify-on-pr', 'deviation']);

/** One criterion of an implementer's report. */
export interface CriterionReport {
  readonly id: string;
  readonly status: string;
  readonly commit: string;
  readonly evidence: string;
}

/** The plan's criteria that the report leaves unsettled: unreported, partial or not done. */
export function unsettled(
  ids: readonly string[],
  criteria: readonly CriterionReport[],
): { id: string; status: string; evidence: string }[] {
  return ids.flatMap((id) => {
    const found = criteria.find((c) => c.id === id);
    if (found === undefined) return [{ id, status: 'not reported', evidence: '' }];
    return SETTLED.has(found.status)
      ? []
      : [{ id, status: found.status, evidence: found.evidence }];
  });
}

/**
 * The commits a report names, unique, commit-shaped only: a criterion already met on main has no
 * commit of its own, and implementers sometimes say so in the field ("already on main (#138)").
 */
export function shaCommits(criteria: readonly CriterionReport[]): string[] {
  return [
    ...new Set(
      criteria.map((c) => c.commit.trim()).filter((commit) => /^[0-9a-f]{7,40}$/i.test(commit)),
    ),
  ];
}

/**
 * The PR body with `section` (the rendered FollowupsSection: the filed follow-ups) placed before
 * `footer` (the PR writer ran beside the filing, so it could not list them), or appended when the
 * body does not contain the footer. An empty section leaves the body as it is.
 */
export function withFollowups(body: string, followups: string, footer: string): string {
  const section = followups.trim();
  if (!section) return body;
  const end = footer.trim();
  const at = end ? body.lastIndexOf(end) : -1;
  return at >= 0
    ? `${body.slice(0, at).trimEnd()}\n\n${section}\n\n${body.slice(at)}`
    : `${body.trimEnd()}\n\n${section}`;
}

// The native helper's closing forms: a closing keyword, then an issue reference (REF, below: bare
// #12 or qualified owner/name#12) or a full issue URL, which GitHub also honours. Groups of
// `closingRe`: 1 keyword, 2 separator, 3-4 qualifier and number of a #ref, 5-6 repository and
// number of an issue URL.
const URL_REF = String.raw`https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\b`;
const CLOSING = String.raw`\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b`;
const closingRe = (): RegExp =>
  new RegExp(String.raw`${CLOSING}(:?\s+)(?:${REF.source}|${URL_REF})`, 'gi');
const isOwn = (qualifier: string | undefined, repo: string): boolean =>
  !qualifier || qualifier.toLowerCase() === repo.toLowerCase();

/** Whether a `closingRe` match closes `issue` of `repo`. */
function closesOwn(m: readonly (string | undefined)[], repo: string, issue: number): boolean {
  const [qualifier, number] = m[4] !== undefined ? [m[3], m[4]] : [m[5], m[6]];
  return isOwn(qualifier, repo) && Number(number) === issue;
}

/**
 * Make a PR body close exactly `issue` of `repo`, as the native `normalizePrBody` did: a closing
 * keyword aimed at anything else (another `#N`, `owner/repo#N` or an issue URL, here or elsewhere)
 * becomes `Refs` with the rest of the reference kept (GitHub would close it on merge),
 * `Closes #issue.` is appended unless one of the three forms already closes it, and
 * `Part of #epic.` when the epic is not mentioned.
 */
export function prBody(body: string, issue: number, epic: number, repo: string): string {
  const rewritten = body.replace(closingRe(), (...m: (string | undefined)[]) => {
    const [match = '', keyword = '', gap = ''] = m;
    return closesOwn(m, repo, issue)
      ? match
      : `Refs${gap}${match.slice(keyword.length + gap.length)}`;
  });
  const closes = [...rewritten.matchAll(closingRe())].some((m) => closesOwn(m, repo, issue));
  const closing = closes ? rewritten : `${rewritten.trimEnd()}\n\nCloses #${String(issue)}.\n`;
  const mentions = [...closing.matchAll(REF)].some(
    (m) => isOwn(m[1], repo) && Number(m[2]) === epic,
  );
  return mentions ? closing : `${closing.trimEnd()}\n\nPart of #${String(epic)}.\n`;
}

/**
 * The `issue.create` key of what a run files, so that a run started again under a new run ID finds
 * it: a slice of or follow-up to a ticket by the ticket and its exact title, and the follow-up epic,
 * which the runs of several epics share, by its title alone. Not by position: a rerun's scribe can
 * write other slices, or the same ones in another order.
 */
export function filingKey(
  item:
    | { readonly kind: 'slice' | 'followup'; readonly epic: number; readonly ticket: number }
    | { readonly kind: 'followup-epic' },
  title: string,
): string {
  const of = 'ticket' in item ? `/${String(item.epic)}/${String(item.ticket)}` : '';
  const hash = createHash('sha256').update(title).digest('hex').slice(0, 16);
  return `execute-epic-ticket/${item.kind}${of}/${hash}`;
}

/** A slice body that depends on the slice filed before it, as the native helper wrote it. */
export function withDependency(body: string, previous: number | undefined): string {
  return previous === undefined ? body : `${body.trim()}\n\nDepends on #${String(previous)}.`;
}

/** The line the workflow appends to every follow-up issue it files. */
export function followupFooter(epic: number, ticket: number): string {
  return `\n\n_Part of #${String(epic)}. Found while implementing #${String(ticket)}._\n`;
}

/** How an obsolete ticket closes: completed when it is already done, else not planned. */
export function closeReason(kind: string): 'completed' | 'not_planned' {
  return kind === 'already-done' ? 'completed' : 'not_planned';
}

/** The first sentence of a rationale, for a headline. */
export function firstSentence(text: string): string {
  return (text.split('. ')[0] ?? '').trim().replace(/\.$/, '');
}

// ── Landing ──────────────────────────────────────────────────────────────────────────────────

/** What the landing review is told, beyond the run's standing notes. */
export interface LandingFacts {
  readonly standingNotes: readonly string[];
  readonly ticket: number;
  readonly epic: number;
  /** What the ticket's plan said, or null for a ticket this run did not plan. */
  readonly plan: { readonly approach: string; readonly outOfScope: readonly string[] } | null;
  readonly verifyOnPr: readonly { readonly id: string; readonly check: string }[];
  readonly deviations: readonly { readonly id: string; readonly reason: string }[];
}

/**
 * The merge-down child's standing notes: the run's own, then the native landing notes, each one
 * line: what the PR implements, the plan's approach and scope, the verify-on-pr checks and the
 * deviations to judge (each only when there are any). The plan is quoted, not named by its path: the
 * child's agents cannot read this run's state directory.
 */
export function landingNotes(facts: LandingFacts): string[] {
  const oneLine = (text: string): string => text.replace(/\s*\r?\n\s*/g, ' ').trim();
  return [
    ...facts.standingNotes,
    `This PR implements #${String(facts.ticket)} of epic #${String(facts.epic)} and was written by the execute-epic-ticket workflow. Judge it against the ticket's acceptance criteria; work the epic's other tickets own is out of scope (see the epic's checklist).`,
    ...(facts.plan === null
      ? []
      : [
          `Background, not a decision: the plan's approach was "${oneLine(facts.plan.approach)}"${facts.plan.outOfScope.length ? `, and it left out ${facts.plan.outOfScope.map((s) => `"${oneLine(s)}"`).join(', ')}` : ''}. An unmet acceptance criterion stays unmet whatever the plan says.`,
        ]),
    ...(facts.verifyOnPr.length
      ? [
          `These acceptance criteria could only be checked once the PR existed; CI has run on it, so check each one now (e.g. \`gh run view\` timings, code-scanning alerts) and treat an unmet one as a fix: ${facts.verifyOnPr.map((c) => `[${c.id}] ${oneLine(c.check)}`).join(' ')}`,
        ]
      : []),
    ...(facts.deviations.length
      ? [
          `The implementer reported these acceptance criteria as deliberate deviations (met in substance, literal target out of this ticket's scope). Judge each one: accept it and record it in the issue summary, or treat it as a fix if the deviation is not justified: ${facts.deviations.map((c) => `[${c.id}] ${oneLine(c.reason)}`).join(' ')}`,
        ]
      : []),
  ];
}

/** One line of the epic's ledger: what landed, as natively, with the time it was recorded. */
export function ledgerLine(entry: {
  readonly ticket: number;
  readonly title: string;
  readonly pr: number;
  readonly mergeCommit: string | null;
  readonly implementer: string | null;
  readonly landing: { readonly threads: number; readonly fixes: number };
  readonly followups: readonly number[];
  readonly at: string;
}): string {
  return JSON.stringify({
    ticket: entry.ticket,
    title: entry.title,
    pr: entry.pr,
    mergeCommit: entry.mergeCommit,
    implementer: entry.implementer,
    landing: entry.landing,
    followups: entry.followups,
    at: entry.at,
  });
}
