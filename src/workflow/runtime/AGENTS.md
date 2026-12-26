# Runtime invariants

The checkpoint is a ledger of named effects, not a saved call stack. On resume, the body replays;
completed effects return saved, revalidated JSON. Step IDs, fingerprints, and the check for skipped
recorded completed steps jointly guard replay compatibility. Execution limits and retry are policy,
not semantic identity; unfinished identities may be redefined with history. See
[ADR 0005](../../../docs/decisions/0005-step-identity-and-policy.md). The CLI supplies the source
fingerprint; an embedded caller must supply its own. Local effects also hash callback source and
version, without claiming to capture closed-over values; built-in helpers (`ctx.now`, `ctx.budget`,
`ctx.decide`) use `identity: 'version'` instead, so their identity is a versioned constant (`now/1`,
`budget/1`, `decision/2`) with no callback text; `decision/2` adds the provider name and revision,
the requested model, the state and the questions as input. Explicit code acceptance retains
completed step checks. Fork sources are read-only. Prefix reuse is causal: it reads the reused
copies and live settlements already in the target, so a reused copy must be inserted synchronously
after the decision, before awaits allow concurrent launches; named-map items are independent of
their siblings. `replay-decision.ts` is the single place the replay and redefinition rules are
encoded. `effect-spec.ts` is the single place that says which metadata a call to the runner's
`effect()` must, may and must not supply for its kind; it describes fresh effects only, never a
saved record. See [ADR 0006](../../../docs/decisions/0006-code-change-recovery.md).

An effect can succeed externally before its checkpoint commits. Preserve the at-least-once contract
and stable run/step idempotency keys; atomic checkpoint writes cannot make external actions atomic.

One local writer owns each run. Mapper and body failures drain active work without cancellation by
default. Explicit map aborts affect only that subtree; run interruption cancels every scope. Effects
capture the scope signal at launch, while ctx.signal reads it dynamically. Valid results resolved
after abort still commit. All paths drain owned work before releasing ownership. Observers cannot
invalidate a committed effect. Changes to scheduling, serialization, or locking should preserve
these relationships, including on failure paths. The durability rationale is in
[ADR 0002](../../../docs/decisions/0002-durable-external-workflows.md).

A settled failure is a terminal branch decision, just like a completed result: identity and path
checks must preserve it on replay and fork reuse. Cancellation, configuration, and checkpoint-write
failures never become fallback values. Configuration failures are a missing harness or process
adapter, plus a `ConfigurationError` thrown by an adapter or worktree isolation for validation that
fails before launch. A `PromptError` (ADR 0064) is fatal the same way, but is not infrastructure. A
failure of a kind in `throwOn` is not settled either: it is an ordinary failure that a resume runs
again. Neither is a rate limit that closed the run's window gate until a known reset: the run
suspends, and the body never sees the failure. `namesErrorKind` in `step-error.ts` is the one match
for `retry.on` and for the `throwOn` of calls, maps and child frames. Retry filtering remains
policy; retain every attempt's diagnostics. Do not infer handling from JavaScript error
identity/cause chains. `attempt-failure.ts` is the single place these attempt rules are encoded. It
also returns the attempt's `failureOrigin`, a recorded fact for fixture export that no retry,
settlement, replay or reuse rule may read. Every failed attempt gets one, `other` when nothing more
is known; take it from the error's class or the site that raised it (`commandFailure` marks a
rejection in `executeCommand`), never from a message, name or stack. Text is read only for attempts
saved before the field, in `loader/fixtures.ts`. See
[ADR 0007](../../../docs/decisions/0007-durable-failure-outcomes.md).

