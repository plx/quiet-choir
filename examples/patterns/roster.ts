import { defineRoster } from '../../src/index.js';
import * as std from '../../src/std/index.js';

// Data only: the agents these recipes call. Each recipe takes the roster it needs, so
// `--require-grants` asks for no grant on an entry the recipe never calls.
export const readerRoster = defineRoster({ Reader: std.roles.Reader });
export const editorRoster = defineRoster({ Editor: std.roles.Editor });
export const codexReaderRoster = defineRoster({ CodexReader: std.roles.CodexReader });
export const codexEditorRoster = defineRoster({ CodexEditor: std.roles.CodexEditor });

export const reviewRoster = defineRoster({
  Writer: {
    ...std.claude.Text,
    description: 'Rewrites the text it is given; uses no tools.',
    maxBudgetUsd: 1,
    timeoutMs: 600_000,
  },
  Reviewer: {
    ...std.codex.ReadOnly,
    description: 'Reviews a draft through a read-only sandbox.',
  },
});
