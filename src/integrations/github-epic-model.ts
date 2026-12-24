/**
 * Pure parts of the `quiet-choir/github` epic snapshot and next-ticket selector
 * ([ADR 0048](../../docs/decisions/0048-epic-snapshot-and-next-ticket-selector.md)): the queries, their
 * response schemas with the completeness checks, the text parsers (checklist, dependencies, split
 * markers), the mapper to a compact snapshot, and the selector `nextTicket`. No I/O, clock or
 * process access; an ESLint block enforces it.
 *
 * The rules follow the burn-down survey this selector was written for: the epic body's checklist
 * orders the items, "Depends on #N" lines and GitHub's blocked-by relations hold an item back, hold
 * labels park it, a split marker posted by the viewer replaces it with its slices, and work that is
 * already under way is finished before new work starts.
 */
import { z } from '../index.js';
import {
  compact,
  connection,
  count,
  graphqlArgv,
  incomplete,
  INCOMPLETE_COLLECTION_PARAM,
  issueNumber,
  positiveInteger,
  type GithubReadSpec,
  type GithubRepo,
  type RawConnection,
} from './github-model.js';

// ---------------------------------------------------------------------------------------------
// Query

/** What the snapshot and `epic.items` read of one item, on a GraphQL `Issue`. */
const itemFields = `
          number title state stateReason url body
          repository { nameWithOwner }
          labels(first: 100) { pageInfo { hasNextPage } nodes { name } }
          assignees(first: 100) { pageInfo { hasNextPage } nodes { login } }
          blockedBy(first: 100) {
            pageInfo { hasNextPage }
            nodes { number state repository { nameWithOwner } }
          }
          closedByPullRequestsReferences(first: 100, includeClosedPrs: true) {
            pageInfo { hasNextPage }
            nodes { number state isDraft url headRefName }
          }
          comments(first: 100) { pageInfo { hasNextPage } nodes { author { login } body } }`;

/** The snapshot query; `openPullRequests` is a selection added to the `repository` object. */
const epicSnapshotQuery = (openPullRequests: string): string =>
  compact(`
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number title state url body
      subIssuesSummary { total completed }
      subIssues(first: 100) {
        pageInfo { hasNextPage }
        nodes {${itemFields}
        }
      }
    }${openPullRequests}
  }
}`);

/** The repository's first 100 open pull requests, read for their head branch and origin. */
const openPullRequestFields = `pullRequests(states: OPEN, first: 100) {
    pageInfo { hasNextPage }
    nodes { number state isDraft url headRefName isCrossRepository }
  }`;

/**
 * One epic with up to 100 sub-issues and, for each, up to 100 labels, assignees, blocked-by
 * relations, linked pull requests and comments. One page of each; the schema fails the read when
 * any of them reports more. @internal
 */
export const EPIC_SNAPSHOT_QUERY: string = epicSnapshotQuery('');

/**
 * The snapshot query with `headRefPrefix` (#357): the same text plus the repository's first 100 open
 * pull requests, read for their head branch and whether they come from a fork. One page; the schema
 * fails the read when it reports more. @internal
 */
export const EPIC_SNAPSHOT_BRANCHES_QUERY: string = epicSnapshotQuery(`
  ${openPullRequestFields}`);

/** The alias of issue `number` in the `epic.items` query. */
const itemAlias = (number: number): string => `i${String(number)}`;

/**
 * The `epic.items` query: one alias for each number, in the order given. `issueOrPullRequest`
 * resolves a pull request's number too, so only a number that names nothing makes GitHub answer with
 * an error beside the data. With `branches`, it also reads the open pull requests, as the snapshot's
 * variant does. @internal
 */
export function epicItemsQuery(numbers: readonly number[], branches: boolean): string {
  return compact(`
query($owner: String!, $name: String!) {
  viewer { login }
  items: repository(owner: $owner, name: $name) {
    ${numbers.map((n) => `${itemAlias(n)}: issueOrPullRequest(number: ${String(n)}) { ...item }`).join(' ')}
  }${branches ? ` repository(owner: $owner, name: $name) { ${openPullRequestFields} }` : ''}
}
fragment item on IssueOrPullRequest { __typename ... on Issue {${itemFields} } }`);
}

/**
 * Retained stdout bytes of the snapshot read unless the caller's policy says otherwise: 8 MiB.
 * Epic #99's snapshot with 80 sub-issues and their comments measured 687 KB.
 */
const EPIC_SNAPSHOT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Raw response

/** A repository reference in the epic snapshot response. */
export interface RawEpicRepositoryRef {
  /** `OWNER/REPO`. */
  readonly nameWithOwner: string;
}

/** An issue that blocks a sub-issue (GitHub's issue dependencies). */
export interface RawEpicBlocker {
  /** Issue number. */
  readonly number: number;
  /** `OPEN` or `CLOSED`. */
  readonly state: string;
  /** The blocking issue's repository. */
  readonly repository: RawEpicRepositoryRef;
}

/** A pull request linked to a sub-issue: one whose merge would close it. */
export interface RawEpicPullRequestRef {
  /** Pull request number. */
  readonly number: number;
  /** `OPEN`, `CLOSED` or `MERGED`. */
  readonly state: string;
  /** Whether the pull request is a draft. */
  readonly isDraft: boolean;
  /** Web URL. */
  readonly url: string;
  /** Head branch. */
  readonly headRefName: string;
}

/** An open pull request of the repository, read for its head branch (`headRefPrefix`). */
export interface RawEpicOpenPullRequest extends RawEpicPullRequestRef {
  /** Whether the head branch lives in a fork. */
  readonly isCrossRepository: boolean;
}

/** A sub-issue comment: only its author and body are read. */
export interface RawEpicComment {
  /** Author, or null for a deleted account. */
  readonly author: {
    /** Login. */
    readonly login: string;
  } | null;
  /** Markdown body. */
  readonly body: string;
}

/** One sub-issue of the epic. */
export interface RawEpicSubIssue {
  /** Issue number. */
  readonly number: number;
  /** Title. */
  readonly title: string;
  /** `OPEN` or `CLOSED`. */
  readonly state: string;
  /** Why it closed (`COMPLETED`, `NOT_PLANNED`, `DUPLICATE`), or null. */
  readonly stateReason: string | null;
  /** Web URL. */
  readonly url: string;
  /** Markdown body. */
  readonly body: string;
  /** The sub-issue's repository, which can differ from the epic's. */
  readonly repository: RawEpicRepositoryRef;
  /** Labels. */
  readonly labels: RawConnection<{
    /** Label name. */
    readonly name: string;
  }>;
  /** Assignees. */
  readonly assignees: RawConnection<{
    /** Login. */
    readonly login: string;
  }>;
  /** Issues that block this one. */
  readonly blockedBy: RawConnection<RawEpicBlocker>;
  /** Pull requests that close this issue on merge. */
  readonly closedByPullRequestsReferences: RawConnection<RawEpicPullRequestRef>;
  /** Comments, oldest first. */
  readonly comments: RawConnection<RawEpicComment>;
}

/** The epic issue with its sub-issues. */
export interface RawEpicIssue {
  /** Issue number. */
  readonly number: number;
  /** Title. */
  readonly title: string;
  /** `OPEN` or `CLOSED`. */
  readonly state: string;
  /** Web URL. */
  readonly url: string;
  /** Markdown body, whose checklist orders the items. */
  readonly body: string;
  /** GitHub's own count of the sub-issues. */
  readonly subIssuesSummary: {
    /** Every sub-issue. */
    readonly total: number;
    /** Closed sub-issues. */
    readonly completed: number;
  };
  /** The sub-issues, in GitHub's sub-issue order. */
  readonly subIssues: RawConnection<RawEpicSubIssue>;
}

/** `epic.snapshot` response. */
export interface RawEpicSnapshotResponse {
  /** GraphQL data. */
  readonly data: {
    /** The authenticated user. */
    readonly viewer: {
      /** The authenticated login. */
      readonly login: string;
    };
    /** The repository. */
    readonly repository: {
      /** The epic. */
      readonly issue: RawEpicIssue;
      /** The open pull requests; read only with `headRefPrefix`. */
      readonly pullRequests?: RawConnection<RawEpicOpenPullRequest>;
    };
  };
}

/** `epic.items` response. */
export interface RawEpicItemsResponse {
  /** GraphQL data. */
  readonly data: {
    /** The authenticated user. */
    readonly viewer: {
      /** The authenticated login. */
      readonly login: string;
    };
    /** Each number's issue under its alias (`i12` for #12), or null for a number that names nothing. */
    readonly items: Readonly<
      Record<
        string,
        | (RawEpicSubIssue & {
            /** An issue. */
            readonly __typename: 'Issue';
          })
        | {
            /** A pull request, which is never an item. */
            readonly __typename: 'PullRequest';
          }
        | null
      >
    >;
    /** The repository; read only with `headRefPrefix`. */
    readonly repository?: {
      /** Its open pull requests. */
      readonly pullRequests: RawConnection<RawEpicOpenPullRequest>;
    };
  };
  /** GitHub's `NOT_FOUND` errors for the null items; any other error fails the read. */
  readonly errors?: readonly {
    /** The error type. */
    readonly type: 'NOT_FOUND';
    /** Where the null is: `items` and the alias. */
    readonly path: readonly (string | number)[];
  }[];
}

// ---------------------------------------------------------------------------------------------
// Schema

const repositoryRef = z.object({ nameWithOwner: z.string() });

const subIssue = z.object({
  number: issueNumber,
  title: z.string(),
  state: z.string(),
  stateReason: z.string().nullable(),
  url: z.string(),
  body: z.string(),
  repository: repositoryRef,
  labels: connection(z.object({ name: z.string() })),
  assignees: connection(z.object({ login: z.string() })),
  blockedBy: connection(
    z.object({ number: issueNumber, state: z.string(), repository: repositoryRef }),
  ),
  closedByPullRequestsReferences: connection(
    z.object({
      number: issueNumber,
      state: z.string(),
      isDraft: z.boolean(),
      url: z.string(),
      headRefName: z.string(),
    }),
  ),
  comments: connection(
    z.object({ author: z.object({ login: z.string() }).nullable(), body: z.string() }),
  ),
});

