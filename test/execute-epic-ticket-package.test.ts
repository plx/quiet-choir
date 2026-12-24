// The pure rules of the execute-epic-ticket package (packages/execute-epic-ticket.quiet-choir,
// #590), ported from the native execute-epic-ticket script and its epic.mjs helper.
import { describe, expect, it, vi } from 'vitest';
import {
  branchName,
  candidates,
  closeReason,
  counts,
  filingKey,
  firstSentence,
  holdLabels,
  homeItems,
  implementerSlot,
  insertAfter,
  isRepoPull,
  itemStatuses,
  landingNotes,
  ledgerLine,
  linkedPull,
  prBody,
  SETTLED,
  shaCommits,
  slugify,
  stillHeld,
  tickBody,
  unsettled,
  waitingHeadline,
  withDependency,
  withFollowups,
  type EpicItem,
  type Selection,
  type TicketPick,
} from '../packages/execute-epic-ticket.quiet-choir/lib/policy.js';
import { epicFencedLines } from '../src/integrations/github.js';

// The contracts, prompts and state renderers import `quiet-choir`, which resolves to dist/, and npm
// run check typechecks and tests before it builds. So the import maps to src/ here, and those
// modules load by a computed specifier the root typecheck does not follow; the package's own
// typecheck covers them.
vi.mock('quiet-choir', () => import('../src/index.js'));
vi.mock('quiet-choir/github', () => import('../src/integrations/github.js'));
const load = async <T>(name: string): Promise<T> => {
  const url = new URL(`../packages/execute-epic-ticket.quiet-choir/${name}.ts`, import.meta.url);
  return (await import(url.href)) as T;
};
interface Parser {
  safeParse(value: unknown): { success: boolean; error?: { issues: { message: string }[] } };
}
const { EpicTicketInput, Implemented } = await load<{
  EpicTicketInput: Parser & { parse(value: unknown): Record<string, unknown> };
  Implemented: (ids: [string, ...string[]]) => Parser;
}>('contracts');
type Render = (params: Record<string, unknown>) => { text: string };
const { prompts } = await load<{
  prompts: {
    FollowupsSection: Render;
    SplitComment: Render;
    CloseSplitComment: Render;
    DecisionComment: Render;
  };
}>('prompts');
const { renderEpic, renderItemsTable } = await load<{
  renderEpic: (
    epic: { number: number; title: string; state: string; url: string; body: string },
    items: readonly EpicItem[],
    statuses: ReadonlyMap<number, string>,
    at: string,
    repository: string,
    outside: readonly { number: number; state: string }[],
  ) => string;
  renderItemsTable: (
    items: readonly EpicItem[],
    statuses: ReadonlyMap<number, string>,
    repository: string,
    outside: readonly { number: number; state: string }[],
  ) => string;
}>('lib/state');
const { parseSplit } = await import('../src/integrations/github.js');

const repo = 'acme/widgets';
const item = (number: number, fields: Partial<EpicItem> = {}): EpicItem => ({
  number,
  repository: repo,
  title: `Ticket ${String(number)}`,
  state: 'OPEN',
  labels: [],
  checked: false,
  dependsOn: [],
  blockedBy: [],
  pullRequests: [],
  split: null,
  ...fields,
});
const items: EpicItem[] = [
  item(1, { state: 'CLOSED', checked: true }),
  item(2, { pullRequests: [{ number: 20, state: 'OPEN' }] }),
  item(3, { labels: ['needs-decision'] }),
  item(4, { dependsOn: [9] }),
  item(5),
  item(6),
  item(7, { split: [70, 71] }),
];
const selection: Selection = {
  pick: { number: 2, title: 'Ticket 2', status: 'in-flight', pullRequests: [20], openSlices: [] },
  skipped: [
    { number: 3, title: 'Ticket 3', reason: 'held' },
    { number: 4, title: 'Ticket 4', reason: 'waiting', waitingOn: [9] },
    { number: 5, title: 'Ticket 5', reason: 'ready' },
    { number: 6, title: 'Ticket 6', reason: 'ready' },
    { number: 7, title: 'Ticket 7', reason: 'split', openSlices: [71] },
    { number: 8, title: 'Ticket 8', reason: 'not-a-sub-issue' },
  ],
  done: false,
};

