// A run's toolchain in the merge-down and execute-epic-ticket packages (#735): the shell rules bound
// onto the roster's roles in place of npm's (#745), and the prompt text that replaces the npm
// instructions.
import { describe, expect, it, vi } from 'vitest';

// The packages import `quiet-choir`, which resolves to dist/, and npm run check lints, typechecks
// and tests before it builds. So the imports map to src/ here, and the modules load by a computed
// specifier the root typecheck does not follow; the packages' own typecheck covers them.
vi.mock('quiet-choir', () => import('../src/index.js'));
vi.mock('quiet-choir/github', () => import('../src/integrations/github.js'));
vi.mock('quiet-choir/std', () => import('../src/std/index.js'));
const load = async <T>(path: string): Promise<T> => {
  const url = new URL(`../packages/${path}.ts`, import.meta.url);
  return (await import(url.href)) as T;
};

interface Toolchain {
  read: string[];
  edit: string[];
  guidance: string;
}
type Note = { read: string; edit: string; guidance: string } | null;
interface Entry {
  allowedTools: string[];
  disallowedTools: string[];
}
/** What a role agent's calls get: the entry with the rules bound onto it. */
type Bound = Entry & Readonly<Record<string, unknown>>;
type Render = (params: Record<string, unknown>) => { text: string };
interface RosterModule {
  roster: Record<string, Entry>;
  staff: (ctx: unknown, toolchain: Toolchain | undefined) => Record<string, Bound>;
}

const { Toolchain } = await load<{ Toolchain: { parse: (value: unknown) => Toolchain } }>(
  'merge-down.quiet-choir/contracts',
);
const { shellProse, toolchainNote } = await load<{
  shellProse: (rules: readonly string[]) => string;
  toolchainNote: (toolchain: Toolchain | undefined) => Note;
}>('merge-down.quiet-choir/lib/policy');
const mdRoster = await load<RosterModule>('merge-down.quiet-choir/roster');
const epicRoster = await load<RosterModule>('execute-epic-ticket.quiet-choir/roster');
const { prompts: mdPrompts } = await load<{ prompts: Record<string, Render> }>(
  'merge-down.quiet-choir/prompts',
);
const { prompts: epicPrompts } = await load<{ prompts: Record<string, Render> }>(
  'execute-epic-ticket.quiet-choir/prompts',
);

const swift = Toolchain.parse({
  read: ['Bash(swift package describe:*)'],
  edit: ['Bash(swift build:*)', 'Bash(swift test:*)', 'Bash(just reformat:*)'],
  guidance: 'Format with `just reformat`; run focused tests with `swift test --filter <Suite>`.',
});

/** The package's staff over a roster whose bind returns the entry that the calls would run as. */
function staffOf(module: RosterModule, toolchain: Toolchain | undefined): Record<string, Bound> {
  const agents = Object.entries(module.roster).map(([name, entry]) => [
    name,
    {
      bind: ({ allowedTools, ...rest }: { allowedTools: string[] }) => {
        // A role takes rules only; anything else it has is the entry's.
        expect(rest).toEqual({});
        return { ...entry, allowedTools: [...entry.allowedTools, ...allowedTools] };
      },
    },
  ]);
  return module.staff({ roster: Object.fromEntries(agents) as object }, toolchain);
}
const npm = (rules: readonly string[]) => rules.filter((r) => /\b(npm|npx|node)\b/.test(r));

describe('shellProse and toolchainNote', () => {
  it('lists the commands of Bash rules and drops other tools and duplicates', () => {
    expect(
      shellProse(['Read', 'Bash(swift build:*)', 'Bash(just reformat)', 'Bash(swift build:*)']),
    ).toBe('`swift build`, `just reformat`');
  });

  it('is null without a toolchain and prose with one', () => {
    expect(toolchainNote(undefined)).toBeNull();
    expect(toolchainNote(swift)).toEqual({
      read: '`swift package describe`',
      edit: '`swift build`, `swift test`, `just reformat`',
      guidance: swift.guidance,
    });
  });
});