const nestedConnections = [
  'labels',
  'assignees',
  'blockedBy',
  'closedByPullRequestsReferences',
  'comments',
] as const;

const epicIssue = z.object({
  number: issueNumber,
  title: z.string(),
  state: z.string(),
  url: z.string(),
  body: z.string(),
  subIssuesSummary: z.object({ total: count, completed: count }),
  subIssues: connection(subIssue),
});

/** Fail the read when one of an item's nested connections reports another page. */
function checkItem(
  node: RawEpicSubIssue,
  ctx: z.RefinementCtx,
  name: string,
  at: readonly (string | number)[],
): void {
  for (const field of nestedConnections)
    if (node[field].pageInfo.hasNextPage) incomplete(ctx, `${name}.${field}`, [...at, field]);
}

/** The repository's open pull request page. */
const openPullRequests = connection(
  z.object({
    number: issueNumber,
    state: z.string(),
    isDraft: z.boolean(),
    url: z.string(),
    headRefName: z.string(),
    isCrossRepository: z.boolean(),
  }),
);

/** Fail the read when the repository has more open pull requests than one page. */
function checkOpenPullRequests(
  page: RawConnection<RawEpicOpenPullRequest>,
  ctx: z.RefinementCtx,
): void {
  if (page.pageInfo.hasNextPage)
    incomplete(ctx, 'repository.pullRequests', ['data', 'repository', 'pullRequests']);
}

/** The completeness checks of the epic issue, shared by both snapshot schemas. */
function checkEpicIssue(epic: z.infer<typeof epicIssue>, ctx: z.RefinementCtx): void {
  const at = ['data', 'repository', 'issue', 'subIssues'];
  if (epic.subIssues.pageInfo.hasNextPage) incomplete(ctx, 'epic.subIssues', at);
  epic.subIssues.nodes.forEach((node, index) => {
    checkItem(node, ctx, `epic.subIssues[${String(node.number)}]`, [...at, 'nodes', index]);
  });
  // Only a shortfall can hide an item. A dry run synthesizes one node with a total of 0, which
  // must pass.
  const listed = epic.subIssues.nodes.length;
  const total = epic.subIssuesSummary.total;
  if (listed < total)
    ctx.addIssue({
      code: 'custom',
      message: `epic.subIssues lists ${String(listed)} sub-issues but subIssuesSummary.total is ${String(total)}.`,
      path: [...at, 'nodes'],
      params: { [INCOMPLETE_COLLECTION_PARAM]: 'epic.subIssues' },
    });
}

/**
 * Schema of the `epic.snapshot` response. It fails, and the read throws
 * `IncompleteCollectionError`, when the sub-issue page or any sub-issue's labels, assignees,
 * blocked-by relations, linked pull requests or comments report another page, or when fewer
 * sub-issues are listed than `subIssuesSummary.total` counts.
 */
export const epicSnapshotResponseSchema: z.ZodType<RawEpicSnapshotResponse> = z
  .object({
    data: z.object({
      viewer: z.object({ login: z.string() }),
      repository: z.object({ issue: epicIssue }),
    }),
  })
  .superRefine((response, ctx) => {
    checkEpicIssue(response.data.repository.issue, ctx);
  });

/**
 * Schema of the `epic.snapshot` response with `headRefPrefix`: everything
 * {@link epicSnapshotResponseSchema} checks, and the open pull request page, which fails the read
 * with `IncompleteCollectionError` for `repository.pullRequests` when it reports another page.
 * @internal
 */
export const epicSnapshotWithBranchesResponseSchema: z.ZodType<RawEpicSnapshotResponse> = z
  .object({
    data: z.object({
      viewer: z.object({ login: z.string() }),
      repository: z.object({
        issue: epicIssue,
        pullRequests: openPullRequests,
      }),
    }),
  })
  .superRefine((response, ctx) => {
    checkEpicIssue(response.data.repository.issue, ctx);
    checkOpenPullRequests(response.data.repository.pullRequests, ctx);
  });

/** The GraphQL error beside a number that names nothing. */
const notFound = z.object({
  type: z.literal('NOT_FOUND'),
  path: z.array(z.union([z.string(), z.int()])),
});

/**
 * Schema of the `epic.items` response for `numbers`: every alias must be there, an issue with all of
 * its nested connections complete, a pull request, or null. The read accepts gh's exit code 1,
 * because GitHub answers a number that names nothing with null and a `NOT_FOUND` error; the schema
 * accepts no other error. @internal
 */
export function epicItemsResponseSchema(
  numbers: readonly number[],
  branches: boolean,
): z.ZodType<RawEpicItemsResponse> {
  const item = z
    .discriminatedUnion('__typename', [
      subIssue.extend({ __typename: z.literal('Issue') }),
      z.object({ __typename: z.literal('PullRequest') }),
    ])
    .nullable();
  const aliases = numbers.map(itemAlias);
  const data = z.object({
    viewer: z.object({ login: z.string() }),
    items: z.object(Object.fromEntries(aliases.map((alias) => [alias, item]))),
    ...(branches ? { repository: z.object({ pullRequests: openPullRequests }) } : {}),
  });
  return z
    .object({
      data,
      // The default is only the sample a dry run uses: no error.
      errors: z.array(notFound).meta({ default: [] }).optional(),
    })
    .superRefine((response, ctx) => {
      const read = response.data as RawEpicItemsResponse['data'];
      for (const alias of aliases) {
        const node = read.items[alias];
        if (node?.__typename === 'Issue')
          checkItem(node, ctx, `epic.items[${alias.slice(1)}]`, ['data', 'items', alias]);
      }
      if (read.repository) checkOpenPullRequests(read.repository.pullRequests, ctx);
      response.errors?.forEach(({ path }, index) => {
        const [field, alias] = path;
        if (path.length !== 2 || field !== 'items' || read.items[String(alias)] !== null)
          ctx.addIssue({
            code: 'custom',
            message: `GitHub found nothing at ${path.join('.')}, which is not one of the numbers asked for.`,
            path: ['errors', index],
          });
      });
    }) as unknown as z.ZodType<RawEpicItemsResponse>;
}

// ---------------------------------------------------------------------------------------------
// Text parsers

/**
 * An issue reference: bare (`#12`) or repository-qualified (`owner/name#12`). The lookbehind keeps
 * `owner/name#12` from also matching as a bare `#12` and skips anchors such as `page#12`.
 */
const REF = String.raw`(?<![\w./-])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b`;
// One whitespace after the box: the title is trimmed, and `\s+(.*)` would backtrack polynomially.
const CHECKLIST = /^\s*[-*+]\s+\[( |x|X)\]\s(.*)$/u;
const DEP_REF = String.raw`(?:[\w.-]+\/[\w.-]+)?#\d+`;
const DEP_SEP = String.raw`(?:\s*,\s*(?:and\s+)?|\s+and\s+|\s*&\s*|\s+)`;
const DEP_PHRASE = new RegExp(
  String.raw`\b(?:depends\s+on|blocked\s+by|requires)\b\s*(?::\s*)?(${DEP_REF}(?:${DEP_SEP}${DEP_REF})*)`,
  'giu',
);
// Markers must list at least one number: a template such as <!-- epic:split a,b --> is not one.
const NUMBER_LIST = String.raw`(\d+(?:\s*,\s*\d+)*)`;
const DEP_MARKER = new RegExp(String.raw`<!--\s*epic:depends-on\s+${NUMBER_LIST}\s*-->`, 'giu');
const SPLIT_MARKER = new RegExp(String.raw`<!--\s*epic:split\s+${NUMBER_LIST}\s*-->`, 'giu');

/**
 * The largest number a GraphQL `Int` holds. GitHub's queries take issue numbers as `Int`, so one
 * larger number in the text would fail the whole read that asks for it.
 */
const MAX_ISSUE_NUMBER = 2 ** 31 - 1;
/** Whether `number`, an integer read from text, can be an issue number. */
const isIssueNumber = (number: number): boolean => number > 0 && number <= MAX_ISSUE_NUMBER;
/** The issue numbers in a marker's list; `0` and numbers that are too large are dropped. */
const numbersIn = (text: string): number[] =>
  (text.match(/\d+/gu) ?? []).map(Number).filter(isIssueNumber);
const sameRepository = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const lines = (text: string): string[] => text.split(/\r?\n/u);

/**
 * `repo`'s issue numbers referenced in `text`, in order; other repositories are skipped, and so are
 * `#0` and numbers above {@link MAX_ISSUE_NUMBER}, which name no issue.
 */
function ownRefs(text: string, repo: string): number[] {
  const found: number[] = [];
  for (const match of text.matchAll(new RegExp(REF, 'gu'))) {
    const qualifier = match[1];
    const number = Number(match[2]);
    if ((qualifier === undefined || sameRepository(qualifier, repo)) && isIssueNumber(number))
      found.push(number);
  }
  return found;
}

const isBlank = (char: string): boolean => char === ' ' || char === '\t';
const isDigit = (char: string): boolean => char >= '0' && char <= '9';
/** The column after `char` at `column`: a tab advances to the next multiple of four. */
const advance = (column: number, char: string): number =>
  char === '\t' ? column + 4 - (column % 4) : column + 1;

/**
 * The block-quote markers that open `line`: how many (`depth`, at most `limit`) and where the rest
 * of the line starts (`end`, after the last marker and one optional space). As in CommonMark, up to
 * three columns of blanks may precede each marker, counted from where the previous marker (with its
 * optional space) ended, a tab to the next multiple of four as {@link indentation} counts it; a `>`
 * indented four or more columns is no marker, so `    > x` has depth 0 and `>     > x` depth 1, the
 * rest of each being indented code. A character loop, so no input can make it backtrack.
 */
function quotePrefix(
  line: string,
  limit = Number.POSITIVE_INFINITY,
): { depth: number; end: number } {
  let depth = 0;
  let end = 0;
  while (depth < limit) {
    let index = end;
    let column = 0;
    for (; isBlank(line.charAt(index)); index += 1) column = advance(column, line.charAt(index));
    if (column >= 4 || line.charAt(index) !== '>') break;
    depth += 1;
    index += 1;
    if (isBlank(line.charAt(index))) index += 1;
    end = index;
  }
  return { depth, end };
}