describe('holdLabels', () => {
  it('replaces the defaults (#739) but keeps the label the workflow sets with a question', () => {
    expect(holdLabels()).toEqual(['blocked', 'needs-decision', 'on-hold']);
    expect(holdLabels(['discussion-needed'])).toEqual(['discussion-needed', 'needs-decision']);
    expect(holdLabels(['needs-decision', 'parked'])).toEqual(['needs-decision', 'parked']);
    expect(holdLabels([])).toEqual(['needs-decision']);
  });
});

/** What `nextTicket` answers when the run names an open ticket, with `selection`'s others skipped. */
const named = (pick: Pick<TicketPick, 'number' | 'status'> & Partial<TicketPick>): Selection => ({
  pick: { title: `Ticket ${String(pick.number)}`, pullRequests: [], openSlices: [], ...pick },
  preferred: 'open',
  skipped: selection.skipped.filter((skip) => skip.number !== pick.number),
  done: false,
});

describe('homeItems', () => {
  it("keeps the epic repository's items, so a foreign sub-issue's number answers for nothing", () => {
    const foreign = item(9, {
      repository: 'other/repo',
      state: 'CLOSED',
      labels: ['blocked'],
      split: [90],
    });
    const local = item(9, { repository: 'Acme/Widgets', labels: ['needs-decision'], split: [91] });
    const mixed = [foreign, local];
    const sel = named({ number: 9, status: 'held' });
    expect(homeItems(mixed, repo)).toEqual([local]);
    expect(candidates(sel, homeItems(mixed, repo), 9, 3)).toMatchObject([
      { number: 9, status: 'held', labels: ['needs-decision'], split: [91] },
    ]);
    // Unfiltered, the foreign item answers first, which is the defect this guards against.
    expect(candidates(sel, mixed, 9, 3)).toMatchObject([{ labels: ['blocked'], split: [90] }]);
  });
});

describe('isRepoPull', () => {
  it("accepts only the repository's own pull request URLs", () => {
    expect(isRepoPull('https://github.com/acme/widgets/pull/20', repo)).toBe(true);
    expect(isRepoPull('https://github.com/Acme/Widgets/pull/20', repo)).toBe(true);
    expect(isRepoPull('https://github.com/other/widgets/pull/20', repo)).toBe(false);
    expect(isRepoPull('https://github.com/acme/widgets-old/pull/20', repo)).toBe(false);
    expect(isRepoPull('https://github.com/acme/widgets/issues/20', repo)).toBe(false);
    expect(isRepoPull('https://ghe.example/acme/widgets/pull/3', 'ghe.example/acme/widgets')).toBe(
      true,
    );
  });
});

describe('linkedPull', () => {
  const local = { number: 12, state: 'OPEN', url: 'https://github.com/acme/widgets/pull/12' };
  const closedForeign = {
    number: 12,
    state: 'CLOSED',
    url: 'https://github.com/other/gadgets/pull/12',
  };
  const openForeign = { ...closedForeign, state: 'OPEN' };

  it('resolves to the open pull request of the repository, past a closed foreign one', () => {
    const linked = item(3, { pullRequests: [closedForeign, openForeign, local] });
    expect(linkedPull(linked, 12, repo)).toBe(local);
    expect(linkedPull(item(3, { pullRequests: [closedForeign, local] }), 12, repo)).toBe(local);
  });

  it('keeps an open foreign pull request so its URL can be named, and finds none otherwise', () => {
    expect(linkedPull(item(3, { pullRequests: [openForeign] }), 12, repo)).toBe(openForeign);
    expect(linkedPull(item(3, { pullRequests: [closedForeign] }), 12, repo)).toBeUndefined();
    expect(linkedPull(item(3, { pullRequests: [local] }), 13, repo)).toBeUndefined();
  });
});

