// Edits of an epic body's checklist through quiet-choir/github: read the body, edit it with the pure
// rules of lib/checklist.ts, and write it back only if nobody edited it meanwhile.
import type { WorkflowContext } from 'quiet-choir';
import { epicFencedLines, github, parseGithubRepo } from 'quiet-choir/github';
import { insertAfter, tickBody, type FenceMask } from './checklist.js';

const policy = { retry: { maxAttempts: 3, on: ['process', 'timeout'] as const } };
/** Reads of the body before giving up on one that someone keeps editing. */
const ROUNDS = 5;

/** The epic whose body is edited; `repo` is `OWNER/REPO` or `HOST/OWNER/REPO`. */
interface Epic {
  readonly repo: string;
  readonly epic: number;
}

/**
 * What an edit did: `edited`, `unchanged` (the body already says so, or has no line to tick), or
 * `contended` (someone else edited it after each of the reads; nothing was written).
 */
export type ChecklistEdit = 'edited' | 'unchanged' | 'contended';

/**
 * Read the body and write `edit` of it, reading again when someone edited it between the two.
 * `contended` is returned, not thrown: the completed reads would replay on a resume and fail it the
 * same way each time.
 */
async function editChecklist(
  ctx: WorkflowContext,
  id: string,
  { repo, epic }: Epic,
  edit: (body: string, repository: string, fenceMask: FenceMask) => string | null,
): Promise<ChecklistEdit> {
  const { issue } = github(ctx, { repo });
  const repository = parseGithubRepo(repo).nameWithOwner;
  for (let round = 1; round <= ROUNDS; round++) {
    const read = await issue.view(`${id}/read/${String(round)}`, { number: epic }, policy);
    const body = edit(read.body, repository, epicFencedLines);
    if (body === null) return 'unchanged';
    const args = { number: epic, body, expectBody: read.body };
    const written = await issue.edit(`${id}/edit/${String(round)}`, args, policy);
    if (written.reason === null) return 'edited';
  }
  return 'contended';
}

/** Tick `- [ ] #ticket` in the epic's checklist; a ticked or unlisted ticket changes nothing. */
export function tick(
  ctx: WorkflowContext,
  id: string,
  input: Epic & { readonly ticket: number },
): Promise<ChecklistEdit> {
  return editChecklist(ctx, id, input, (body, repository, fenceMask) =>
    tickBody(body, input.ticket, repository, fenceMask),
  );
}

/**
 * Insert `- [ ] #n title` lines for `entries` right after `#parent`'s line, or at the end of the
 * checklist when `parent` is null, skipping listed ones.
 */
export function insertChecklist(
  ctx: WorkflowContext,
  id: string,
  input: Epic & {
    readonly parent: number | null;
    readonly entries: readonly { readonly number: number; readonly title: string }[];
  },
): Promise<ChecklistEdit> {
  return editChecklist(ctx, id, input, (body, repository, fenceMask) =>
    insertAfter(body, input.parent, input.entries, repository, fenceMask),
  );
}
