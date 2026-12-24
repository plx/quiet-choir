# Review instructions: harness adapters

`AGENTS.md` in this directory is the adapter boundary and is read as project context. A change that
breaks one of its rules is Important. These checks add to it.

## Important here

- Success inferred from process exit status alone. Claude must report a successful terminal result,
  and Codex a completed turn and a final agent message. The protocol outcome is classified
  independently of the exit code (`protocol.ts`), and exit 1 is the normal protocol-error path, so a
  change that skips classifying the protocol output of a non-zero exit loses the failure kind
  (authentication, rate limit, invalid request) that retry policy depends on.
- A spawned process group, including a version probe, that is not registered through
  `HarnessInvocation` before task input is written, or that some exit path does not reap. Check the
  error, timeout, abort and output-limit paths, not only the happy path.
- An unbounded wait: pipe draining after exit, settlement after SIGKILL, or a stream consumer
  (session and raw-output callbacks) that is awaited without a bound.
- Cleanup or ownership-record warnings that discard an otherwise valid protocol result, or an
  ownership record released while reaping is uncertain.
- A resolved `restricted` configuration that silently falls back to inherited configuration, or
  host-session environment that reaches the child because scrubbing ran after, not before, the
  explicit set/unset edits.
- Environment values, settings contents, MCP server definitions, system prompts or Codex config in
  diagnostics, manifests or errors. Only names and hashes may leave the live request (ADR 0033).
- A conversation that the runtime did not name in `invocation.continueFrom`, or one that stays on
  disk without `invocation.keepSession`. A usage that includes what an earlier session of the
  conversation had used.
- Protocol state retained without a bound, or an oversized line skipped without a recognized
  nonessential native header.
- Transcript file handling or retention in an adapter. Transcripts belong to the runtime.

## Also check

- A change to argv construction, option mapping (`builtins/claude-options.ts`,
  `builtins/codex-options.ts`) or `builtins/capability-keys.ts` that alters a request's resolved
  semantic controls changes agent identity; it needs the same deliberate decision as any identity
  change. Treat the frozen revision-one identities of the built-in adapters as gates.
- A doctor check recorded as verified without evidence. A skipped exact-argv probe proves nothing;
  it must be reported as unverified, not as a pass.
- `tested-versions.ts` bounds widen only with evidence from `npm run test:contract` (and
  `test:contract:doctor` for Codex). A widened range with no refreshed capture or stated contract
  run is a finding.
- Parsing changes come with a captured or fake-executable fixture that exercises the new protocol
  shape (`test/fixtures/harness*/`, `test/bin/fake-claude.mjs`, `test/bin/fake-codex.mjs`). Do not
  accept a claim about native CLI output without one.
- Protocol parsing stays separate from process ownership, output limits and cancellation; flag new
  code that couples them (for example, a parser that kills the process).

## Do not report

- Requests to make adapters retry, checkpoint or choose the session to go on with. Durability,
  validation and replay belong to the runtime by design.
- Lossy progress events. Progress is intentionally lossy; only output and session callbacks apply
  backpressure.