Settled maps require explicit journal IDs. Each committed item owns its leaf and nested-map IDs;
replay must claim those identities without re-executing the mapper. Keep the aggregate map
fingerprint byte-identical; per-component digests sit beside it, and after a commit only a
mapper-only change under explicit acceptance is accepted (`decideSettledMapReplay`), recorded in
`codeChanges` synchronously before the journal save. An accepted edit to a prompt template keeps
committed items and settled frames too, and `settled-templates.ts` warns about them. Drain and check
ignored operation failures before committing an item. Cancellation, storage, configuration, and
authoring guards must never become settled map data, with one exception: in an `onError: 'return'`
map with `cancelSiblings`, the map's own cancellation (never its parent's) journals cancelled
siblings, attributed only to the step remembered for that exact error, and unstarted items with zero
attempts. An outcome saved after that cancellation also claims the terminal work that an earlier
execution recorded in the item (`unclaimedItemWork`), because the item does not reach it again. That
work is found by `launchItems`, which steps, settled maps and child frames take from the scope of
the call, never from their ID. After a `throwOn` failure, nothing that `cancelSiblings` stopped is
journaled. `onError`, `throwOn` and `cancelSiblings` are scheduling policy outside the map
fingerprint. Error identity/cause tracking attributes diagnostics only; it does not infer durable
handling. See [ADR 0008](../../../docs/decisions/0008-scoped-fan-out.md).

Names are captured at invocation, before policy resolution or asynchronous work. Scope and named-map
prefixes compose explicit leaves; never allocate IDs from completion-order counters. Keep naming
separate from cancellation ownership. Bound views preserve nested prefixes only inside their own
binding, and never snapshot the current signal. Named-map keys are all validated before work starts;
settled identity hashes original mapper source and resolved keys. A mapper quiet-choir itself owns
is identified by the internal `mapperVersion` constant in place of its source. Unscoped IDs retain
their spelling; storage format 7 preserves replay contract 6. Agent identity now pins configuration
isolation, so pre-isolation completed agent calls cannot be reused merely by accepting source
changes. Flat format 6 migrates automatically; original format 1 verifies legacy identities during
migration. Formats 2–5 stay read-only. See
[ADR 0009](../../../docs/decisions/0009-scoped-step-ids.md).

Agent admission is run-wide (or shared explicitly across runs). Uncapped calls acquire only around
Harness.invoke. Budgeted calls reserve before durable attempt setup, check the run gate before
recording an attempt, and release before response validation/outcome saves. Never acquire in a
mapper, generic local effect, sleep, replay path or retry backoff. See ADR 0025 for this refinement.
Queued cancellation follows the captured scope. Release in finally before processing responses.
Admission events are live diagnostics, not durable transitions. See
[ADR 0012](../../../docs/decisions/0012-agent-admission.md).

HarnessInvocation owns durable child registration under the run lock and carries run/step/attempt
identity. Register before task input; registration failure aborts scheduling as infrastructure,
never retry/settled data. Preserve successful results while retaining uncertain cleanup records.
Inspect and recover recorded children before deleting a dead/released owner's lock. Never signal
unverified recovery identities or a known reused PID. Signal handlers remain a CLI/embedder concern;
live supervision stays outside serializable plans. See
[ADR 0013](../../../docs/decisions/0013-process-ownership.md).

