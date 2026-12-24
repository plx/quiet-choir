// The tier map as a roster (ADR 0063): the native script's models and efforts, with the tools and
// limits a headless Claude Code call needs. Each entry is a std.claude shell, then a std.tiers tier,
// then std.limits; only Reviewer (opus, medium) has no std tier. There is no Clerk or Copyist: every
// mechanical step is a durable effect now.
//
// Each agent works with its cwd set to the PR worktree and the state directory added, so its prompt
// uses plain `git` and `npx` commands, and the allowed shell patterns below are what the prompts
// ask for. No agent may push, and none writes to GitHub: the workflow publishes.
//
// A run that supplies a toolchain (#735) gets the same roles from toolchainAgents: the npm rules
// are replaced by the toolchain's, and everything else (models, efforts, limits, the git and gh
// rules, the no-push rule) is read from the entries below.
import { defineRoster, type Agent, type WorkflowContext } from 'quiet-choir';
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

const reader = std.claude.shell([...inspect, ...std.bash.nodeCheck]);
const editor = std.claude.editShell([
  ...inspect,
  ...std.bash.nodeCheck,
  ...commit,
  std.bash.rule('npm', 'install'),
  std.bash.rule('npm', 'ci'),
]);

const entries = {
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
} as const;

export const roster = defineRoster(entries);

/** The roster's roles, as bound agents. */
export type Staff = Record<keyof typeof entries, Agent>;

/**
 * The roster's roles for a run with a toolchain (#735): each entry's model, effort and limits, with
 * the toolchain's shell rules in place of the npm ones. A roster entry's capabilities are fixed when
 * the package loads and a roster call cannot widen them, so the roles are bound here, from the
 * entries, rather than declared twice.
 */
export function toolchainAgents(ctx: WorkflowContext, toolchain: Toolchain): Staff {
  // Not std.claude.shell: a toolchain may give a bare `Bash` rule, which that function refuses.
  const reading = {
    tools: reader.tools,
    allowedTools: [...std.claude.ReadOnly.tools, ...inspect, ...toolchain.read],
  };
  const editing = {
    tools: editor.tools,
    allowedTools: [
      ...std.claude.Edit.tools,
      ...inspect,
      ...toolchain.read,
      ...commit,
      ...toolchain.edit,
    ],
  };
  const role = (name: keyof typeof entries, shell: typeof reading | typeof editing): Agent => {
    const entry = entries[name];
    return ctx.claude.bind({
      model: entry.model,
      effort: entry.effort,
      maxTurns: entry.maxTurns,
      maxBudgetUsd: entry.maxBudgetUsd,
      timeoutMs: entry.timeoutMs,
      ...shell,
      disallowedTools: entry.disallowedTools,
    });
  };
  return {
    Reviewer: role('Reviewer', reading),
    Judge: role('Judge', reading),
    Mechanic: role('Mechanic', editing),
    Surgeon: role('Surgeon', editing),
    Scribe: role('Scribe', reading),
  };
}