/**
 * Where the list marker at `index` of `line` ends, after the space or tab that must follow it, or
 * -1 when there is none: a bullet (`-`, `*` or `+`) or an ordered marker (one to nine digits and
 * `.` or `)`).
 */
function listMarkerEnd(line: string, index: number): number {
  const char = line.charAt(index);
  let end = index;
  if (char === '-' || char === '*' || char === '+') end += 1;
  else {
    while (end - index < 10 && isDigit(line.charAt(end))) end += 1;
    const digits = end - index;
    if (digits === 0 || digits > 9 || (line.charAt(end) !== '.' && line.charAt(end) !== ')'))
      return -1;
    end += 1;
  }
  return isBlank(line.charAt(end)) ? end + 1 : -1;
}

/**
 * The width of the blanks that open `text`, in columns: a tab advances to the next multiple of
 * four.
 */
function indentation(text: string): number {
  let column = 0;
  for (let index = 0; isBlank(text.charAt(index)); index += 1)
    column = advance(column, text.charAt(index));
  return column;
}

/** The width of `text` in columns, as {@link indentation} counts them. */
function width(text: string): number {
  let column = 0;
  for (const char of text) column = advance(column, char);
  return column;
}

/**
 * The Markdown container markers that open `line`, block quotes (`>`) and list items (`-`, `1.`)
 * in any nesting: the number of block quotes among them (`depth`), where the last quote's markers
 * end (`quote`, a string index after one optional space), where the rest of the line starts (`end`,
 * a string index after the last list marker's own space or tab), and the list markers that follow
 * the last block quote: the first one's indentation (`indent`) and each item's content column
 * (`items`, outermost first), with `item` the innermost one's (0 when no list marker follows the
 * last quote). Columns are counted from `quote`, a tab advancing to the next multiple of four as
 * {@link indentation} counts it, so `-\tfoo` has its content at column 4. As in CommonMark, an
 * item's content starts after one to four columns of blanks past its marker, and after one column
 * when five or more follow (the rest is indented code) or none of the line does. A `>` is a marker
 * only when the blanks before it, from where the previous marker ended, are less than four columns
 * wide, as {@link quotePrefix} reads it.
 */
function containerPrefix(line: string): {
  depth: number;
  quote: number;
  end: number;
  indent: number;
  items: number[];
  item: number;
} {
  let depth = 0;
  let end = 0;
  // Where the last block quote's markers end, and the list items that follow them.
  let quote = 0;
  let indent = 0;
  let items: number[] = [];
  // The column of `end`, and of the innermost list marker's end, counted from `quote`.
  let column = 0;
  let markerEnd = 0;
  for (;;) {
    let index = end;
    let at = column;
    for (; isBlank(line.charAt(index)); index += 1) at = advance(at, line.charAt(index));
    if (line.charAt(index) === '>' && at - column < 4) {
      depth += 1;
      end = index + 1;
      if (isBlank(line.charAt(end))) end += 1;
      quote = end;
      column = 0;
      items = [];
      continue;
    }
    const marker = listMarkerEnd(line, index);
    if (marker === -1) {
      if (items.length) {
        const padding = at - markerEnd;
        items[items.length - 1] = index < line.length && padding <= 4 ? at : markerEnd + 1;
      }
      return { depth, quote, end, indent, items, item: items.at(-1) ?? 0 };
    }
    // A nested marker on the same line starts its parent item's content.
    if (items.length) items[items.length - 1] = at;
    else indent = at;
    // Each of the marker's characters takes one column; the space or tab after it is its own.
    markerEnd = at + marker - 1 - index;
    items.push(markerEnd + 1);
    column = advance(markerEnd, line.charAt(marker - 1));
    end = marker;
  }
}

/** One line read through its containers by {@link containerTracker}. */
interface ContainerLine {
  /** The number of block quotes that open the line. */
  readonly depth: number;
  /** Where the last block quote's markers end: a string index after one optional space. */
  readonly quote: number;
  /** The line after its list markers when `marked`, else after its block-quote markers. */
  readonly text: string;
  /** Whether a list marker on this line opens an item. */
  readonly marked: boolean;
  /** Whether `text` holds only blanks. */
  readonly blank: boolean;
  /** The innermost open list item's content column after the block-quote markers (0 for none). */
  readonly item: number;
  /**
   * The line inside its containers: after its list markers on a marker line, or after the item's
   * content indentation on a later line, with the indentation that is left as spaces, so a line
   * indented four or more columns past its container's content starts with four spaces.
   */
  readonly rest: string;
}

/**
 * Tracks the open list items across lines by their content columns after the block-quote markers,
 * so a line of an item with no marker of its own (`- a`, a blank line, then `  ~~~`) belongs to the
 * deepest item its indentation reaches. A list marker closes the items deeper than its own
 * indentation and opens its own; a line without one closes the items deeper than its indentation,
 * unless it lazily continues a paragraph, which a line that `interrupts` reports as opening a block
 * (a fence opener, an HTML block that may interrupt a paragraph) never does. A blank line keeps the
 * items open. A marker indented four or more columns past its container is code, not an item. The
 * tracking restarts whenever the block-quote depth changes, so a lazy line of a block quote belongs
 * to no item. `read` takes the lines in order; `endParagraph` records that the line just read opened
 * a block other than a paragraph, which a less indented line cannot continue lazily.
 */
function containerTracker(): {
  read: (line: string, interrupts: (text: string) => boolean) => ContainerLine;
  endParagraph: () => void;
} {
  // The open list items' content columns after the block-quote markers, outermost first; the
  // block-quote depth they were read at; and whether the previous line was paragraph text, which a
  // less indented line may continue lazily.
  let items: number[] = [];
  let depth = 0;
  let paragraph = false;
  /** Close the items deeper than `column`, and return the deepest one left (0 for none). */
  const within = (column: number): number => {
    while ((items.at(-1) ?? 0) > column) items.pop();
    return items.at(-1) ?? 0;
  };
  const read = (line: string, interrupts: (text: string) => boolean): ContainerLine => {
    const prefix = containerPrefix(line);
    if (prefix.depth !== depth) {
      items = [];
      depth = prefix.depth;
    }
    const quoted = line.slice(prefix.quote);
    // An ATX heading or a thematic break (`* * *` is one, not two list markers) is a block of one
    // line, never a paragraph's lazy continuation.
    const leaf = blockStart(quoted, true) === 'line';
    // A marker indented four or more columns past the deepest item it could belong to is code.
    const marked =
      !leaf &&
      prefix.items.length > 0 &&
      prefix.indent - (items.findLast((column) => column <= prefix.indent) ?? 0) < 4;
    const text = marked ? line.slice(prefix.end) : quoted;
    const lead = /^[ \t]*/u.exec(text)?.[0].length ?? 0;
    const blank = lead === text.length;
    const indent = indentation(text);
    let item: number;
    if (!marked && blank) {
      paragraph = false;
      item = items.at(-1) ?? 0;
    } else {
      if (marked) {
        within(prefix.indent);
        // One at a time: a spread of a long run of markers could overflow the call stack.
        for (const column of prefix.items) items.push(column);
        item = prefix.item;
      } else item = leaf || !paragraph || interrupts(text) ? within(indent) : (items.at(-1) ?? 0);
      // Indented code is not a paragraph, unless it continues one.
      paragraph = !leaf && !blank && (marked || paragraph || indent < item + 4);
    }
    // Columns after the block-quote markers, so a tab after a list marker counts as CommonMark has
    // it.
    const column = width(line.slice(prefix.quote, line.length - text.length + lead));
    const rest = ' '.repeat(Math.max(0, column - item)) + text.slice(lead);
    return { depth: prefix.depth, quote: prefix.quote, text, marked, blank, item, rest };
  };
  return {
    read,
    endParagraph: () => {
      paragraph = false;
    },
  };
}

/**
 * The run of backticks or tildes that opens a fence at the start of `text` (after its blanks), with
 * where the run starts, or null: a backtick fence's info string cannot contain a backtick (that line
 * is inline code). The run is taken whole and the info string sliced off, so no regex splits it.
 */
function fenceOpener(text: string): { run: string; start: number } | null {
  const open = /^[ \t]*(`{3,}|~{3,})/u.exec(text);
  const run = open?.[1];
  if (open === null || run === undefined) return null;
  if (run.startsWith('`') && text.slice(open[0].length).includes('`')) return null;
  return { run, start: open[0].length - run.length };
}

/**
 * Each line's fenced-code flag and, for every line outside an open fence, how
 * {@link containerTracker} read it (null inside a fence, whose lines open no containers). A fence is
 * three or more backticks or tildes; it closes on a line of the same character at least as long,
 * and an unclosed fence runs to the end of its container, as in CommonMark. A fence may open inside
 * block quotes and list items (`> ~~~`, `- ~~~`, `> 1. ~~~`), on the item's marker line or on a
 * later line of the item: the container markers are read first. It ends with the block quotes it
 * opened in: a later line with fewer `>` markers is outside it, and its own markers are read before
 * its closer. It also ends with the list item it opened in: a later non-blank line indented less
 * than the item's content column is outside it (fenced code has no lazy continuation), and blank
 * lines stay inside.
 *
 * An opener, like a closer, may be indented at most three columns past its container's content
 * column, as in CommonMark: past the list item's content column, or past the block quote's markers
 * when it belongs to no item. A more deeply indented fence line is indented code when it would open
 * a fence, and code inside the fence when it would close one, so `    ~~~` neither hides the lines
 * after it nor ends a fence early.
 */
function scanBlocks(text: readonly string[]): {
  fenced: boolean[];
  containers: (ContainerLine | null)[];
} {
  // The open fence's run, its block-quote depth, its list item's content column (0 for none), and
  // the opening run's column after the block-quote markers.
  let fence: { run: string; depth: number; item: number; column: number } | null = null;
  const tracker = containerTracker();
  const interrupts = (rest: string): boolean =>
    fenceOpener(rest) !== null || htmlBlockStart(rest.replace(/^[ \t]*/u, ''), true) !== null;
  const fenced: boolean[] = [];
  const containers: (ContainerLine | null)[] = [];
  for (const line of text) {
    if (fence !== null) {
      const quote = quotePrefix(line, fence.depth);
      const rest = line.slice(quote.end);
      const itemEnded = fence.item > 0 && !/^[ \t]*$/u.test(rest) && indentation(rest) < fence.item;
      if (quote.depth === fence.depth && !itemEnded) {
        const close =
          indentation(rest) <= Math.max(fence.item + 3, fence.column)
            ? /^[ \t]*(`{3,}|~{3,})\s*$/u.exec(rest)?.[1]
            : undefined;
        if (close?.startsWith(fence.run.charAt(0)) && close.length >= fence.run.length)
          fence = null;
        fenced.push(true);
        containers.push(null);
        continue;
      }
      // The block quote or list item that held the fence ended, and the fence with it.
      fence = null;
    }
    const container = tracker.read(line, interrupts);
    containers.push(container);
    const open = container.blank && !container.marked ? null : fenceOpener(container.text);
    // On a marker's line the run starts at the item's content column unless five or more columns
    // of blanks follow the marker, which make it indented code.
    if (open !== null) {
      const runStart = line.length - container.text.length + open.start;
      const column = width(line.slice(container.quote, runStart));
      if (column <= container.item + 3) {
        fence = { run: open.run, depth: container.depth, item: container.item, column };
        tracker.endParagraph();
        fenced.push(true);
        continue;
      }
    }
    fenced.push(false);
  }
  return { fenced, containers };
}