describe.each([
  ['merge-down', mdRoster, ['Reviewer', 'Judge', 'Scribe'], ['Mechanic', 'Surgeon']],
  ['execute-epic-ticket', epicRoster, ['Planner', 'Skeptic', 'Scribe'], ['Mechanic', 'Surgeon']],
] as const)('%s staff', (_name, module, readers, editors) => {
  const staff = staffOf(module, swift);
  const native = staffOf(module, undefined);
  const entries = module.roster;

  it('binds every role of the roster, and only rules onto it', () => {
    for (const bound of [staff, native])
      expect(Object.keys(bound).sort()).toEqual(Object.keys(entries).sort());
  });

  it("adds the toolchain's rules, or npm's without one, to the entry's git and gh rules", () => {
    for (const name of [...readers, ...editors]) {
      const bound = staff[name];
      // The entry commits to no toolchain, so a run gets the rules of one only.
      expect(npm(entries[name]?.allowedTools ?? [])).toEqual([]);
      expect(npm(native[name]?.allowedTools ?? []).length).toBeGreaterThan(0);
      expect(npm(bound?.allowedTools ?? [])).toEqual([]);
      expect(bound?.allowedTools).toEqual(
        expect.arrayContaining([...swift.read, 'Bash(git log:*)']),
      );
      expect(bound?.allowedTools.some((r) => r.startsWith('Bash(gh '))).toBe(true);
    }
    for (const name of readers) {
      expect(staff[name]?.allowedTools).not.toContain('Bash(swift build:*)');
      expect(staff[name]?.allowedTools).not.toContain('Edit');
    }
    for (const name of editors)
      expect(staff[name]?.allowedTools).toEqual(
        expect.arrayContaining([...swift.edit, 'Edit', 'Bash(git commit:*)']),
      );
  });

  it('accepts a bare Bash rule, which allows every command', () => {
    const open = Toolchain.parse({ read: ['Bash'], guidance: 'Run what you need.' });
    const any = staffOf(module, open);
    for (const name of [...readers, ...editors]) {
      expect(any[name]?.allowedTools).toContain('Bash');
      expect(any[name]?.disallowedTools).toEqual(['Bash(git push:*)']);
    }
  });
});

describe.each([
  ['merge-down', mdRoster, ['Reviewer', 'Judge', 'Scribe'], ['Mechanic', 'Surgeon']],
  ['execute-epic-ticket', epicRoster, ['Planner', 'Skeptic', 'Scribe'], ['Mechanic', 'Surgeon']],
] as const)('%s deletes of untracked files (#690)', (_name, module, readers, editors) => {
  it.each([
    ['npm', staffOf(module, undefined)],
    ['a toolchain', staffOf(module, swift)],
  ])('are allowed to the editing roles only, as `git clean -f -- <path>`, with %s', (_, staff) => {
    const deletes = (name: string) =>
      staff[name]?.allowedTools.filter((r) => /\bgit clean\b|\brm -/.test(r));
    for (const name of editors) expect(deletes(name)).toEqual(['Bash(git clean -f --:*)']);
    for (const name of readers) expect(deletes(name)).toEqual([]);
  });
});