Phase/log observations have no durable IDs or fingerprint components. Own and drain their saves,
including late callbacks, before releasing the writer. Keep scoped phase attribution separate from
names/cancellation and capture it before asynchronous request preparation. Retain kth-occurrence
replay counts after payload eviction; never claim a completion that failed to commit. Read-only
stale status is derived from ownership, not written into a checkpoint. `recovery-decision.ts` is the
single place the ownership recovery and crash-loop rules are encoded; tick writes its
`staleRecovery` counter only under ownership, and the runner removes it on a clean suspension or
completion. An interrupt whose run-signal reason is a `RunInterruptedError` saves `suspended` with
`nextWakeAt` now and `interruptedBy` after the ordinary drain, keeps `staleRecovery`, and still
rejects; every other abort keeps `cancelled`, and a new execution clears `interruptedBy` (ADR 0029).
`RunOptions.drainSignal` (tick's deadline) stops only what has not started. Every scope has two
signals in `scopes.ts`: `signal` stops new work and local callbacks without a `timeoutMs`, `running`
stops everything that runs. A cancellation aborts both, a drain only `signal`. An attempt follows
`signal` until `keepRunning()` is called, right before its process or its bounded callback starts.
`callback-limit.ts` bounds a callback, and never abandons one that ignores its signal. Decide with
`running` whether work was cancelled, and with `isStopped` whether what a scope returned may be
kept: `launch` marks a scope `unfinished` when an operation of it was refused or stopped, because
the body may have caught that. The tracker marks every other scope that awaits such an operation.
Refuse an operation of an ended body with `assertOpen`, which marks it too and keeps the refusal, so
that nothing of that scope is saved even without a stop. A run, settled map item or settled frame
that a stop left unfinished is never saved as finished, nor as failed by an error that names no step
(`failedByStop`). One whose work all ended is saved as if there had been no drain. The runtime never
reads cancel requests: the loader turns a `RunInterruptedError` into an unmarked abort only for a
`workflow cancel` request bound to its current lock token (ADR 0039). `lockRun` only reports the
token of the dead or released owner it retired right before its own publish (`reclaimedOwnerToken`,
cleared by any contended publish); the loader's tick decides whether a request bound to that token,
or accepted by an earlier tick for the run's latest execution, ends the run (`cancelRequestApplies`
in `cancel-request.ts`, ADR 0058). `run-cancellation.ts` is the single place the cancelled-record
transition without a running body is encoded (the accepted-replay preflight abort, and
`saveCancelledUnderLock` for `workflow cancel` of a run no lock holds and tick's honouring of a
forced cancel); cancel saves it under the run lock and never recovers a dead owner's lock (ADR
0057). See
[ADR 0015](../../../docs/decisions/0015-observe-runs-without-changing-effect-identity.md).

Questions pin their full identity even while waiting. Registration, non-question effects, and
checkpoint writes count as active; a promise blocked on an external answer does not. Suspend only
after stable quiescence and a final inbox scan. Never reject questions to signal suspension or abort
siblings for a human wait. Close leftover continuations, stop polling, drain writes, save
suspension, and release ownership. Body completion withdraws open questions; real failure retains
waiting questions. Keep abandoned promises excluded from error-path drains after close. Only the
owner ingests inbox files with the actual Zod schema; lock-free writers validate early from stored
JSON Schema and publish exclusively. See
[ADR 0018](../../../docs/decisions/0018-durable-questions.md).

Journal batches commit every observable outcome before resolving their waiters. Ordinary starts may
be unsynced, but sleep deadlines and questions may not. Commit snapshots before truncating covered
journal bytes; validate gaps/corruption and repair only a torn final line under ownership. Readers
must retry compaction sequence races and must not fall back to a completed migration marker when
current state is missing. Acquire legacy guards before current locks, hold both through
drain/release, and register all new children in the current lock. Keep storage sequence/version and
informational engine versions out of effect identity. See
[ADR 0019](../../../docs/decisions/0019-journal-storage-and-project-state.md).

Waits pin timing/source identity, persist one winner, and never checkpoint timer naps. In each scan,
an eligible signal precedes the poll, then deadline; after a missed deadline give the poll one final
check. A signal timestamped after the pinned deadline is quarantined like an invalid delivery, since
the deadline can never move to admit it, and tick must not keep rewaking the run over it. Poll
observers run under the nested-operation guard, each with its own signal aborted on cancellation,
the deadline, `observeTimeoutMs` (policy, never identity), the failure drain (recording nothing, so
it reruns on resume) or close; an observer ignoring it is abandoned after a real-time grace with a
`waitWarnings` entry, and an abandoned scan never writes after close() returns. A poll's `onError`
(policy, never identity) may tolerate only a rejected observation or its timeout, never
cancellation, an `isFatal` authoring error, or a shape, schema or note failure; its consecutive
count lives in the persisted `lastError`. A tolerated error appends a `wait.tolerated` run event in
the same save as `lastError`, outside `eventCounts`, and notifies it only after that save. A command
poll observes through the same guarded path (`poll-command.ts`, one `context.exec.json` per check,
then a pure `done`); its `poll.command` identity is present only for that form, so observer-form
requests stay byte-identical. Due-within-1000ms waits remain active; long waits park under the same
quiescence contract as questions. Error draining stops new checks and aborts only the in-flight
observation, never active siblings. Tick must claim the ordinary writer before importing source and
transfer that ownership to the runtime. See
[ADR 0020](../../../docs/decisions/0020-durable-waits-and-tick.md).