describe('candidates', () => {
  it('is the pick, then later ready tickets, capped by maxCandidates', () => {
    expect(candidates(selection, items, null, 3).map((c) => c.number)).toEqual([2, 5, 6]);
    expect(candidates(selection, items, null, 2).map((c) => c.number)).toEqual([2, 5]);
    expect(candidates(selection, items, null, 1).map((c) => c.number)).toEqual([2]);
  });

  it('is empty without a pick', () => {
    expect(candidates({ pick: null, skipped: [], done: true }, items, null, 3)).toEqual([]);
  });

  it('is only the named ticket, with its own status and what its dispatch reads', () => {
    const only = (pick: Parameters<typeof named>[0]) =>
      candidates(named(pick), items, pick.number, 3);
    expect(only({ number: 6, status: 'ready' })).toMatchObject([{ status: 'ready', pr: null }]);
    expect(only({ number: 2, status: 'in-flight', pullRequests: [20] })).toMatchObject([
      { number: 2, status: 'in-flight', pr: 20 },
    ]);
    expect(only({ number: 4, status: 'waiting', waitingOn: [9] })).toMatchObject([
      { number: 4, status: 'waiting', waitingOn: [9] },
    ]);
    expect(only({ number: 7, status: 'split', openSlices: [71] })).toMatchObject([
      { number: 7, status: 'split', openSlices: [71], split: [70, 71] },
    ]);
  });

  it('is the named ticket as closed when it is, and nothing for one the epic lacks', () => {
    const none = { pick: null, skipped: selection.skipped, done: false };
    expect(candidates({ ...none, preferred: 'closed' }, items, 1, 3)).toMatchObject([
      { number: 1, title: 'Ticket 1', status: 'closed', pr: null },
    ]);
    expect(candidates({ ...none, preferred: 'absent' }, items, 99, 3)).toEqual([]);
  });

  it('keeps a named held ticket held, with its labels for the decision rule', () => {
    const [held] = candidates(named({ number: 3, status: 'held' }), items, 3, 3);
    expect(held).toMatchObject({ number: 3, status: 'held', labels: ['needs-decision'] });
    expect(held && stillHeld(held, null)).toBe(true);
    expect(held && stillHeld(held, 'Use the system palette.')).toBe(false);
    expect(stillHeld({ status: 'held', labels: ['on-hold'] }, 'An answer.')).toBe(true);
    expect(stillHeld({ status: 'ready', labels: [] }, null)).toBe(false);
  });
});

describe('counts and headlines', () => {
  it('counts the items by state and status', () => {
    expect(counts(items, selection)).toEqual({
      total: 7,
      open: 6,
      closed: 1,
      ready: 2,
      inFlight: 1,
      waiting: 1,
      held: 1,
      split: 1,
    });
    // A named held ticket is the pick, and still counts as held.
    expect(counts(items, named({ number: 3, status: 'held' }))).toMatchObject({
      held: 1,
      ready: 2,
      waiting: 1,
    });
  });

  it('lists every skipped item and its open dependencies in the stalled headline', () => {
    expect(
      waitingHeadline(10, {
        pick: null,
        skipped: [
          { number: 4, title: 'x', reason: 'waiting', waitingOn: [9, 11] },
          { number: 3, title: 'y', reason: 'held' },
        ],
        done: false,
      }),
    ).toBe('Nothing in #10 is ready: #4 waiting on #9, #11; #3 held.');
  });

  it('gives the first sentence of a rationale and the close reason of a verdict', () => {
    expect(firstSentence('Already done in #8. Tests cover it.')).toBe('Already done in #8');
    expect(closeReason('already-done')).toBe('completed');
    expect(closeReason('no-longer-applies')).toBe('not_planned');
  });
});

