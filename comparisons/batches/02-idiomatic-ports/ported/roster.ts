import { defineRoster } from 'quiet-choir';

// Data only. An entry is pinned to one harness, so a role that serves both harnesses is two
// entries. They spread the limits both harnesses accept; maxTurns and maxBudgetUsd are Claude-only.
const readLimits = { timeoutMs: 300_000 };

export const roster = defineRoster({
  Reader: {
    harness: 'claude',
    description: 'Reads the repository and returns structured findings; never edits.',
    tools: ['Read', 'Grep', 'Glob'],
    allowedTools: ['Read', 'Grep', 'Glob'],
    maxTurns: 20,
    maxBudgetUsd: 2,
    ...readLimits,
  },
  CodexReader: {
    harness: 'codex',
    description: 'Reads the repository through a read-only sandbox; never edits.',
    sandbox: 'read-only',
    ...readLimits,
  },
  Writer: {
    harness: 'claude',
    description: 'Edits files inside a managed checkout; code runs verification.',
    tools: ['Read', 'Grep', 'Glob', 'Write', 'Edit'],
    allowedTools: ['Read', 'Grep', 'Glob', 'Write', 'Edit'],
    maxTurns: 40,
    maxBudgetUsd: 5,
    timeoutMs: 600_000,
  },
});

// The read-only ports leave Writer out, so requireGrants asks them for no grant.
export const readers = defineRoster({ Reader: roster.Reader, CodexReader: roster.CodexReader });
