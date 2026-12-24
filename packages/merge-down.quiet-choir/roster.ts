// The tier map as a roster (ADR 0063): the native script's models and efforts, with the tools and
// limits a headless Claude Code call needs. Each entry is a std.claude shell, then a std.tiers tier,
// then std.limits; only Reviewer (opus, medium) has no std tier. There is no Clerk or Copyist: every
// mechanical step is a durable effect now.
//
// Each agent works with its cwd set to the PR worktree and the state directory added, so its prompt
// uses plain `git` and `npx` commands, and the allowed shell patterns below are what the prompts
// ask for. No agent may push, and none writes to GitHub: the workflow publishes.
//
// Every entry declares only the read-only git and gh rules, and an editing role the commit rules.
// The shell rules of the repository's toolchain (#735) are bound onto them per run, by staff: npm's,
// or those of the run's `toolchain`. A bound role keeps its name, limits and no-push rule (#745), so
// `workflow validate` lists the declared rules and each step records all of them.
import { defineRoster, type RosterAgents } from 'quiet-choir';
import * as std from 'quiet-choir/std';
import type { Toolchain } from './contracts.js';

// What every role may run: read-only git, gh, ls and wc.
const inspect = [
  ...std.bash.gitRead,
  std.bash.rule('gh', 'issue', 'view'),
  std.bash.rule('gh', 'issue', 'list'),
  std.bash.rule('gh', 'pr', 'view'),
  std.bash.rule('gh', 'pr', 'checks'),
  std.bash.rule('gh', 'run', 'view'),
  ...std.bash.files,
];
// `git clean -f -- <path>` deletes an untracked file (#690). Git keeps it inside the worktree and off
// tracked and ignored files; an `rm -f` rule would have neither limit.
const clean = std.bash.rule('git', 'clean', '-f', '--');
// What the editing roles add: commits, and conflict resolution during a rebase.
const commit = [clean, ...std.bash.gitCommit, ...std.bash.gitRebase];

const reader = std.claude.shell(inspect);
const editor = std.claude.editShell([...inspect, ...commit]);

/** The toolchain of a run without one: `read` for every role, and `edit` for those that edit. */
const npm: Pick<Toolchain, 'read' | 'edit'> = {
  read: [...std.bash.nodeCheck],
  edit: [std.bash.rule('npm', 'install'), std.bash.rule('npm', 'ci')],
};

export const roster = defineRoster({
  Reviewer: {
    ...reader,
    model: 'opus',
    effort: 'medium',
    description: 'First-pass review against the issue and thread triage; never edits.',
    ...std.limits.Hour,
    maxTurns: 120,
    maxBudgetUsd: 15,
  },
  Judge: {
    ...reader,
    ...std.tiers.Judge,
    description: 'Escalated review only; its assessment replaces the first pass.',
    maxTurns: 150,
    maxBudgetUsd: 25,
    timeoutMs: 5_400_000,
  },
  Mechanic: { ...editor, ...std.tiers.Mechanic, ...std.limits.Long, maxBudgetUsd: 15 },
  Surgeon: { ...editor, ...std.tiers.Surgeon, ...std.limits.Long },
  Scribe: { ...reader, ...std.tiers.Scribe, ...std.limits.Extended, maxTurns: 60 },
});

/** The roster's roles, as agents. */
type Staff = RosterAgents<typeof roster>;

/** The roles of one run: each entry with the shell rules of the run's toolchain added to it. */
export function staff(ctx: { readonly roster: Staff }, toolchain: Toolchain | undefined): Staff {
  const { read, edit } = toolchain ?? npm;
  const reading = { allowedTools: read };
  const editing = { allowedTools: [...read, ...edit] };
  return {
    Reviewer: ctx.roster.Reviewer.bind(reading),
    Judge: ctx.roster.Judge.bind(reading),
    Mechanic: ctx.roster.Mechanic.bind(editing),
    Surgeon: ctx.roster.Surgeon.bind(editing),
    Scribe: ctx.roster.Scribe.bind(reading),
  };
}