describe('slugify and branchName', () => {
  it('slugifies a table of titles as the native script did', () => {
    const cases: [string, string][] = [
      ['Add the widget', 'add-the-widget'],
      [
        "runner.ts: replace effect()'s 15 positional parameters with an EffectSpec",
        'runner-ts-replace-effect-s-15-positional',
      ],
      [
        'Port execute-epic-ticket from a native Workflow script to a quiet-choir package',
        'port-execute-epic-ticket-from-a-native',
      ],
      ['  --leading and trailing--  ', 'leading-and-trailing'],
      ['!!!', 'issue'],
      ['', 'issue'],
      ['abcdefghij-abcdefghij-abcdefghij-abcdefgh-xyz', 'abcdefghij-abcdefghij-abcdefghij'],
      [
        'abcdefghijabcdefghijabcdefghijabcdefghijabcdefghij',
        'abcdefghijabcdefghijabcdefghijabcdefghij',
      ],
      ['Ünïcödé títle with 日本語', 'n-c-d-t-tle-with'],
    ];
    for (const [title, slug] of cases) expect(slugify(title)).toBe(slug);
  });

  it('names a new ticket branch epic-E/N-slug, the native convention', () => {
    expect(
      branchName(
        576,
        590,
        'Port execute-epic-ticket from a native Workflow script to a quiet-choir package',
      ),
    ).toBe('epic-576/590-port-execute-epic-ticket-from-a-native');
  });

  it('names it <prefix>N-slug with a configured branch prefix (#739)', () => {
    expect(branchName(4, 5, 'Fix the runtime lease', 'plx/issue-')).toBe(
      'plx/issue-5-fix-the-runtime-lease',
    );
  });
});

describe('implementerSlot', () => {
  it('picks the surgeon for subtle or large plans and honors the override', () => {
    expect(implementerSlot({ complexity: 'mechanical', size: 'small' }, 'auto')).toBe('mechanic');
    expect(implementerSlot({ complexity: 'mechanical', size: 'medium' }, 'auto')).toBe('mechanic');
    expect(implementerSlot({ complexity: 'mechanical', size: 'large' }, 'auto')).toBe('surgeon');
    expect(implementerSlot({ complexity: 'subtle', size: 'small' }, 'auto')).toBe('surgeon');
    expect(implementerSlot({ complexity: 'subtle', size: 'large' }, 'mechanic')).toBe('mechanic');
    expect(implementerSlot({ complexity: 'mechanical', size: 'small' }, 'surgeon')).toBe('surgeon');
  });
});

describe('unsettled and shaCommits', () => {
  const criterion = (id: string, status: string, commit = '') => ({
    id,
    status,
    commit,
    evidence: `evidence for ${id}`,
  });

  it('settles done, verify-on-pr and deviation only', () => {
    expect([...SETTLED].sort()).toEqual(['deviation', 'done', 'verify-on-pr']);
    expect(
      unsettled(
        ['a1', 'a2', 'a3', 'a4', 'a5'],
        [
          criterion('a1', 'done'),
          criterion('a2', 'verify-on-pr'),
          criterion('a3', 'deviation'),
          criterion('a4', 'partial'),
        ],
      ),
    ).toEqual([
      { id: 'a4', status: 'partial', evidence: 'evidence for a4' },
      { id: 'a5', status: 'not reported', evidence: '' },
    ]);
  });

  it('verifies commit-shaped values only, once each', () => {
    expect(
      shaCommits([
        criterion('a1', 'done', 'abc1234'),
        criterion('a2', 'done', ' abc1234 '),
        criterion('a3', 'done', 'already on main (#138)'),
        criterion('a4', 'done', ''),
        criterion('a5', 'done', '0123456789abcdef0123456789abcdef01234567'),
      ]),
    ).toEqual(['abc1234', '0123456789abcdef0123456789abcdef01234567']);
  });

  it('constrains reported criterion ids to the plan', () => {
    const schema = Implemented(['a1', 'a2']);
    const report = (id: string) => ({
      criteria: [{ id, status: 'done', commit: '', evidence: '' }],
      deviations: [],
      followups: [],
      notes: [],
    });
    expect(schema.safeParse(report('a2')).success).toBe(true);
    expect(schema.safeParse(report('a3')).success).toBe(false);
  });
});

