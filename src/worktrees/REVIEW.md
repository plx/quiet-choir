# Review instructions: Git driver for worktree isolation

`git.ts` runs the Git commands behind runtime-owned worktree isolation (ADR 0022, ADR 0032,
`docs/worktrees.md`). The runtime rules for isolation are in `src/workflow/runtime/AGENTS.md`.

## Important here

- A write reachable through the read-only or quarantined driver. Their command lists are exact
  allowlists; rehearsal and dry-run must never update refs, the index or a checkout.
- Hooks or signing enabled on internal Git operations.
- Cleanup beyond the run-owned paths and refs recorded in the ledger: a global `prune` or `gc`, or
  deleting a branch the user owns.
- Retrying on Git error text instead of taking the worktree administration lock, or moving the lock
  or its `Symbol.for` key (ADR 0032).
- A physical path or worktree policy entering step identity or a fingerprint.
- An error message that advises deleting a lock file by hand.