Exec depends on ProcessRunner, never a native spawn import. It shares durable registration with
agents but never their admission slots, grants, or usage. Keep command/cwd/env/input/exit contract
in identity and limits/retry in policy. A step's or wait's `innerCommands` (what `context.exec` ran)
is export-only: it rides on existing saves and is never an identity, replay or reuse input. A plain
stream past its cap keeps its ends as separate values and never as one text, unless the caller
refuses it (`overflow: 'fail'`, policy); structured output must reject truncation. Identity hashes
the frozen `execResultIdentitySchema`, not `execResultSchema`. What a failed command keeps is built
once, in the `ExecError` constructor, and turned into a settled failure only by `execStepError` in
`step-error.ts`. It describes the command, never the runtime's Git around it
(`failureAroundCommand`). A file failure gets its reason where `files.ts` refuses the file, and
`fileStepError` settles it; its message has the path as the workflow passed it, not the resolved
one. A path that does not resolve is the effect's failure: the lexical path is its identity, and it
is never opened, because it may lead outside cwd. File receipts contain hashes, not write content;
reads remain memoized snapshots. Conditional rename is optimistic, not protection from unrelated
writers. Guard bodies have terminal journaled outcomes so an already replayed restore cannot be
followed by a rerun mutation. After a body that failed with `rate-limit`, `overloaded`, `network` or
`authentication`, a resume starts a whole new guard under `round-N/`; it never reruns the body under
the old IDs. See [ADR 0021](../../../docs/decisions/0021-durable-commands-and-files.md).