/**
 * For each line, whether it belongs to a fenced code block (fence lines included); see
 * {@link scanBlocks}.
 */
function fenceMask(text: readonly string[]): boolean[] {
  return scanBlocks(text).fenced;
}

/**
 * For each line of an epic body (split on line breaks), whether it belongs to fenced code, as the
 * snapshot's checklist parser reads it: fences in block quotes and list items included. An edit of
 * the checklist uses it so it skips exactly the lines {@link parseEpicChecklist} skips.
 */
export function epicFencedLines(lines: readonly string[]): boolean[] {
  return fenceMask(lines);
}

/**
 * `text` without inline code spans, in linear time. As in CommonMark, a span opens at a backtick
 * run and closes at the next run of exactly the same length; a run with no such closer stays as
 * literal text, and scanning resumes after it. Backslash escapes are not interpreted.
 */
function stripInlineCode(text: string): string {
  const starts: number[] = [];
  const lengths: number[] = [];
  for (let index = text.indexOf('`'); index !== -1;) {
    let end = index + 1;
    while (text.charAt(end) === '`') end += 1;
    starts.push(index);
    lengths.push(end - index);
    index = text.indexOf('`', end);
  }
  // closer[i]: the next run with the same length as run i, or -1.
  const closer = new Array<number>(starts.length).fill(-1);
  const nextOfLength = new Map<number, number>();
  for (let run = starts.length - 1; run >= 0; run -= 1) {
    const length = lengths[run] ?? 0;
    closer[run] = nextOfLength.get(length) ?? -1;
    nextOfLength.set(length, run);
  }
  const kept: string[] = [];
  let from = 0;
  let run = 0;
  while (run < starts.length) {
    const close = closer[run] ?? -1;
    if (close === -1) {
      run += 1;
      continue;
    }
    // Runs between the opener and its closer are inside the span.
    kept.push(text.slice(from, starts[run]));
    from = (starts[close] ?? 0) + (lengths[close] ?? 0);
    run = close + 1;
  }
  kept.push(text.slice(from));
  return kept.join('');
}

/**
 * How `rest`, a line after its block-quote markers, starts a block that ends a paragraph, as in
 * CommonMark: `line` for a one-line block (an ATX heading or a thematic break), `item` for a list
 * item with content, or null for paragraph text. Up to three spaces of indentation are allowed. An
 * ordered item ends a paragraph only when it is numbered 1, unless the paragraph is itself in a
 * list item (`inItem`), whose next sibling may have any number. A character loop, so no input can
 * make it backtrack.
 */
function blockStart(rest: string, inItem: boolean): 'line' | 'item' | null {
  let index = 0;
  while (index < 3 && rest.charAt(index) === ' ') index += 1;
  const char = rest.charAt(index);
  if (char === '#') {
    let end = index;
    while (end - index < 7 && rest.charAt(end) === '#') end += 1;
    return end - index <= 6 && (end === rest.length || isBlank(rest.charAt(end))) ? 'line' : null;
  }
  if (char === '-' || char === '*' || char === '_') {
    let count = 0;
    let end = index;
    for (; end < rest.length; end += 1) {
      if (rest.charAt(end) === char) count += 1;
      else if (!isBlank(rest.charAt(end))) break;
    }
    if (end === rest.length && count >= 3) return 'line';
  }
  const marker = listMarkerEnd(rest, index);
  if (marker === -1 || /^[ \t]*$/u.test(rest.slice(marker))) return null;
  // The marker's digits end before its `.` or `)` and the space after it.
  if (inItem || !isDigit(char) || Number(rest.slice(index, marker - 2)) === 1) return 'item';
  return null;
}

/**
 * Whether `rest`, a line after its block-quote markers, is a setext heading's underline: up to three
 * spaces of indentation, a run of one or more `=` or of one or more `-` with no spaces inside it,
 * then only spaces or tabs. A character loop, so no input can make it backtrack.
 */
function isSetextUnderline(rest: string): boolean {
  let index = 0;
  while (index < 3 && rest.charAt(index) === ' ') index += 1;
  const start = index;
  const char = rest.charAt(start);
  if (char !== '=' && char !== '-') return false;
  while (rest.charAt(index) === char) index += 1;
  while (isBlank(rest.charAt(index))) index += 1;
  return index === rest.length;
}

/** What ends an open HTML block: a blank line, or a line holding one of these strings, in any case. */
type HtmlBlockEnd = 'blank' | readonly string[];

/** The tag names of CommonMark's HTML block type 1, whose content is raw text. */
const HTML_RAW_TAGS: readonly string[] = ['pre', 'script', 'style', 'textarea'];
const HTML_RAW_END: readonly string[] = HTML_RAW_TAGS.map((name) => `</${name}>`);
/** The tag names of HTML block type 6 in CommonMark 0.31.2. */
const HTML_BLOCK_TAGS: ReadonlySet<string> = new Set(
  [
    'address article aside base basefont blockquote body caption center col colgroup dd details',
    'dialog dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6',
    'head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p',
    'param search section summary table tbody td tfoot th thead title tr track ul',
  ]
    .join(' ')
    .split(' '),
);

const isLetter = (char: string): boolean => /^[A-Za-z]$/u.test(char);
const isTagNameChar = (char: string): boolean => /^[A-Za-z0-9-]$/u.test(char);
const isAttributeStart = (char: string): boolean => /^[A-Za-z_:]$/u.test(char);
const isAttributeChar = (char: string): boolean => /^[A-Za-z0-9_.:-]$/u.test(char);
const isUnquotedValueChar = (char: string): boolean => char !== '' && !` \t"'=<>\``.includes(char);

/**
 * Where the open tag whose name ends at `index` of `text` ends (after its `>` or `/>`), or -1 when
 * it is not complete on this line: attributes, each after blanks, with an optional unquoted, single-
 * or double-quoted value, as in CommonMark. A character loop, so no input can make it backtrack.
 */
function openTagEnd(text: string, index: number): number {
  for (let at = index; ;) {
    let next = at;
    while (isBlank(text.charAt(next))) next += 1;
    if (text.startsWith('/>', next)) return next + 2;
    if (text.charAt(next) === '>') return next + 1;
    if (next === at || !isAttributeStart(text.charAt(next))) return -1;
    next += 1;
    while (isAttributeChar(text.charAt(next))) next += 1;
    at = next;
    while (isBlank(text.charAt(next))) next += 1;
    if (text.charAt(next) !== '=') continue;
    next += 1;
    while (isBlank(text.charAt(next))) next += 1;
    const quote = text.charAt(next);
    if (quote === '"' || quote === "'") {
      const close = text.indexOf(quote, next + 1);
      if (close === -1) return -1;
      at = close + 1;
    } else {
      const start = next;
      while (isUnquotedValueChar(text.charAt(next))) next += 1;
      if (next === start) return -1;
      at = next;
    }
  }
}

/**
 * How `rest`, a line inside its containers (after its block-quote markers, and after its list
 * markers or its list item's content indentation, as {@link ContainerLine} has it), opens a
 * CommonMark HTML block, as what ends it, or null when it opens none. An HTML block may open in a
 * list item, as in `- <div>`. After up to three spaces of indentation, with tag names in any case:
 * `<script`, `<pre`, `<style` or `<textarea` (type 1) runs through a line holding one of their
 * closing tags; `<!--` (type 2) through `-->`; `<?` (type 3) through `?>`; `<!` and a letter (type
 * 4) through `>`; `<![CDATA[` (type 5) through `]]>`; an open or closing tag of a block-level element
 * such as `<div` (type 6) runs to a blank line; and any other complete open or closing tag alone on
 * its line (type 7) runs to a blank line too, but cannot interrupt a paragraph, so it opens a block
 * only when `paragraphOpen` is false. Character loops, so no input can make it backtrack.
 */