describe('PR and issue bodies', () => {
  const footer = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';
  const section = prompts.FollowupsSection({
    epic: 50,
    items: [
      { number: 51, title: 'Theme the widget' },
      { number: 52, title: null },
    ],
  }).text;

  it('renders the follow-up section', () => {
    expect(section).toBe('Follow-ups filed under #50:\n\n- #51 Theme the widget\n- #52\n');
  });

  it('places the follow-ups before the footer, or appends them without one', () => {
    expect(withFollowups(`Closes #9.\n\nBody.\n\n${footer}\n`, section, footer)).toBe(
      `Closes #9.\n\nBody.\n\nFollow-ups filed under #50:\n\n- #51 Theme the widget\n- #52\n\n${footer}\n`,
    );
    expect(withFollowups('Closes #9.\n\nBody.\n', section, footer)).toBe(
      'Closes #9.\n\nBody.\n\nFollow-ups filed under #50:\n\n- #51 Theme the widget\n- #52',
    );
    expect(withFollowups('Body.', '', footer)).toBe('Body.');
  });

  it('makes a PR body close exactly its ticket and name the epic', () => {
    expect(prBody('Closes #9.\nPart of #7.\n\nBody.', 9, 7, repo)).toBe(
      'Closes #9.\nPart of #7.\n\nBody.',
    );
    expect(prBody('Fixes #3 and closes #9.', 9, 7, repo)).toBe(
      'Refs #3 and closes #9.\n\nPart of #7.\n',
    );
    expect(prBody('Body only.', 9, 7, repo)).toBe('Body only.\n\nCloses #9.\n\nPart of #7.\n');
  });

  it('normalizes qualified and URL closing references by repository', () => {
    // Another repository's #9 is not this ticket, and its closing keyword becomes Refs.
    expect(prBody('Fixes other/repo#9. Part of #7.', 9, 7, repo)).toBe(
      'Refs other/repo#9. Part of #7.\n\nCloses #9.\n',
    );
    // A qualified own reference closes the ticket; one naming the epic counts as a mention.
    expect(prBody('Closes Acme/Widgets#9. Part of acme/widgets#7.', 9, 7, repo)).toBe(
      'Closes Acme/Widgets#9. Part of acme/widgets#7.',
    );
    expect(prBody('Fixes acme/widgets#10 and closes #9. Part of #7.', 9, 7, repo)).toBe(
      'Refs acme/widgets#10 and closes #9. Part of #7.',
    );
    expect(
      prBody('Resolves https://github.com/acme/widgets/issues/10. Part of #7.', 9, 7, repo),
    ).toBe('Refs https://github.com/acme/widgets/issues/10. Part of #7.\n\nCloses #9.\n');
    expect(prBody('Fixes: https://github.com/acme/widgets/issues/9\n\nBody.', 9, 7, repo)).toBe(
      'Fixes: https://github.com/acme/widgets/issues/9\n\nBody.\n\nPart of #7.\n',
    );
  });

  it('keys what a run files by the ticket and exact title, and the follow-up epic by title', () => {
    const slice = { kind: 'slice', epic: 7, ticket: 9 } as const;
    const key = filingKey(slice, 'Registry');
    expect(key).toMatch(/^execute-epic-ticket\/slice\/7\/9\/[0-9a-f]{16}$/);
    expect(filingKey(slice, 'Registry')).toBe(key);
    const others = [
      filingKey(slice, 'registry'),
      filingKey({ ...slice, ticket: 10 }, 'Registry'),
      filingKey({ ...slice, kind: 'followup' }, 'Registry'),
      filingKey({ kind: 'followup-epic' }, 'Registry'),
    ];
    expect(new Set([key, ...others]).size).toBe(5);
    expect(others[3]).toMatch(/^execute-epic-ticket\/followup-epic\/[0-9a-f]{16}$/);
  });

  it('adds the dependency line to a slice that depends on the previous one', () => {
    expect(withDependency('## Summary\n\nA loader.\n', 21)).toBe(
      '## Summary\n\nA loader.\n\nDepends on #21.',
    );
    expect(withDependency('Body', undefined)).toBe('Body');
  });

  it('writes a split marker at column 0 that parseSplit reads back', () => {
    const text = prompts.SplitComment({
      issueComment: 'Too large for one PR.',
      slices: [21, 22],
      rationale: 'The loader needs the registry.',
    }).text;
    expect(text).toContain('Slices: #21, #22. This ticket closes when they have all landed.');
    expect(text).toMatch(/^<!-- epic:split 21,22 -->$/m);
    expect(parseSplit([{ author: 'epic-bot', body: text }], 'epic-bot', 9)).toEqual([21, 22]);
    expect(parseSplit([{ author: 'someone', body: text }], 'epic-bot', 9)).toBeNull();
  });

  it('renders the close-split and decision comments on one line', () => {
    expect(prompts.CloseSplitComment({ slices: [21, 22] }).text).toBe(
      'All slices of this ticket have landed (#21, #22); closing.',
    );
    expect(prompts.DecisionComment({ decision: 'Use the system palette.' }).text).toBe(
      '**Decision** (from the maintainer): Use the system palette.',
    );
  });
});