Worktree isolation belongs above harness adapters and uses ProcessRunner for tracked Git commands.
Pin the logical base before any invocation. A new session never starts on the files of an earlier
one: an attempt gets a clean checkout, or, when it goes on with a session, the one that this session
left (`RunWorktrees.reopen`), if nothing else has used it since (`keptCheckout`). Shared handle and
integration locks span durable outcome saves, not only callbacks. A valid result after abort still
gets captured. Only an agent call's fresh checkout is captured: what a command or a local step
writes in one is thrown away. A new checkout is prepared before its first effect: ignored files, the
hook `worktree.created`, then `worktrees.setup`. The first two run once per checkout, and their
failure is a configuration failure; a handle's checkout where they did not finish is made again.
What they change in tracked files, HEAD or submodules is put back. Every reset of a checkout goes
through `resetTo`, which detaches HEAD first, because a reset moves the branch that is checked out,
and that branch is the user's. The one exception is a submodule that keeps its commit: its files are
reset to HEAD, which moves nothing, so a branch stays checked out there. A submodule is reset only
when `hasOwnCheckout` finds its Git directory in this checkout's own places, because a link or a
`.git` file can lead to the user's. waft copies under the administration lock.
`configuration-layers.ts` is the single place that knows which layer's setting counts,
`CheckoutPreparation.runHook` is the only function that starts a hook. It checks the approval of a
project command every time, through a callback of the loader; the same check before
`git worktree add` only saves work. The runtime never looks for a project file
([ADR 0073](../../../docs/decisions/0073-project-file-and-approval.md)), and no execution reads a
command from the record's `configuration`. Forks may reuse immutable changes, never another run’s
handle ownership. Git merge computations leave checkouts alone; only an explicit checkout target
without uncommitted changes to tracked files may update its tree. Cleanup touches only ledger-owned
caches/refs, and failed cleanup cannot repeat valid work. Rehearsal never mutates the repository:
`worktree-rehearsal.ts` synthesizes every worktree effect. It plans checkouts, `ctx.worktree`
handles and unchanged merges through a read-only driver (an exact allowlist of reads, with
`GIT_OPTIONAL_LOCKS=0`), makes the real ledger and merge target checks through that never-replaced
driver with the shared `checkMergeTarget`/`gitVersionRefusal` code (its worktree listing takes only
the in-process administration queue, never the lock file), and previews merges of captured commits
with the real `computeIntegration` through a quarantined driver (a temporary object directory, the
repository's objects as an alternate, no ref updates) that the runner removes after the run drains;
neither driver lazy-fetches missing objects from a partial clone's promisor remote, and since only
Git 2.44+ honors `GIT_NO_LAZY_FETCH`, a merge preview in a partial clone on older Git is refused
before any input lookup, and so is a rehearsal `status` read (the ledger's dirty-source check or a
`checkout` target's check) instead of running it, which is also refused on older Git with an
populated submodule (an index gitlink whose `<path>/.git` exists), since `status` (unlike
`merge-tree`) recurses into submodules; `RunWorktrees` refuses every command under rehearsal. A
command declared `live: true` goes to the real runner instead of these drivers, so a helper must not
declare one that writes or fetches. The accepted-replay probe has no process runner at all, so its
merges are placeholders. See
[ADR 0022](../../../docs/decisions/0022-runtime-owned-worktree-isolation.md).

Identity hashes the frozen `mergeResultIdentitySchema`: a new merge result field goes only into
`mergeResultSchema`, and is optional. Every refusal of a merge marks its error with a reason
(`refusedMerge`). `mergeStart` alone compares a target with `onto` or `from`, for the real merge and
the preview.

Resolve restricted/inherit mode before agent identity and preserve it through checkout preparation.
Host environment values never enter semantic identity; explicit edits do. Persist only environment
names/digests in request diagnostics and capability manifests, keeping the private resolved role for
live execution. Original format-one migration must not invent a completed agent’s isolation mode.
See [ADR 0023](../../../docs/decisions/0023-restricted-harness-configuration.md).

Persist predicted Claude UUIDs and first observed native IDs per attempt. Own private transcripts
and retain raw response/validation evidence before local validation. Transcript/session write errors
remain infrastructure failures; on-failure cleanup happens only after durable success and flushes
the deletion to the containing directory before marking the receipt unretained. Bound transcript
close/discard: a close that never settles is an infrastructure failure, a stalled discard only a
warning. Agent progress is not journaled. Keep extensible diagnostic keys and resource caps outside
identity; see [ADR 0024](../../../docs/decisions/0024-stream-attempt-evidence.md).

Usage normalization is runtime validation, separate from the frozen usage identity schema. Preserve
custom JSON extras and raw provider evidence; unknown measurements are never free work. Sum attempt
history once, exclude fork reuse, and flag legacy fallback. Budget refusals latch per execution and
wait for admitted agent outcomes before rejecting; never abort paid siblings or settle the stop as
workflow data. Resume marks prior running agent attempts interrupted. `step-sessions.ts` is the
single place that decides how many sessions one agent step may start and what to advise after its
failure. It reads only the step's saved attempts, so a new way to end a session must say in
`endedBy` when the session itself is not to blame. An agent attempt is saved as `no-session` until
just before its harness is called; keep anything that can wait or fail before that save. See
[ADR 0025](../../../docs/decisions/0025-attempt-usage-and-run-budgets.md).

Inline children own frame records and operation scopes, not cached bodies or separate runs. Keep
child I/O/name/version identity checked on replay, including declared children inside skipped
settled mappers; only an unfinished, unowned frame with no terminal work beneath it may adopt a new
identity with history, and `child-identity.ts` is the single place that rule is encoded. Every child
in a settled map or settled child frame must be declared, and so must a child with prompt templates
anywhere, because only declared prompt roots are in the source fingerprint. A settled frame
(`onError: 'return'`) is terminal: replay claims its owned IDs without running the body, and it
settles only under the settled map's predicate (`settled-outcome.ts`). Child namespaces compact
independently from ordinary scope IDs; preserve parent links and frame attribution. Under
`requireGrants` (the root definition's field or the run's flag, inherited by children) delegation
may narrow parent roles and limits but never create authority for descendants. By default (ADR 0063
section 5) a child's roles are its own: they are neither compared with nor clamped by a parent role,
and the parent's limit override rules pass through by role name. Children share the root's limiter,
budgets, quiescence and cancellation; parked child frames cannot keep a run artificially active.
Journal child changes individually. See
[ADR 0026](../../../docs/decisions/0026-inline-children-and-definition-registry.md).

Registered harnesses share the existing effect path; never introduce untracked custom dispatch.
Preflight names/revisions before effects, including declared children hidden by settled-map replay
and declared children that a resumed or forked source never recorded at that declaration path. Keep
adapter factories lazy on replay, named overrides ahead of the legacy catch-all, and explicit
adapter-mode changes guarded. Under strictProfiles, roles own declared capability keys; under
`requireGrants`, child delegation cannot enlarge opaque controls. Preserve frozen built-in
revision-one hashes and normalize legacy names only in read views. Helper metadata is observational;
local usage is separate from agent attempt counts, and reports must stop when the callback returns.
See ADR 0027.

A typed call of a built-in adapter gets its answer through `ReportGate` (`report-gate.ts`) unless it
says `answerBy: 'native'`; `reportsByDefault` in `harness-registry.ts` names the adapters. The gate
is the only place that judges a report, counts refusals or ends a reporting session. Save a verdict
in the attempt's record before the agent is answered. After a final verdict the program's own end is
a warning, not the outcome, except under `onPermissionDenied: 'fail'` when nobody knows how many
tools it refused; a session without an accepted report always fails, and never falls back to the
response text. `answerBy` is policy: it is removed before the request is hashed. A resume can finish
an unfinished step with the last report of its last session. `saved-report.ts` is the single place
that says when: nothing but the schema may have changed, and the checkout must be as the session
left it. It completes the old attempt and adds none, so no admission, limit or cap applies. That
attempt goes last in `attemptHistory`, because readers take the last one for the one that says how
the step ended. An attempt that fails for good spends its accepted report (`spendReport`). See
[ADR 0071](../../../docs/decisions/0071-answer-through-a-report-tool.md).

An attempt after the first goes on with the last session of its step. `continue-session.ts` is the
single place that says which session, when not and why, and what the agent is told, for a retry, a
resume and tick alike. Two programs must never write to one conversation: keep the check for a
program that nobody has seen end (`unreleased` in `runner.ts`) and the orphan refusal of a resume.
The attempt records `conversation` before its program starts, so that a crash or `workflow rm` can
find the files; only `conversation-files.ts` touches them, and only files that name the session.
Keep them while the step is unfinished, delete them after the save that ends it, and never touch
them from a rehearsal, whose record is a copy. A call with a checkout asks twice, because its
directory depends on the answer: before the checkout, from the record, and then as every call does.
When the second answer is no, the attempt leaves the old checkout and gets a clean one
(`EarlierCheckout.renew`). `RunWorktrees.reopen` must refuse a checkout in which no program can
start, because an attempt without a session does not count, and every resume would then repeat it.
After the program has ended, set the attempt's usage before the first `await`, because a call that
waits for the slot reads it at once. See
[ADR 0074](../../../docs/decisions/0074-continue-the-last-session.md).
