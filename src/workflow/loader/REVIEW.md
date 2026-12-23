# Review instructions: workflow loader

The loader resolves, type-checks, lints and imports workflow code, owns the CLI's run commands
(`tick`, resume, inspection, prune, removal) and keeps the definition registry.

## Important here

- Workflow code imported before the run ID, entrypoint and input checks (ADR 0014), or before a
  clean type check and lint.
- Source imported by `tick` or resume before the ordinary writer is claimed. Ownership is acquired
  first and transferred to the runtime.
- A cache or fingerprint that misses an input. Past findings include the `tsconfig` `extends` chain,
  a workspace-root lockfile and prompt roots. Check every new input the compile or import depends
  on.
- A non-default setting (an injected clock, harness configuration or other CLI configuration)
  honored on `execute` but not repeated on `resume`, `answer --resume` or `tick`.
- An ambient abort or interrupt that overrides the saved checkpoint status. The saved status is
  authoritative, and storage failures win over interruption.
- A cancel request honored without being bound to the current lock token, or accepted by a tick for
  the run's latest execution (ADR 0039, ADR 0058).
- Removal or prune that deletes anything not proven unowned (ADR 0049, ADR 0050, ADR 0051), or that
  cannot be finished after an interruption (ADR 0061).
- A change to the cached registry entry shape without bumping its envelope `version` (checked with
  `z.literal`), so a stale cache entry is read as current.

## Also check

- Inspection, listing and following stay read-only: no lock acquisition, no source imports, and no
  writes into the run record (ADR 0015, ADR 0038).
- `event-line.ts` keeps each event line within `EVENT_LINE_MAX_BYTES` and never emits replay echoes
  (ADR 0037).