function htmlBlockStart(rest: string, paragraphOpen: boolean): HtmlBlockEnd | null {
  let index = 0;
  while (index < 3 && rest.charAt(index) === ' ') index += 1;
  if (rest.charAt(index) !== '<') return null;
  index += 1;
  if (rest.startsWith('!--', index)) return ['-->'];
  if (rest.startsWith('?', index)) return ['?>'];
  if (rest.startsWith('![CDATA[', index)) return [']]>'];
  if (rest.charAt(index) === '!') return isLetter(rest.charAt(index + 1)) ? ['>'] : null;
  const closing = rest.charAt(index) === '/';
  if (closing) index += 1;
  if (!isLetter(rest.charAt(index))) return null;
  let end = index + 1;
  while (isTagNameChar(rest.charAt(end))) end += 1;
  const name = rest.slice(index, end).toLowerCase();
  const next = rest.charAt(end);
  const delimited = next === '' || isBlank(next) || next === '>';
  if (!closing && delimited && HTML_RAW_TAGS.includes(name)) return HTML_RAW_END;
  if (HTML_BLOCK_TAGS.has(name) && (delimited || rest.startsWith('/>', end))) return 'blank';
  if (paragraphOpen) return null;
  let tagEnd: number;
  if (closing) {
    tagEnd = end;
    while (isBlank(rest.charAt(tagEnd))) tagEnd += 1;
    tagEnd = rest.charAt(tagEnd) === '>' ? tagEnd + 1 : -1;
  } else tagEnd = openTagEnd(rest, end);
  return tagEnd !== -1 && /^[ \t]*$/u.test(rest.slice(tagEnd)) ? 'blank' : null;
}

/** Whether `rest`, a line of an HTML block that ends at one of `end`, holds one of them. */
function endsHtmlBlock(rest: string, end: readonly string[]): boolean {
  const lower = rest.toLowerCase();
  return end.some((closer) => lower.includes(closer));
}

/**
 * `text` without fenced blocks and inline code spans, so quoted examples are never read. A span may
 * cross a line ending within a paragraph, including a lazy continuation line of a block quote, but
 * never a block boundary: a blank line, a fence, a deeper block quote, a list item, an ATX heading,
 * a thematic break or an HTML block ends the paragraph, and a heading or break is a block of one
 * line. HTML blocks are CommonMark's seven types (see {@link htmlBlockStart}), among them a comment
 * block (a line opening with `<!--`, as a workflow marker does) that runs through the first line
 * holding `-->`, which may be its first, and a `<div>` block that runs to a blank line. An HTML block
 * may open in a list item, after the item's marker (`- <div>`) or on a later line of the item, as
 * {@link scanBlocks} tracks the items, and a line that opens an item opens a block, never continuing
 * a paragraph. Every HTML block also ends with its block quote, and with its list item: a later
 * non-blank line indented less than the item's content column is outside it, since an HTML block has
 * no lazy continuation. It has no inline code, so its lines are kept as they are. A
 * `=` or `-` underline of any length at the paragraph's block-quote depth makes it a setext heading
 * and ends it there (so a lone `-` there is an underline, not an empty list item, which cannot
 * interrupt a paragraph). With no paragraph open, a lone `=` or `-` run shorter than a thematic
 * break is paragraph text.
 */
function stripCode(text: string): string {
  const all = lines(text);
  const { fenced, containers } = scanBlocks(all);
  const kept: string[] = [];
  let paragraph: string[] = [];
  // The paragraph's block-quote depth, and whether it opens a list item.
  let depth = 0;
  let inItem = false;
  // The open HTML block's block-quote depth, its list item's content column (0 for none) and what
  // ends it, or null when none is open.
  let html: { depth: number; item: number; end: HtmlBlockEnd } | null = null;
  const flush = (): void => {
    if (paragraph.length) kept.push(stripInlineCode(paragraph.join('\n')));
    paragraph = [];
  };
  all.forEach((line, index) => {
    const container = containers[index];
    // Only a line inside an open fence has no container reading.
    if (fenced[index] === true || container === null || container === undefined) {
      flush();
      return;
    }
    const quote = quotePrefix(line);
    const rest = line.slice(quote.end);
    const blank = /^[ \t]*$/u.test(rest);
    const itemEnded =
      html !== null &&
      html.item > 0 &&
      !blank &&
      indentation(line.slice(quotePrefix(line, html.depth).end)) < html.item;
    // A block that ends at a blank line closes on it; the blank line is read below.
    if (
      html !== null &&
      quote.depth >= html.depth &&
      !itemEnded &&
      !(html.end === 'blank' && blank)
    ) {
      kept.push(line);
      if (html.end !== 'blank' && endsHtmlBlock(rest, html.end)) html = null;
      return;
    }
    html = null;
    if (blank) {
      flush();
      kept.push(line);
      return;
    }
    // A list marker that cannot interrupt the open paragraph (`2.` outside a list) continues it, and
    // then the line opens no HTML block, which would have to start the line.
    const continues = paragraph.length > 0 && quote.depth <= depth;
    const opensItem =
      container.marked &&
      (!continues || blockStart(rest.replace(/^[ \t]*/u, ''), inItem) === 'item');
    const opened =
      container.marked && !opensItem
        ? null
        : htmlBlockStart(container.rest, continues && !opensItem);
    if (opened !== null) {
      flush();
      kept.push(line);
      if (opened === 'blank' || !endsHtmlBlock(rest, opened))
        html = { depth: quote.depth, item: container.item, end: opened };
      return;
    }
    if (paragraph.length && quote.depth === depth && isSetextUnderline(rest)) {
      paragraph.push(line);
      flush();
      return;
    }
    const block = blockStart(rest, inItem);
    if (block === 'line') {
      flush();
      kept.push(stripInlineCode(line));
      return;
    }
    if (block === 'item' || quote.depth > depth) flush();
    if (!paragraph.length) {
      depth = quote.depth;
      inItem = blockStart(rest, true) === 'item';
    }
    paragraph.push(line);
  });
  flush();
  return kept.join('\n');
}

/** One checklist line of an epic body that names an issue of the epic's repository. */
export interface GithubEpicChecklistLine {
  /** The first issue of the epic's repository the line names. */
  readonly number: number;
  /** `[x]` or `[X]`. */
  readonly checked: boolean;
  /** The line's text after the checkbox, without inline code, trimmed. */
  readonly title: string;
}

/**
 * The checklist lines of an epic body (`- [ ] #12 title`, with `-`, `*` or `+`) outside fenced code,
 * in body order. Inline code is removed before the line is read, each line counts for the first
 * reference to `repo` (bare `#N`, or `OWNER/REPO#N` compared case-insensitively), lines naming only
 * other repositories or no issue are skipped, `self` (the epic) is skipped, and the first line wins
 * for a number listed twice.
 */
export function parseEpicChecklist(
  body: string,
  repo: string,
  self: number | null = null,
): GithubEpicChecklistLine[] {
  const all = lines(body);
  const fenced = fenceMask(all);
  const found: GithubEpicChecklistLine[] = [];
  const seen = new Set<number>();
  all.forEach((line, index) => {
    if (fenced[index] === true) return;
    const match = CHECKLIST.exec(line);
    if (!match) return;
    const title = stripInlineCode(match[2] ?? '').trim();
    const number = ownRefs(title, repo)[0];
    if (number === undefined || number === self || seen.has(number)) return;
    seen.add(number);
    found.push({ number, checked: match[1] !== ' ', title });
  });
  return found;
}

/**
 * Dependencies declared across `texts` (an issue's body and comments, by any author): the phrases
 * "depends on", "blocked by" and "requires" followed by a list such as `#4, #5 and #6`, and the
 * marker `<!-- epic:depends-on 3,4 -->`. Code (fenced or inline) is ignored, only `repo`'s issues
 * count, and the result is unique, in order, and never `self`. A misread dependency only delays an
 * item, so every author counts, and indented code is read: telling an indented code block from an
 * indented continuation of a list item needs full list tracking, and a wrong guess there would hide
 * a real blocker.
 */
export function parseDependencies(texts: readonly string[], repo: string, self: number): number[] {
  const found: number[] = [];
  for (const raw of texts) {
    const text = stripCode(raw);
    for (const match of text.matchAll(DEP_PHRASE)) found.push(...ownRefs(match[1] ?? '', repo));
    for (const match of text.matchAll(DEP_MARKER)) found.push(...numbersIn(match[1] ?? ''));
  }
  return [...new Set(found)].filter((number) => number !== self);
}

/**
 * The slices of a split item: the numbers of the last `<!-- epic:split a,b -->` marker outside code
 * in a comment whose author is `viewer` (compared case-insensitively), unique and never `self`;
 * null when there is none or it names only `self`. A split closes an item once its slices close, so
 * only the viewer's markers count: anyone else quoting the syntax must not close an unfinished
 * issue. For the same reason a marker on a line indented four or more columns after its block-quote
 * markers (a tab counts to the next multiple of four) is ignored, as indented code would be: the
 * workflow writes its markers at column 0, and a missed split only leaves the parent open.
 */
export function parseSplit(
  comments: readonly { readonly author: string | null; readonly body: string }[],
  viewer: string,
  self: number,
): number[] | null {
  let split: number[] | null = null;
  for (const comment of comments) {
    if (viewer === '' || comment.author === null || !sameRepository(comment.author, viewer))
      continue;
    const text = stripCode(comment.body);
    for (const match of text.matchAll(SPLIT_MARKER)) {
      const start = text.lastIndexOf('\n', match.index - 1) + 1;
      const line = text.slice(start, match.index);
      if (indentation(line.slice(quotePrefix(line).end)) >= 4) continue;
      split = [...new Set(numbersIn(match[1] ?? ''))].filter((number) => number !== self);
    }
  }
  return split?.length ? split : null;
}

// ---------------------------------------------------------------------------------------------
// Snapshot

/** Where a snapshot's items come from. */
export type GithubEpicSource = 'sub-issues' | 'task-list';

/** One checklist line of the epic body, as the snapshot records it. */
export interface GithubEpicChecklistEntry extends GithubEpicChecklistLine {
  /**
   * Whether the line's issue is one of the snapshot's items: always true for a `task-list` snapshot
   * as it was read, and after {@link withChecklistItems} for every line that names an issue.
   */
  readonly isItem: boolean;
}

/** A blocked-by relation of an item. */
export interface GithubEpicBlocker {
  /** Issue number. */
  readonly number: number;
  /** The blocking issue's `OWNER/REPO`. */
  readonly repository: string;
  /** `OPEN` or `CLOSED`. */
  readonly state: string;
}

/**
 * A pull request linked to an item: one whose merge would close it or, when the snapshot was read
 * with `headRefPrefix`, an open pull request of the repository itself (not a fork) whose head branch
 * follows that convention.
 */
