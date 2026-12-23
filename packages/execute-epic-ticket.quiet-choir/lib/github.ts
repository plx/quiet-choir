// Mechanics that quiet-choir/github does not offer, as versioned steps: an issue read over raw
// `gh api` that answers a 404 with null, and the local ledger, which appends a line only once.
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z, type WorkflowContext } from 'quiet-choir';
import { parseGithubRepo } from 'quiet-choir/github';
import { run } from '../../merge-down.quiet-choir/lib/git.js';

const write = { retry: { maxAttempts: 3, on: ['process', 'timeout'] as const } };

/**
 * `gh api` argv builder for `repo` (`OWNER/REPO` or `HOST/OWNER/REPO`): `slug` is the REST path
 * `repos/OWNER/REPO` without the host, and `api` puts `--hostname HOST` after `api` for a
 * host-qualified repository, as merge-down's land step does.
 */
function repoApi(repo: string): {
  slug: string;
  api: (...rest: string[]) => [string, ...string[]];
} {
  const parsed = parseGithubRepo(repo);
  return {
    slug: `repos/${parsed.nameWithOwner}`,
    api: (...rest) => [
      'gh',
      'api',
      ...(parsed.host === null ? [] : ['--hostname', parsed.host]),
      ...rest,
    ],
  };
}

/** Whether a failed `gh api` call was a 404. */
const notFound = (result: { stdout: string; stderr: string }): boolean =>
  /HTTP 404|Not Found/i.test(result.stderr + result.stdout);

/** An issue's number, title and uppercased state; a pull request is not an issue. */
export const IssueState = z.object({
  number: z.int(),
  title: z.string(),
  state: z.enum(['OPEN', 'CLOSED']),
});
export type IssueState = z.output<typeof IssueState>;

/** An issue's state, or null when the number does not exist (a 404) or is a pull request. */
export function issueState(
  ctx: WorkflowContext,
  id: string,
  input: { readonly repo: string; readonly number: number },
): Promise<IssueState | null> {
  return ctx.step(id, {
    identity: 'version',
    version: 'epic-ticket.issue-state/1',
    input: { ...input },
    schema: IssueState.nullable(),
    ...write,
    async run(context) {
      const { slug, api } = repoApi(input.repo);
      const path = `${slug}/issues/${String(input.number)}`;
      const read = await run(context, api(path, '--jq', '{number,title,state,pull_request}'));
      if (read.code !== 0) {
        if (notFound(read)) return null;
        throw new Error(`gh api ${path}: ${read.stderr.trim()}`);
      }
      const issue = z
        .object({
          number: z.int(),
          title: z.string(),
          state: z.string(),
          pull_request: z.unknown().optional(),
        })
        .parse(JSON.parse(read.stdout));
      if (issue.pull_request !== undefined && issue.pull_request !== null) return null;
      return IssueState.parse({ ...issue, state: issue.state.toUpperCase() });
    },
  });
}

/** Append `line` to the ledger file unless an identical line is already there. */
export function appendLedger(
  ctx: WorkflowContext,
  id: string,
  input: { readonly file: string; readonly line: string },
): Promise<{ appended: boolean; lines: number }> {
  return ctx.step(id, {
    identity: 'version',
    version: 'epic-ticket.ledger/1',
    input: { ...input },
    schema: z.object({ appended: z.boolean(), lines: z.int() }),
    async run() {
      const lines = existsSync(input.file)
        ? (await readFile(input.file, 'utf8')).split('\n').filter(Boolean)
        : [];
      if (lines.includes(input.line)) return { appended: false, lines: lines.length };
      await mkdir(dirname(input.file), { recursive: true });
      await appendFile(input.file, `${input.line}\n`);
      return { appended: true, lines: lines.length + 1 };
    },
  });
}
