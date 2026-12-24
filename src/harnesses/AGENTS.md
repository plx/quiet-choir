# Harness boundary

Adapters perform one headless call through an installed CLI. The runtime owns durability,
validation, and replay. An adapter goes on with an earlier session only when
`invocation.continueFrom` names one, and lets the program keep a conversation only when
`invocation.keepSession` is set
([ADR 0074](../../docs/decisions/0074-continue-the-last-session.md)). It never decides that, deletes
no conversation, and never picks a session by itself. The usage of a continued call is its own
share: both programs print a running total. `session-files.ts` has what is known of the programs'
own files. Authentication remains native; restricted configuration is the default. Enforce the
resolved mode without silently falling back to inherited configuration. Scrub host-session
environment before explicit set/unset edits, and keep values out of environment diagnostics. Managed
policy and the workflow's own TypeScript remain outside this configuration boundary.

Process exit zero alone is not success: Claude must report a successful terminal result; Codex must
report a completed turn and final agent message. A Claude review is the one exception: once its list
has arrived, it is the answer, whatever the program does after it (ADR 0072). Keep protocol parsing
separate from process ownership, output limits, and cancellation. Existing tests use protocol
fixtures and fake executables; they do not require paid agent calls.

Register spawned groups through HarnessInvocation before writing task input, including version
probes. Reap the group on every exit; bound inherited-pipe draining and post-KILL settlement. Stream
consumer settlement is bounded too; a consumer that never settles keeps the ownership record. Record
cleanup warnings must not discard a valid protocol result. Keep records when reaping is uncertain;
OS identity mismatch must never authorize signaling a reused PID.

Parse Claude stream-json and Codex JSONL incrementally. Bound retained protocol state separately
from total stream bytes; skip oversized lines only with a recognized nonessential native header.
Await early session and raw-output callbacks before consuming more data; keep progress lossy.
Transcript files and retention belong to the runtime, never the native adapter.

A call with `invocation.report` answers through the report tool
([ADR 0071](../../docs/decisions/0071-answer-through-a-report-tool.md)). The adapter offers the
tool, tells the main agent's calls from a subagent's, and passes them on; it never judges a report,
counts one, or falls back to native structured output. Everything a program needs for it is in
`report-args.ts`.