export interface GithubEpicPullRequest {
  /** Pull request number. */
  readonly number: number;
  /** `OPEN`, `CLOSED` or `MERGED`. */
  readonly state: string;
  /** Whether the pull request is a draft. */
  readonly isDraft: boolean;
  /** Web URL. */
  readonly url: string;
  /** Head branch. */
  readonly headRefName: string;
}

/** One item of an epic. */
export interface GithubEpicItem {
  /** Issue number. */
  readonly number: number;
  /** Title; for a `task-list` item, the checklist line's text. */
  readonly title: string;
  /** `OPEN` or `CLOSED`; for a `task-list` item, `CLOSED` when checked. */
  readonly state: string;
  /** Why it closed, or null (always null for a `task-list` item). */
  readonly stateReason: string | null;
  /** Web URL, or null for a `task-list` item. */
  readonly url: string | null;
  /** The item's `OWNER/REPO`. */
  readonly repository: string;
  /**
   * Where the item comes from: a native `sub-issue` of the epic, or its body's `checklist` alone
   * (the items of a `task-list` snapshot, and those {@link withChecklistItems} adds).
   */
  readonly origin: 'sub-issue' | 'checklist';
  /** Label names. */
  readonly labels: readonly string[];
  /** Assignee logins; recorded, not used by the selector. */
  readonly assignees: readonly string[];
  /** Whether the epic's checklist line is checked, or null when no line names the item. */
  readonly checked: boolean | null;
  /**
   * Dependencies declared in the body and comments; see {@link parseDependencies}. The numbers are
   * issues of the item's own `repository`: a bare `#N` and a marker number resolve there, and a
   * qualified reference counts only when it names that repository.
   */
  readonly dependsOn: readonly number[];
  /** GitHub's blocked-by relations, with their states. */
  readonly blockedBy: readonly GithubEpicBlocker[];
  /**
   * Linked pull requests in any state: closing references first, then (with `headRefPrefix`)
   * branch-only matches in ascending number, each pull request once.
   */
  readonly pullRequests: readonly GithubEpicPullRequest[];
  /** The slices of a split item, or null; see {@link parseSplit}. */
  readonly split: readonly number[] | null;
}

/**
 * A compact, replay-stable view of an epic: no bodies or comments, only what the selector needs.
 * Read it with `gh.epic.snapshot` and pass it to {@link nextTicket}.
 */
export interface GithubEpicSnapshot {
  /** The client's `OWNER/REPO`. */
  readonly repository: string;
  /** The authenticated login; only its split markers count. */
  readonly viewer: string;
  /** The epic issue. */
  readonly epic: {
    /** Issue number. */
    readonly number: number;
    /** Title. */
    readonly title: string;
    /** `OPEN` or `CLOSED`. */
    readonly state: string;
    /** Web URL. */
    readonly url: string;
  };
  /** `sub-issues` when the epic has native sub-issues, else `task-list` (its body's checklist). */
  readonly source: GithubEpicSource;
  /**
   * Items the epic has: `subIssuesSummary.total`, or the checklist length for `task-list`; after
   * {@link withChecklistItems}, the items it added are counted too.
   */
  readonly total: number;
  /** The body's checklist lines that name an issue of the repository, in body order. */
  readonly checklist: readonly GithubEpicChecklistEntry[];
  /**
   * The items in listing order: the ones the checklist names in checklist order, then the other
   * sub-issues in GitHub's order. As read, a `sub-issues` snapshot holds only sub-issues, and a
   * `task-list` one the checklist entries.
   */
  readonly items: readonly GithubEpicItem[];
}

const epicPullRequest = (pr: RawEpicPullRequestRef): GithubEpicPullRequest => ({
  number: pr.number,
  state: pr.state,
  isDraft: pr.isDraft,
  url: pr.url,
  headRefName: pr.headRefName,
});

/**
 * `closing` as it is, then the `branch` matches it does not hold, so each pull request appears
 * once. Identity is the URL: a closing reference can name a pull request of another repository
 * with the same number.
 */
function mergePullRequests(
  closing: readonly GithubEpicPullRequest[],
  branch: readonly GithubEpicPullRequest[],
): GithubEpicPullRequest[] {
  const seen = new Set(closing.map((pr) => pr.url));
  return [...closing, ...branch.filter((pr) => !seen.has(pr.url))];
}

/**
 * Throw unless `prefix` can name an issue number in a head branch: a nonempty string without NUL
 * that does not end in a digit, which would make `issue-1` + `23` and `issue-12` + `3` the same
 * branch. @internal
 */
export function headRefPrefixOf(prefix: unknown, label: string): string {
  if (
    typeof prefix !== 'string' ||
    prefix.length === 0 ||
    prefix.includes('\0') ||
    /[0-9]$/u.test(prefix)
  )
    throw new Error(`${label} must be a nonempty string without NUL that does not end in a digit.`);
  return prefix;
}

/**
 * The issue number a head branch names under `prefix`: `prefix` + N, or `prefix` + N + `-` and
 * anything, with N an issue number without a leading zero; else null.
 * `epic-172/357-slug` names 357 under `epic-172/`; `epic-172/3570x`, `epic-172/0357` and
 * `epic-171/357` name nothing. @internal
 */
export function headRefIssueNumber(headRefName: string, prefix: string): number | null {
  if (!headRefName.startsWith(prefix)) return null;
  const match = /^([1-9][0-9]*)(?:-|$)/u.exec(headRefName.slice(prefix.length));
  const number = Number(match?.[1]);
  return match && isIssueNumber(number) ? number : null;
}

/**
 * The open same-repository pull requests whose head branch names an issue under `prefix`, by issue
 * number and in ascending pull request number. Fork branches are skipped: any account can name one.
 */
function branchLinks(
  pullRequests: RawConnection<RawEpicOpenPullRequest> | undefined,
  prefix: string | undefined,
): Map<number, GithubEpicPullRequest[]> {
  const links = new Map<number, GithubEpicPullRequest[]>();
  if (prefix === undefined) return links;
  const open = [...(pullRequests?.nodes ?? [])].sort((a, b) => a.number - b.number);
  for (const pr of open) {
    if (pr.isCrossRepository || pr.state !== 'OPEN') continue;
    const number = headRefIssueNumber(pr.headRefName, prefix);
    if (number === null) continue;
    links.set(number, [...(links.get(number) ?? []), epicPullRequest(pr)]);
  }
  return links;
}

function mapSubIssue(
  node: RawEpicSubIssue,
  viewer: string,
  origin: GithubEpicItem['origin'],
  checked: boolean | null,
  branchLinked: (number: number) => readonly GithubEpicPullRequest[],
): GithubEpicItem {
  const comments = node.comments.nodes;
  return {
    number: node.number,
    title: node.title,
    state: node.state,
    stateReason: node.stateReason,
    url: node.url,
    repository: node.repository.nameWithOwner,
    origin,
    labels: node.labels.nodes.map((label) => label.name),
    assignees: node.assignees.nodes.map((assignee) => assignee.login),
    checked,
    dependsOn: parseDependencies(
      [node.body, ...comments.map((comment) => comment.body)],
      // The sub-issue's text is written in its own repository, where a bare #N names an issue.
      node.repository.nameWithOwner,
      node.number,
    ),
    blockedBy: node.blockedBy.nodes.map((blocker) => ({
      number: blocker.number,
      repository: blocker.repository.nameWithOwner,
      state: blocker.state,
    })),
    pullRequests: mergePullRequests(
      node.closedByPullRequestsReferences.nodes.map(epicPullRequest),
      branchLinked(node.number),
    ),
    split: parseSplit(
      comments.map((comment) => ({ author: comment.author?.login ?? null, body: comment.body })),
      viewer,
      node.number,
    ),
  };
}

/**
 * Map a validated response to the snapshot. With `headRefPrefix`, also link each own-repository
 * item to the open non-fork pull requests whose head branch names it. @internal
 */
export function mapEpicSnapshot(
  repo: GithubRepo,
  raw: RawEpicSnapshotResponse,
  headRefPrefix?: string,
): GithubEpicSnapshot {
  const viewer = raw.data.viewer.login;
  const epic = raw.data.repository.issue;
  const own = repo.nameWithOwner;
  const checklist = parseEpicChecklist(epic.body, own, epic.number);
  const links = branchLinks(raw.data.repository.pullRequests, headRefPrefix);
  const branchLinked = (number: number): readonly GithubEpicPullRequest[] =>
    links.get(number) ?? [];
  const nodes = epic.subIssues.nodes;
  const header = {
    repository: own,
    viewer,
    epic: { number: epic.number, title: epic.title, state: epic.state, url: epic.url },
  };
  if (epic.subIssuesSummary.total === 0 && nodes.length === 0)
    return {
      ...header,
      source: 'task-list',
      total: checklist.length,
      checklist: checklist.map((line) => ({ ...line, isItem: true })),
      items: checklist.map((line) => ({
        number: line.number,
        title: line.title,
        state: line.checked ? 'CLOSED' : 'OPEN',
        stateReason: null,
        url: null,
        repository: own,
        origin: 'checklist',
        labels: [],
        assignees: [],
        checked: line.checked,
        dependsOn: [],
        blockedBy: [],
        pullRequests: branchLinked(line.number),
        split: null,
      })),
    };
  const isOwnNode = (node: RawEpicSubIssue): boolean =>
    sameRepository(node.repository.nameWithOwner, own);
  const byNumber = new Map(nodes.filter(isOwnNode).map((node) => [node.number, node]));
  const listed = checklist.flatMap((line) => {
    const node = byNumber.get(line.number);
    return node ? [{ node, checked: line.checked }] : [];
  });
  const inChecklist = new Set(listed.map(({ node }) => node));
  const ordered = [
    ...listed,
    ...nodes.filter((node) => !inChecklist.has(node)).map((node) => ({ node, checked: null })),
  ];
  return {
    ...header,
    source: 'sub-issues',
    total: epic.subIssuesSummary.total,
    checklist: checklist.map((line) => ({ ...line, isItem: byNumber.has(line.number) })),
    items: ordered.map(({ node, checked }) =>
      mapSubIssue(
        node,
        viewer,
        'sub-issue',
        checked,
        // A sub-issue of another repository has none of this repository's pull requests.
        isOwnNode(node) ? branchLinked : () => [],
      ),
    ),
  };
}