describe('toolchain prompts', () => {
  const mdSituation = {
    repo: 'acme/widgets',
    pr: 7,
    title: 'T',
    url: 'https://github.com/acme/widgets/pull/7',
    issue: null,
    base: 'main',
    worktree: '/w',
    branch: 'b',
    dir: '/d',
    upstreamDelta: false,
    alsoCloses: [],
  };
  const item = {
    key: 'k',
    severity: 'major',
    source: 's',
    title: 't',
    plan: 'p',
    detail: '',
    files: [],
  };
  const implement = (toolchain: Note, retry: string | null = null) =>
    mdPrompts['Implement']?.({
      situation: { ...mdSituation, toolchain },
      standingNotes: [],
      items: [item],
      retry,
      repair: null,
    }).text ?? '';

  const epicSituation = {
    repo: 'acme/widgets',
    epic: { number: 4, title: 'E' },
    ticket: { number: 5, title: 'T' },
    branch: 'b',
    worktree: '/w',
    base: 'main',
    dir: '/d',
    planFile: '/d/plan.json',
  };
  const epicImplement = (toolchain: Note, retry: string | null = null) =>
    epicPrompts['Implement']?.({
      situation: { ...epicSituation, toolchain },
      standingNotes: [],
      plan: '{}',
      planFile: '/d/plan.json',
      commitTrailer: '',
      checkCommand: 'just check',
      retry,
      followup: null,
    }).text ?? '';

  it.each([
    ['npm', null],
    ['a toolchain', toolchainNote(swift)],
  ])('say where scratch files go (#690), with %s', (_name, toolchain) => {
    for (const text of [
      implement(toolchain),
      mdPrompts['ResolveConflicts']?.({
        situation: { ...mdSituation, toolchain },
        standingNotes: [],
        forkPoint: 'f',
        origHead: 'o',
        conflicted: ['a'],
      }).text,
      epicImplement(toolchain),
    ]) {
      expect(text).toContain('`git add/commit/rm/mv`, `git clean -f -- <path>`');
      expect(text).toMatch(/Put scratch files in \/d,\s+never\s+in\s+the\s+worktree/u);
      expect(text).toMatch(/name\s+only\s+paths\s+that\s+you\s+created\s+yourself/u);
    }
  });

  it.each([
    ['merge-down', implement],
    ['execute-epic-ticket', epicImplement],
  ])('tell only the second session of %s why the first one failed (#23)', (_name, render) => {
    expect(render(null)).not.toContain('previous attempt');
    expect(render(null, 'schema: items.0.commit: Invalid input')).toContain(
      'because of this failure:\nschema: items.0.commit: Invalid input\nAvoid it this time.',
    );
  });

  it('keeps the npm instructions without a toolchain', () => {
    const text = implement(null);
    expect(text).toContain('`npx eslint --fix <files> && npx prettier --write <files>`');
    expect(text).not.toContain("This repository's toolchain");
  });

  it("renders the toolchain's allowlist and guidance instead of npm's", () => {
    const text = implement(toolchainNote(swift));
    expect(text).not.toMatch(/\bnpx\b|\bnpm\b/);
    expect(text).toContain('`swift package describe`');
    expect(text).toContain('`swift build`, `swift test`, `just reformat`');
    expect(text).toContain(swift.guidance);
  });

  it('does the same for the epic implementer, and drops this repository-specific guidance', () => {
    const text = epicImplement(toolchainNote(swift));
    expect(text).not.toMatch(/\bnpx\b|\bnpm\b|TypeDoc|CHANGELOG/);
    expect(text).toContain(swift.guidance);
    expect(text).toContain('(`just check`)');
    // A criterion only the full suite can show is reported done, not partial.
    expect(text).toContain('"`just check` passes") is done once your focused checks pass');
  });

  it('asks the epic planner for this repository’s documents only without a toolchain', () => {
    const plan = (toolchain: Note) =>
      epicPrompts['Plan']?.({
        situation: { ...epicSituation, toolchain },
        standingNotes: [],
        checkCommand: 'just check',
        earlier: null,
        decision: null,
        replan: null,
      }).text ?? '';
    expect(plan(null)).toContain('\ndocs/skills/examples/CHANGELOG/ADR updates, risks, outOfScope');
    const text = plan(toolchainNote(swift));
    expect(text).not.toMatch(/\bnpx\b|\bnpm\b|CHANGELOG|ADR/);
    expect(text).toContain('\ndocumentation updates, risks, outOfScope');
  });
});