describe('tickBody', () => {
  const body = [
    '## Items',
    '',
    '- [x] #1 Done',
    '- [ ] #2 Next',
    '  - [ ] #3 Nested',
    '```',
    '- [ ] #4 In a fence',
    '```',
    '- [ ] `#5` code then #6 real',
  ].join('\n');

  const tick = (text: string, number: number): string | null =>
    tickBody(text, number, repo, epicFencedLines);

  it('ticks only the unchecked line of the ticket, keeping everything else', () => {
    expect(tick(body, 2)).toBe(body.replace('- [ ] #2', '- [x] #2'));
    expect(tick(body, 3)).toBe(body.replace('- [ ] #3', '- [x] #3'));
    expect(tick(body, 6)).toBe(body.replace('- [ ] `#5`', '- [x] `#5`'));
  });

  it('returns null when the ticket is already ticked, unlisted or only in a fence', () => {
    expect(tick(body, 1)).toBeNull();
    expect(tick(body, 4)).toBeNull();
    expect(tick(body, 5)).toBeNull();
    expect(tick(body, 99)).toBeNull();
  });

  it('keeps CRLF line endings and honors same-repository qualified references', () => {
    const crlf = '- [ ] acme/widgets#2 Next\r\n- [ ] other/repo#3 Other\r\n';
    expect(tick(crlf, 2)).toBe('- [x] acme/widgets#2 Next\r\n- [ ] other/repo#3 Other\r\n');
    expect(tick(crlf, 3)).toBeNull();
  });

  it('skips the lines the snapshot reads as fenced, in list items and block quotes', () => {
    const listed = '- ~~~md\n  - [ ] #5 example\n  ~~~\n- [ ] #5 real';
    expect(tick(listed, 5)).toBe('- ~~~md\n  - [ ] #5 example\n  ~~~\n- [x] #5 real');
    const quoted = '> ~~~\n> - [ ] #5 example\n- [ ] #5 real\n> ~~~';
    expect(tick(quoted, 5)).toBe('> ~~~\n> - [ ] #5 example\n- [x] #5 real\n> ~~~');
  });

  it('masks fenced code as the snapshot does, including an unclosed fence', () => {
    expect(epicFencedLines(['a', '~~~', 'b', '~~~', 'c', '```js', 'd'])).toEqual([
      false,
      true,
      true,
      true,
      false,
      true,
      true,
    ]);
    expect(epicFencedLines(['- ~~~md', '  - [ ] #5 example', '  ~~~', '- [ ] #5 real'])).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(epicFencedLines(['> ~~~', '> - [ ] #5 example', '- [ ] #5 real'])).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe('insertAfter', () => {
  const body = '## Items\n\n- [x] #1 Done\n- [ ] #2 Parent\n  - [ ] #3 Nested\n- [ ] #4 Later\n';
  const slices = [
    { number: 21, title: 'First slice' },
    { number: 22, title: 'Second\nslice' },
  ];

  const insert = (
    text: string,
    parent: number,
    entries: readonly { number: number; title: string }[],
  ): string | null => insertAfter(text, parent, entries, repo, epicFencedLines);

  it('places the slices after the parent and its nested items, in order', () => {
    expect(insert(body, 2, slices)).toBe(
      '## Items\n\n- [x] #1 Done\n- [ ] #2 Parent\n  - [ ] #3 Nested\n- [ ] #21 First slice\n- [ ] #22 Second slice\n- [ ] #4 Later\n',
    );
  });

  it('is idempotent, and finishes an insert an earlier attempt left partial', () => {
    const once = insert(body, 2, slices) ?? '';
    expect(insert(once, 2, slices)).toBeNull();
    const partial = body.replace('- [ ] #4', '- [ ] #21 First slice\n- [ ] #4');
    expect(insert(partial, 2, slices)).toBe(once);
  });

  it('appends after the last outer item, or under an Items heading, without the parent', () => {
    expect(insert('- [ ] #4 Later\n  - [ ] #5 Nested\n', 2, slices.slice(0, 1))).toBe(
      '- [ ] #4 Later\n  - [ ] #5 Nested\n- [ ] #21 First slice\n',
    );
    expect(insert('Intro.\n\n## Items\n', 2, slices.slice(0, 1))).toBe(
      'Intro.\n\n## Items\n\n- [ ] #21 First slice\n',
    );
    expect(insert('Intro.', 2, slices.slice(0, 1))).toBe(
      'Intro.\n\n## Items\n\n- [ ] #21 First slice\n',
    );
  });

  it('anchors at the real item, never at an example fenced in a list item or block quote', () => {
    const listed = '- ~~~md\n  - [ ] #5 example\n  ~~~\n- [ ] #5 real';
    expect(insert(listed, 5, slices.slice(0, 1))).toBe(`${listed}\n- [ ] #21 First slice`);
    const quoted = '> ~~~\n> - [ ] #5 example\n- [ ] #5 real\n> ~~~\n> code';
    expect(insert(quoted, 5, slices.slice(0, 1))).toBe(
      '> ~~~\n> - [ ] #5 example\n- [ ] #5 real\n- [ ] #21 First slice\n> ~~~\n> code',
    );
  });
});

describe('landingNotes and ledgerLine', () => {
  const facts = {
    standingNotes: ['Keep the API frozen.'],
    ticket: 9,
    epic: 7,
    plan: null,
    verifyOnPr: [],
    deviations: [],
  };

  it('adds the ticket note, and the verify-on-pr and deviation notes only when present', () => {
    const plain = landingNotes(facts);
    expect(plain).toHaveLength(2);
    expect(plain[0]).toBe('Keep the API frozen.');
    expect(plain[1]).toContain(
      'This PR implements #9 of epic #7 and was written by the execute-epic-ticket workflow. Judge it against',
    );
    const full = landingNotes({
      ...facts,
      verifyOnPr: [{ id: 'a2', check: 'CI job\nunder 10 minutes' }],
      deviations: [{ id: 'a3', reason: 'Measured 900 lines.' }],
    });
    expect(full).toHaveLength(4);
    expect(full[2]).toContain('[a2] CI job under 10 minutes');
    expect(full[3]).toContain('[a3] Measured 900 lines.');
    for (const note of full) expect(note).not.toContain('\n');
  });

  it('quotes the plan as background, because the child cannot read its file (#691)', () => {
    const plan = { approach: 'Add the widget,\nthen document it.', outOfScope: ['Themes (#10).'] };
    const notes = landingNotes({ ...facts, plan });
    expect(notes).toHaveLength(3);
    expect(notes[2]).toBe(
      'Background, not a decision: the plan\'s approach was "Add the widget, then document it.", and it left out "Themes (#10).". An unmet acceptance criterion stays unmet whatever the plan says.',
    );
    const [, , whole] = landingNotes({ ...facts, plan: { ...plan, outOfScope: [] } });
    expect(whole).not.toContain('left out');
  });

  it('writes one JSON line per landing', () => {
    const line = ledgerLine({
      ticket: 9,
      title: 'Add a widget',
      pr: 42,
      mergeCommit: '9e8d7c6',
      implementer: 'mechanic',
      landing: { threads: 0, fixes: 1 },
      followups: [51],
      at: '2026-10-22T00:00:00.000Z',
    });
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({
      ticket: 9,
      title: 'Add a widget',
      pr: 42,
      mergeCommit: '9e8d7c6',
      implementer: 'mechanic',
      landing: { threads: 0, fixes: 1 },
      followups: [51],
      at: '2026-10-22T00:00:00.000Z',
    });
  });
});

describe('epic.md', () => {
  it('renders the epic body and the native item table', () => {
    const statuses = itemStatuses(selection);
    const table = renderItemsTable(
      [
        items[0] ?? item(1),
        item(4, {
          title: 'Pipe | in title',
          dependsOn: [1, 9],
          blockedBy: [{ number: 12, state: 'CLOSED' }],
        }),
        item(2, { pullRequests: [{ number: 20, state: 'OPEN' }], checked: null }),
      ],
      statuses,
      repo,
      [],
    );
    expect(table.split('\n').slice(2, 5)).toEqual([
      '| #1 | Ticket 1 | closed | x | - | - |',
      '| #4 | Pipe \\| in title | waiting |   | #1, #9 (open), #12 | - |',
      '| #2 | Ticket 2 | in-flight | - | - | #20 |',
    ]);
    const epic = renderEpic(
      { number: 7, title: 'Epic', state: 'OPEN', url: 'https://x/7', body: 'Body.' },
      [],
      statuses,
      '2026-10-22T00:00:00.000Z',
      repo,
      [],
    );
    expect(epic).toContain(
      '# #7 Epic\n\nState: OPEN · https://x/7\n\nBody.\n\n## Items as of the last survey (2026-10-22T00:00:00.000Z)',
    );
  });

  it('marks a dependency open from the states the survey resolved, not from foreign items', () => {
    const table = renderItemsTable(
      [
        item(4, { dependsOn: [30, 31, 5] }),
        item(5),
        // Another repository's closed item numbered like the local dependency #5.
        item(5, { repository: 'other/gadgets', state: 'CLOSED' }),
        // A foreign item answers only through its own blockers.
        item(8, {
          repository: 'other/gadgets',
          dependsOn: [30, 5],
          blockedBy: [{ number: 31, state: 'CLOSED' }],
        }),
      ],
      new Map(),
      repo,
      [
        { number: 30, state: 'CLOSED' },
        { number: 31, state: 'OPEN' },
      ],
    );
    expect(table.split('\n').slice(2, 6)).toEqual([
      '| #4 | Ticket 4 | open |   | #30, #31 (open), #5 (open) | - |',
      '| #5 | Ticket 5 | open |   | - | - |',
      '| #5 | Ticket 5 | closed |   | - | - |',
      '| #8 | Ticket 8 | open |   | #30 (open), #5 (open), #31 | - |',
    ]);
  });

  it('escapes backslashes so a title cannot break out of its cell', () => {
    const table = renderItemsTable(
      [item(5, { title: 'Back\\|slash' }), item(6, { title: 'Trailing\\' })],
      itemStatuses(selection),
      repo,
      [],
    );
    const rows = table.split('\n').slice(2, 4);
    expect(rows).toEqual([
      '| #5 | Back\\\\\\|slash | ready |   | - | - |',
      '| #6 | Trailing\\\\ | ready |   | - | - |',
    ]);
    // Drop escaped characters, as GFM does, and count the column breaks left.
    for (const row of rows) expect(row.replace(/\\./g, '').split('|').length - 2).toBe(6);
  });
});

describe('EpicTicketInput', () => {
  it('keeps the native defaults', () => {
    expect(EpicTicketInput.parse({ epic: 7 })).toMatchObject({
      epic: 7,
      until: 'land',
      followupEpicTitle: 'Epic: enhancements, wave 3',
      standingNotes: [],
      maxCandidates: 3,
      implementer: 'auto',
      mergeDown: {},
      commitTrailer: '',
      checkCommand: 'npm run check',
    });
  });

  it('refuses a decision without a ticket and an unknown until', () => {
    const refused = EpicTicketInput.safeParse({ epic: 7, decision: 'Use the system palette.' });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues.map((i) => i.message)).toEqual([
      'decision needs ticket (the ticket it answers)',
    ]);
    expect(EpicTicketInput.safeParse({ epic: 7, ticket: 9, decision: 'Yes.' }).success).toBe(true);
    expect(EpicTicketInput.safeParse({ epic: 7, until: 'merge' }).success).toBe(false);
  });

  it('passes merge-down overrides through without filling in their defaults', () => {
    expect(EpicTicketInput.parse({ epic: 7, mergeDown: { codexMode: 'github' } })).toMatchObject({
      mergeDown: { codexMode: 'github' },
    });
    expect(
      Object.keys(
        EpicTicketInput.parse({ epic: 7, mergeDown: { maxCodexRounds: 2 } })['mergeDown'] as object,
      ),
    ).toEqual(['maxCodexRounds']);
    // The child's pr, epics and notes come from the run, so an override of them is dropped.
    expect(EpicTicketInput.parse({ epic: 7, mergeDown: { pr: 3 } })['mergeDown']).toEqual({});
  });
});