/**
 * The `epic.snapshot` read: one `gh api graphql` with the epic number as `-F number=N`, no
 * pagination, and an 8 MiB default output cap. With `headRefPrefix` it reads the variant query and
 * schema that also list the repository's open pull requests; the prefix itself only filters in the
 * mapper, so it is not part of the command or the schema. @internal
 */
export function epicSnapshotRead(
  repo: GithubRepo,
  number: unknown,
  headRefPrefix?: unknown,
): GithubReadSpec<RawEpicSnapshotResponse, GithubEpicSnapshot> {
  const epic = positiveInteger(number, 'epic.snapshot number');
  const prefix =
    headRefPrefix === undefined
      ? undefined
      : headRefPrefixOf(headRefPrefix, 'epic.snapshot headRefPrefix');
  return {
    op: 'epic.snapshot',
    argv: graphqlArgv(
      repo,
      prefix === undefined ? EPIC_SNAPSHOT_QUERY : EPIC_SNAPSHOT_BRANCHES_QUERY,
      false,
      {},
      { number: epic },
    ),
    schema:
      prefix === undefined ? epicSnapshotResponseSchema : epicSnapshotWithBranchesResponseSchema,
    maxOutputBytes: EPIC_SNAPSHOT_MAX_OUTPUT_BYTES,
    map: (raw) => mapEpicSnapshot(repo, raw, prefix),
  };
}

// ---------------------------------------------------------------------------------------------
// Checklist items

/** What `gh.epic.items` read: every requested number is in exactly one of the three lists. */
export interface GithubEpicItems {
  /** The issues, in the order requested, with `origin: 'checklist'` and `checked: null`. */
  readonly items: readonly GithubEpicItem[];
  /** Numbers that name a pull request, which is never an item. */
  readonly pullRequests: readonly number[];
  /** Numbers that name nothing the authenticated account can read. */
  readonly missing: readonly number[];
}

/** Map a validated response; the aliases, not the nodes, say which number each item is. */
function mapEpicItems(
  raw: RawEpicItemsResponse,
  numbers: readonly number[],
  headRefPrefix: string | undefined,
): GithubEpicItems {
  const links = branchLinks(raw.data.repository?.pullRequests, headRefPrefix);
  const items: GithubEpicItem[] = [];
  const pullRequests: number[] = [];
  const missing: number[] = [];
  for (const number of numbers) {
    const node = raw.data.items[itemAlias(number)] ?? null;
    if (node === null) missing.push(number);
    else if (node.__typename === 'PullRequest') pullRequests.push(number);
    else
      items.push(
        mapSubIssue(
          { ...node, number },
          raw.data.viewer.login,
          'checklist',
          null,
          (item) => links.get(item) ?? [],
        ),
      );
  }
  return { items, pullRequests, missing };
}

/** Most numbers one `epic.items` read takes, as many as a snapshot lists sub-issues. */
const EPIC_ITEMS_LIMIT = 100;

/**
 * The `epic.items` read: one `gh api graphql` with an alias for each of `numbers`, in the order
 * given, and the snapshot's output cap. `headRefPrefix` works as in {@link epicSnapshotRead}.
 * @internal
 */
export function epicItemsRead(
  repo: GithubRepo,
  numbers: unknown,
  headRefPrefix?: unknown,
): GithubReadSpec<RawEpicItemsResponse, GithubEpicItems> {
  if (!Array.isArray(numbers) || !numbers.length || numbers.length > EPIC_ITEMS_LIMIT)
    throw new Error(
      `epic.items numbers must be an array of 1 to ${String(EPIC_ITEMS_LIMIT)} issue numbers.`,
    );
  const wanted = numbers.map((number) => positiveInteger(number, 'epic.items number'));
  if (new Set(wanted).size < wanted.length) throw new Error('epic.items numbers must not repeat.');
  const prefix =
    headRefPrefix === undefined
      ? undefined
      : headRefPrefixOf(headRefPrefix, 'epic.items headRefPrefix');
  return {
    op: 'epic.items',
    argv: graphqlArgv(repo, epicItemsQuery(wanted, prefix !== undefined), false, {}, {}),
    schema: epicItemsResponseSchema(wanted, prefix !== undefined),
    // gh exits 1 when the response carries errors, and still prints it; the schema decides.
    okExitCodes: [0, 1],
    maxOutputBytes: EPIC_SNAPSHOT_MAX_OUTPUT_BYTES,
    map: (raw) => mapEpicItems(raw, wanted, prefix),
  };
}

/**
 * The issues the epic's checklist names that are not its sub-issues, in checklist order: every line
 * for an epic without sub-issues, none when the two lists agree. Read them with `gh.epic.items`, at
 * most 100 a call, and combine the result with {@link withChecklistItems}.
 */
export function checklistOnly(snapshot: GithubEpicSnapshot): number[] {
  const subIssues = new Set(
    [...ownItems(snapshot).values()]
      .filter((item) => item.origin === 'sub-issue')
      .map((item) => item.number),
  );
  return snapshot.checklist.map((line) => line.number).filter((number) => !subIssues.has(number));
}

/**
 * The snapshot with the issues only its checklist names as items too, from one or more `gh.epic.items`
 * results for {@link checklistOnly}: every line that names an issue, in checklist order, then the
 * sub-issues the checklist does not name, in GitHub's order. An issue counts whatever its parent.
 * The items of a `task-list` snapshot, which know only their checkbox, are replaced by the issues.
 * A line that names a pull request or nothing readable stays in `checklist` with `isItem: false`, so
 * {@link nextTicket} still reports it when it is unchecked. `source` stays as it was; an item's
 * `origin` says where it comes from. Throws when a number was not read, rather than leaving a ticket
 * out.
 */
export function withChecklistItems(
  snapshot: GithubEpicSnapshot,
  ...reads: readonly GithubEpicItems[]
): GithubEpicSnapshot {
  const wanted = checklistOnly(snapshot);
  const added = new Map(
    reads.flatMap((read) => read.items).map((item) => [item.number, item] as const),
  );
  const unreadable = new Set(reads.flatMap((read) => [...read.pullRequests, ...read.missing]));
  const unread = wanted.filter((number) => !added.has(number) && !unreadable.has(number));
  if (unread.length)
    throw new Error(
      `The checklist of epic #${String(snapshot.epic.number)} names ${unread.map((n) => `#${String(n)}`).join(', ')}, which the epic.items results do not cover; read every number checklistOnly returns.`,
    );
  const own = ownItems(snapshot);
  const only = new Set(wanted);
  const listed = snapshot.checklist.flatMap((line) => {
    const item = only.has(line.number) ? added.get(line.number) : own.get(line.number);
    return item === undefined ? [] : [{ ...item, checked: line.checked }];
  });
  const numbers = new Set(listed.map((item) => item.number));
  const rest = snapshot.items.filter(
    (item) =>
      item.origin === 'sub-issue' &&
      !(sameRepository(item.repository, snapshot.repository) && numbers.has(item.number)),
  );
  const items = [...listed, ...rest];
  return {
    ...snapshot,
    // A sub-issue the snapshot itself is missing must stay missed, so nextTicket still refuses it.
    total:
      items.length +
      (snapshot.source === 'sub-issues' ? snapshot.total - snapshot.items.length : 0),
    checklist: snapshot.checklist.map((line) => ({ ...line, isItem: numbers.has(line.number) })),
    items,
  };
}

// ---------------------------------------------------------------------------------------------
// Selector

/**
 * An item's status, in precedence order for an open item: `in-flight` (a linked pull request is
 * open, drafts included), `close-split` (split, and every slice is closed), `split` (a slice is
 * open), `held` (a hold label), `waiting` (an open or unknown dependency), `ready`. A closed item
 * is `done`.
 */
export type GithubEpicItemStatus =
  'done' | 'in-flight' | 'close-split' | 'split' | 'held' | 'waiting' | 'ready';

/**
 * Why `nextTicket` did not pick an open item: its status (`in-flight`, `close-split` and `ready`
 * when it ranks after the pick), `other-repository` for a sub-issue of another repository (the
 * client reads one repository, so it is never picked), or `not-a-sub-issue` for an unchecked
 * checklist line whose number is not one of the snapshot's items: not a sub-issue or, after
 * {@link withChecklistItems}, not a readable issue.
 */
export type NextTicketSkipReason =
  | 'in-flight'
  | 'close-split'
  | 'split'
  | 'held'
  | 'waiting'
  | 'ready'
  | 'other-repository'
  | 'not-a-sub-issue';

/** The state of an issue outside the snapshot, such as a `gh.issue.view` result. */
export interface NextTicketOutsideIssue {
  /** Issue number in the snapshot's repository. */
  readonly number: number;
  /** `OPEN` or `CLOSED`; only `CLOSED` resolves a dependency or slice. */
  readonly state: string;
}

/** Options of {@link nextTicket}. */
export interface NextTicketPolicy {
  /** `listing` (default): the snapshot's item order. `number`: ascending issue number. */
  readonly order?: 'listing' | 'number';
  /** Labels that hold an item back, compared case-insensitively; default `blocked`, `needs-decision`, `on-hold`. */
  readonly holdLabels?: readonly string[];
  /**
   * States of dependencies and slices outside the snapshot, such as `gh.issue.view` results for
   * the numbers {@link outsideReferences} returns. A reference neither the snapshot nor this list
   * knows counts as open.
   */
  readonly outside?: readonly NextTicketOutsideIssue[];
  /** See {@link PreferredTicketPolicy}, which gives `prefer`. */
  readonly prefer?: undefined;
}

/** Options of {@link nextTicket} for a ticket the caller has already chosen. */
export interface PreferredTicketPolicy extends Omit<NextTicketPolicy, 'prefer'> {
  /** The number of the ticket to pick, an item of the snapshot's own repository. */
  readonly prefer: number;
}

/** The item `nextTicket` picked. */
export interface NextTicketPick {
  /** Issue number. */
  readonly number: number;
  /** Title. */
  readonly title: string;
  /** Web URL, or null for a `task-list` item. */
  readonly url: string | null;
  /** `in-flight`, `close-split` or `ready`. */
  readonly status: 'in-flight' | 'close-split' | 'ready';
  /** Numbers of its open linked pull requests (for `in-flight`). */
  readonly pullRequests: readonly number[];
  /** Its open slices: always empty, since a split item with open slices is never picked. */
  readonly openSlices: readonly number[];
}

/** An open item `nextTicket` did not pick, and why. */
export interface NextTicketSkip {
  /** Issue number. */
  readonly number: number;
  /** Title, or the checklist line's text for `not-a-sub-issue`. */
  readonly title: string;
  /** Why it was not picked. */
  readonly reason: NextTicketSkipReason;
  /** Its open or unknown dependencies, for `waiting`. */
  readonly waitingOn?: readonly number[];
  /** Its open or unknown slices, for `split`. */
  readonly openSlices?: readonly number[];
  /** Its open linked pull requests, for `in-flight`. */
  readonly pullRequests?: readonly number[];
}

/** What {@link nextTicket} decided. */
export interface NextTicketResult {
  /** The next item to work on, or null. */
  readonly pick: NextTicketPick | null;
  /** Every other open item, in the chosen order, then unchecked checklist lines that are not items. */
  readonly skipped: readonly NextTicketSkip[];
  /** True when there is no pick and nothing is skipped: every item is closed. */
  readonly done: boolean;
}

/** The item a {@link PreferredTicketPolicy} names, whatever its status. */
export interface PreferredTicketPick extends Omit<NextTicketPick, 'status' | 'openSlices'> {
  /** Its own status, such as `held` or `waiting`: naming a ticket does not make it ready. */
  readonly status: Exclude<GithubEpicItemStatus, 'done'>;
  /** Its open or unknown slices (for `split`). */
  readonly openSlices: readonly number[];
  /** Its open or unknown dependencies (for `waiting`). */
  readonly waitingOn: readonly number[];
}

/** What {@link nextTicket} decided about a named ticket. */
export interface PreferredTicketResult {
  /** The named item when `preferred` is `open`, else null: another item is never picked instead. */
  readonly pick: PreferredTicketPick | null;
  /**
   * Whether the named ticket is an `open` item of the epic, a `closed` one, or `absent`: not an item,
   * another repository's sub-issue, or only a checklist line.
   */
  readonly preferred: 'open' | 'closed' | 'absent';
  /** Every other open item, as in {@link NextTicketResult}, the default choice included. */
  readonly skipped: readonly NextTicketSkip[];
  /** True when every item is closed. */
  readonly done: boolean;
}

const DEFAULT_HOLD_LABELS = ['blocked', 'needs-decision', 'on-hold'] as const;
const isClosedState = (state: string): boolean => state.toUpperCase() === 'CLOSED';

interface Assessed {
  readonly item: GithubEpicItem;
  readonly status: Exclude<GithubEpicItemStatus, 'done'> | 'other-repository';
  readonly waitingOn: readonly number[];
  readonly openSlices: readonly number[];
  readonly pullRequests: readonly number[];
}

function validPolicy(policy: NextTicketPolicy | PreferredTicketPolicy): {
  readonly prefer: number | null;
  readonly order: 'listing' | 'number';
  readonly hold: ReadonlySet<string>;
  readonly outside: readonly NextTicketOutsideIssue[];
} {
  const order: unknown = policy.order ?? 'listing';
  if (order !== 'listing' && order !== 'number')
    throw new Error('nextTicket order must be listing or number.');
  const holdLabels: unknown = policy.holdLabels ?? DEFAULT_HOLD_LABELS;
  if (!Array.isArray(holdLabels) || !holdLabels.every((label) => typeof label === 'string'))
    throw new Error('nextTicket holdLabels must be an array of strings.');
  const outside: unknown = policy.outside ?? [];
  if (
    !Array.isArray(outside) ||
    !outside.every(
      (issue: unknown) =>
        typeof issue === 'object' &&
        issue !== null &&
        typeof Reflect.get(issue, 'number') === 'number' &&
        typeof Reflect.get(issue, 'state') === 'string',
    )
  )
    throw new Error('nextTicket outside must be an array of { number, state }.');
  return {
    prefer:
      policy.prefer === undefined ? null : positiveInteger(policy.prefer, 'nextTicket prefer'),
    order,
    hold: new Set(holdLabels.map((label: string) => label.toLowerCase())),
    outside: outside as NextTicketOutsideIssue[],
  };
}

/** The snapshot's own-repository items by number. */
function ownItems(snapshot: GithubEpicSnapshot): Map<number, GithubEpicItem> {
  return new Map(
    snapshot.items
      .filter((item) => sameRepository(item.repository, snapshot.repository))
      .map((item) => [item.number, item]),
  );
}

/**
 * Pick the next item of an epic, pure and explainable. Each open item gets a status (see
 * {@link GithubEpicItemStatus}); the pick is the first `in-flight` item in order, else the first
 * `close-split`, else the first `ready`, so work under way finishes before new work starts. Every
 * other open item is listed in `skipped` with its reason. Dependencies and slices resolve from the
 * snapshot's items, then from `policy.outside`; an unknown one counts as open. Assignees are
 * ignored. Throws when the snapshot holds fewer items than its `total`, rather than reporting an
 * incomplete epic as done.
 *
 * With `policy.prefer`, the pick is the named ticket when it is an open item, with its own status,
 * and null otherwise, with `preferred` saying whether it is closed or absent.
 */
export function nextTicket(
  snapshot: GithubEpicSnapshot,
  policy: PreferredTicketPolicy,
): PreferredTicketResult;
/** Pick the next item in the selector's own order. */
export function nextTicket(
  snapshot: GithubEpicSnapshot,
  policy?: NextTicketPolicy,
): NextTicketResult;
export function nextTicket(
  snapshot: GithubEpicSnapshot,
  policy: NextTicketPolicy | PreferredTicketPolicy = {},
): NextTicketResult | PreferredTicketResult {
  if (snapshot.items.length < snapshot.total)
    throw new Error(
      `The epic snapshot of #${String(snapshot.epic.number)} holds ${String(snapshot.items.length)} items but counts ${String(snapshot.total)}; it is incomplete, so no ticket is picked.`,
    );
  const { prefer, order, hold, outside } = validPolicy(policy);
  const own = ownItems(snapshot);
  const outsideStates = new Map(outside.map((issue) => [issue.number, issue.state]));
  const isOpen = (number: number): boolean => {
    const state = own.get(number)?.state ?? outsideStates.get(number);
    return state === undefined || !isClosedState(state);
  };
  const items =
    order === 'number'
      ? [...snapshot.items].sort((a, b) => a.number - b.number)
      : [...snapshot.items];
  const assessed: Assessed[] = items
    .filter((item) => item.state === 'OPEN')
    .map((item) => {
      const pullRequests = item.pullRequests
        .filter((pr) => pr.state === 'OPEN')
        .map((pr) => pr.number);
      const openSlices = (item.split ?? []).filter(isOpen);
      const waitingOn = [
        ...new Set([
          ...item.dependsOn.filter(isOpen),
          ...item.blockedBy
            .filter((blocker) => !isClosedState(blocker.state))
            .map((blocker) => blocker.number),
        ]),
      ];
      const status: Assessed['status'] = !sameRepository(item.repository, snapshot.repository)
        ? 'other-repository'
        : pullRequests.length
          ? 'in-flight'
          : item.split?.length
            ? openSlices.length
              ? 'split'
              : 'close-split'
            : item.labels.some((label) => hold.has(label.toLowerCase()))
              ? 'held'
              : waitingOn.length
                ? 'waiting'
                : 'ready';
      return { item, status, waitingOn, openSlices, pullRequests };
    });
  const named = prefer === null ? undefined : own.get(prefer);
  const chosen =
    prefer !== null
      ? assessed.find((entry) => entry.item === named)
      : (assessed.find((entry) => entry.status === 'in-flight') ??
        assessed.find((entry) => entry.status === 'close-split') ??
        assessed.find((entry) => entry.status === 'ready'));
  const skipped: NextTicketSkip[] = assessed
    .filter((entry) => entry !== chosen)
    .map(({ item, status, waitingOn, openSlices, pullRequests }) => ({
      number: item.number,
      title: item.title,
      reason: status,
      ...(status === 'waiting' ? { waitingOn } : {}),
      ...(status === 'split' ? { openSlices } : {}),
      ...(status === 'in-flight' ? { pullRequests } : {}),
    }));
  for (const line of snapshot.checklist)
    if (!line.isItem && !line.checked)
      skipped.push({ number: line.number, title: line.title, reason: 'not-a-sub-issue' });
  const done = chosen === undefined && skipped.length === 0;
  const pick = chosen && {
    number: chosen.item.number,
    title: chosen.item.title,
    url: chosen.item.url,
    pullRequests: chosen.pullRequests,
    openSlices: chosen.openSlices,
  };
  if (prefer === null)
    return {
      pick: pick ? { ...pick, status: chosen.status as NextTicketPick['status'] } : null,
      skipped,
      done,
    };
  return {
    pick: pick
      ? {
          ...pick,
          status: chosen.status as PreferredTicketPick['status'],
          waitingOn: chosen.status === 'waiting' ? chosen.waitingOn : [],
        }
      : null,
    preferred: named === undefined ? 'absent' : pick ? 'open' : 'closed',
    skipped,
    done,
  };
}

/**
 * The dependencies and slices of the snapshot's open items that are not themselves items, sorted
 * and unique: read their states (for example with `gh.issue.view`) and pass them to
 * {@link nextTicket} as `policy.outside`, so the snapshot stays one command and the selector pure.
 * Sub-issues of other repositories are never picked, so their references are left out.
 */
export function outsideReferences(snapshot: GithubEpicSnapshot): number[] {
  const own = ownItems(snapshot);
  const found = new Set<number>();
  for (const item of snapshot.items) {
    if (item.state !== 'OPEN' || !sameRepository(item.repository, snapshot.repository)) continue;
    for (const number of [...item.dependsOn, ...(item.split ?? [])])
      if (!own.has(number)) found.add(number);
  }
  return [...found].sort((a, b) => a - b);
}
