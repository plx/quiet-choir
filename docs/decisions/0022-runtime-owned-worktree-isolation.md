# 0022: Runtime-owned worktree attempts and explicit integration

Status: accepted. Amended below, most recently by #759 (a merge into the checkout refuses only
uncommitted changes to tracked files, so the Decision's "clean source checkout" describes the
original rule), #771 (one base pin per commit, and no shared checkouts), #773 (what prepares a new
checkout, once; [ADR 0073](0073-project-file-and-approval.md) adds the committed project file), #948
(a reset moves no branch), #961 (a reset covers the files inside submodules) and #967 (a checkout
keeps its own `.git` file). Amended by #23 on 2026-12-24: a resume captures the checkout that a dead
or failed session left, without a reset, when the report of that session finishes its step. The
ledger then also keeps the prepared names of a per-call checkout, and the tree that a read-only call
must leave
([ADR 0071](0071-answer-through-a-report-tool.md#amendment-a-resume-uses-saved-reports-23)). And an
agent attempt that goes on with a session works in the checkout of that session, so the Decision's
"fresh detached checkouts" holds for new sessions
([below](#amendment-a-session-goes-on-in-its-checkout-23-2026-12-24)).

## Context

A durable reset step before an agent replays on resume, leaving the retried writer on top of partial
edits. Native harness worktree flags do not expose the directory or commit lifecycle to the engine,
and cannot coordinate local callbacks and commands. Isolation must therefore belong to
orchestration.

## Decision

The runtime uses its existing `ProcessRunner` port for Git and the existing durable process owner.
Harness adapters receive only a remapped `cwd`. Per-call attempts use fresh detached checkouts from
a base pinned before invocation. Successful validated trees become fixed-identity snapshot commits
and run-owned refs, recorded alongside the output. Physical paths are excluded from semantic
identity. Ordinary agent results retain their existing shape; isolated results add `worktree`.

A per-run namespace separates cache/ref ownership even when state containers reuse a run ID. Shared
handles have a pinned base and latest completed snapshot. A resource lock spans reset, invocation,
validation, capture, and durable save. Queued cancellation releases its position without starting
work. Failed snapshots never advance a handle. Missing caches rebuild; ignored dependency caches
survive resets. Completed handle creation cannot be reused into a different run.

Integration is a named effect with ordered inputs. `merge-tree` computes clean trees without
touching the checkout. Rebase/squash use a synthetic current-tree commit parented on the source
base, avoiding a dependency on newer `--merge-base` support absent from Git 2.38. Conflict status
comes from Git's exit code even when no filenames are reported. Report mode skips conflicting inputs
and continues; fail mode publishes nothing. Merge mode retains source parents, and squash emits one
final commit.

Persist the initial target value and resolved inputs before computation, and the computed result
before publication. A compare-and-swap publishes refs; retries recognize an already-published
result. Branch targets must be unoccupied, and only explicit checkout targets may fast-forward a
clean source checkout. Integration locks remain held through the final effect checkpoint.

Cleanup uses only recorded run-owned paths and refs, never global pruning or garbage collection.
Default retention removes all caches on completion but keeps failed attempts while recovery remains
possible. Source-free CLI cleanup acquires the ordinary writer and orphan checks. Explicit ref
cleanup compares recorded values and refuses changes or symbolic redirection.

## Consequences

Git 2.38+ and an injected process adapter are required for live isolation. Base files are committed
state; dirty files are warned about and excluded. Setup is repeatable live provisioning under the
nested-effect guard. Isolation is not a sandbox, and external effects remain at least once. Sharding
is still suitable for structurally disjoint edits. Worktree policies do not authorize tools or
grants.

The protocol relies on [merge-tree](https://git-scm.com/docs/git-merge-tree/2.38.0),
[commit-tree](https://git-scm.com/docs/git-commit-tree), and
[update-ref](https://git-scm.com/docs/git-update-ref). See [the operational guide](../worktrees.md).

## Follow-up from Workflow Lab Batch 02

Sibling Git registrations are serialized per repository without serializing their agent work.
Concurrent setter SIGKILL tests exposed a Git registration window: a planned checkout can have an
empty `commondir`, which prevents subsequent worktree creation. Resume reconciles only that narrow
state after ownership recovery and before live Git worktree operations. Both directions of the
checkout/registration link must match the ledger-owned path, the metadata directory must remain
inside the recorded repository, and publication checks the empty-file digest. Completed effects,
refs and failed per-call cache reuse rules are unchanged. Unowned or otherwise corrupt Git metadata
is not repaired implicitly.

## Amendment: definition-level policy and capture exclusion (#152)

`WorktreePolicy` can be declared on the root workflow definition (`defineWorkflow({ worktrees })`),
so CLI runs get `setup` without embedding code, and it gains `captureExclude`. Only the root
definition is read; a child's field is ignored. `RunOptions.worktrees` (and the CLI's
`--worktree-keep` and `--worktree-root`, recorded by the launch policy of ADR 0035) overrides it
field by field. One pure validator (`worktree-policy.ts`) serves the definition at load, the run
options and the CLI flags. The policy stays outside step identity and the workflow fingerprint.

Capture no longer stages everything. After setup returns, the runtime records the untracked,
non-ignored paths in the (previously clean) checkout with
`git status --porcelain -z --untracked-files=normal` and saves them on the ledger cache entry
(`setupPaths`, optional, so older records parse) before any harness work. Capture runs
`git add --all` with a NUL-separated pathspec list on stdin: `.`, each setup path as
`:(exclude,literal,top)`, and each `captureExclude` pattern as `:(exclude,glob,top)`. Stdin keeps
long lists clear of the argument limit, and reading the saved entry keeps a resumed capture
consistent. `normal` collapses a new untracked directory into one path, so a dependency tree setup
creates without an ignore rule is not persisted as thousands of pathspecs; the cost is that an agent
file inside a setup-created untracked directory is not captured. Tracked files that setup modifies
are captured, because excluding tracked paths would also hide real edits to them. A handle records
its setup paths again on every preparation, since the reset and clean remove setup's untracked
artifacts.

A captured symlink (mode 120000, added, modified or type-changed relative to the attempt's start)
whose target is absolute or climbs out of the repository lexically from the link's directory adds a
worktree warning naming the step, link and target. It is a warning, not a refusal: an absolute link
can be intentional, and the target is never followed. A run's cache root stays pinned on first use;
a different requested root on a later execution now adds a warning naming both paths instead of
being ignored silently.

## Amendment: caller-supplied merge commit message and identity (#153, 2026-10-02)

Merge commits may take a caller-supplied message and identity (`MergeOptions.commit`). The identity
(`quiet-choir`, an explicit name and email, or `git var` output from git config, with the timestamp
dropped) is resolved once while the merge is prepared and recorded in `MergePreparation.commit`
before any commit is made, so retries and resumes reproduce the same commit IDs; it is never re-read
from git config. The message goes on the final commit only. The requested form enters step identity
only when supplied, so existing merge digests are unchanged. Snapshot commits keep the fixed
`quiet-choir` identity.

## Amendment: the types promise the captured change (#769)

The result schema already required `worktree` on every isolated agent result, but `AgentResult`
typed it as optional, so callers guarded against a case that cannot happen. `text` and `object` now
return `IsolatedAgentResult` when the call certainly passes `worktree`. The signatures infer the
call's whole options object, as `bind` does, and not only the `worktree` value. That keeps the field
optional for a conditional spread, and keeps one callable `text` on a client chosen at run time. An
overload per case breaks the second, and inferring only the value breaks the first. An inferred
object loses TypeScript's excess-property check, so the parameter type restores it. That check
cannot be decided for a type parameter, so a helper takes `options: BoundCallOptions`, not
`<O extends BoundCallOptions>(options: O)`. No record, schema or step identity changes.

## Amendment: pinned starts and exact publication (#768)

Preparation took the target's current value as the start, and later checks compared only against
that value. A workflow that verified one integration and published in a second merge therefore
published whatever the target had become, and nothing in the result said which commit a merge
started from. A guard step before the merge still left a gap between the check and the preparation.

- `MergeResult` gains `base`, the start. It is optional, because recorded results lack it. Identity
  hashes the result schema, so a frozen copy without `base` (`mergeResultIdentitySchema`) stays the
  hashed one and completed merges keep their fingerprints.
- `MergeOptions.onto` names the start. Preparation refuses a checkout, or an existing branch, that
  holds another commit. For a run-owned ref or a missing branch it replaces `HEAD`.
- `MergeOptions.from` publishes an earlier result. It records that result in the preparation instead
  of computing one, so the existing publication, its compare-and-swap and its recovery apply
  unchanged. A target already at the result is accepted, as on a resumed publication.

`onto` alone was not enough: equal inputs give an equal tree but new commits, since dates and
generated messages differ, so an approved commit ID would never be the one that lands. The two
options enter the step input only when supplied, as `commit` does; `from` enters as its `base` and
`commit`. The pinned commit is compared once, before the preparation is saved. A refusal saves no
preparation, so a resume compares again. The real merge and the dry-run preview share both checks:
`mergeStart`, and `checkDescent`, which refuses a `from.commit` that does not descend from
`from.base`. Only a result built by hand can fail the second one.

## Amendment: effects that change nothing on a handle (#774)

Capture compared the tree only with the handle's base, so an effect that changed nothing on a
changed handle still made a new snapshot commit and pin, and its receipt looked like a change. It
now compares with the snapshot the effect started from as well, after the base, and keeps that
snapshot and its pin when they are equal. A repeated `commit` in a handle's receipts therefore means
that the effect changed nothing. Receipts stay cumulative, and saved ones replay as saved.

The files of one effect need no new field or option: `HEAD` in a handle's checkout is its latest
snapshot, which is now a documented guarantee, so `std.exec.head` and `std.exec.changedFiles` answer
it for agents, commands and steps alike.

## Amendment: read access for isolated calls (#770)

Gates and reviewers run in a fresh checkout of one commit, and the runtime captured whatever they
changed and reported success. Workflows checked the receipt in their body, after the step had
completed, where neither `retry` nor `onError` could act on it. A per-call checkout now takes
`access: 'read'`.

- The check runs in place of the capture, inside the attempt, so the failure follows ADR 0007 like
  any other: it can be retried or settled, and the attempt keeps its usage and session.
- Its kind is `permission`, which `onPermissionDenied: 'fail'` already uses for an agent that went
  beyond its role. A new kind would add a value to every retry filter for no new decision.
- It stages the checkout before the call and after it, through the same pathspecs as a capture, and
  compares the two trees, not the second one with the base. So the agent is not blamed for a
  lockfile that `worktrees.setup` rewrites, or for a committed file that Git stores in another form
  when it is staged again, such as a CRLF file that `.gitattributes` now declares as text.
- Only `'read'` enters the step identity, so other calls keep theirs. The default normalizes away.
- `ctx.worktree` does not take it: a handle exists to be written by several effects.

The guide does not promise that a read-only call has its checkout to itself, which leaves room for
readers of one commit to share a checkout (#771).

## Amendment: completed checkouts are removed once saved (#795)

Caches were removed only when an execution ended, so a wide fan-out held every completed checkout
and its installed dependencies at once, although nothing reads a per-call directory after its
capture. A per-call attempt's cache is now removed as soon as its outcome is saved, if the policy
does not keep it. The removal uses the same ownership checks, bounded lock wait and warnings as the
cleanup at the end, which still runs and tries a failed removal again. It is awaited inside the
effect, so suspension and cancellation drain it; the agent's admission ended with its call. Under
`'none'`, a failed attempt's cache goes before the retry delay, which already runs meanwhile. The
ledger's `removed` state is saved by the next save. If the process stops before that, a later
cleanup finds the directory missing and unregistered, and marks it.

A handle's cache still waits for the end of the execution. An explicit release of a handle was
proposed in #795 and is not part of this change.

## Amendment: a removal that Git did not finish (#889)

`git worktree remove` deletes files in directory order, so a stop can leave a checkout without its
`.git` file. Git refuses to remove or use such a directory, so every later cleanup failed, as did
the next effect on a handle.

- Git still removes a checkout first. When it reaches its 10 s limit, or the `.git` file is missing
  after it failed, the runtime deletes the directory itself and runs the same command again. Git
  accepts a registered path that is missing, and drops only that registration. A global
  `git worktree prune` would also forget a user's worktree on a volume that is not mounted.
- The direct deletion uses the checks that `workflow rm` applies when the repository is gone, now
  shared by both (`ownedCacheExists`). It runs outside the administration lock of ADR 0032, so a
  large checkout does not hold the lock for longer than Git's limit. A longer limit would.
- A cancelled cleanup and a registration that someone locked are left as they are, with a warning.
- A handle's checkout in this state is deleted and created again before its next effect. Only
  directories that the ledger already names are treated this way. If the registration is locked, the
  effect fails instead and the files stay, because Git does not create a locked worktree again.

## Amendment: files that only Git changes (#890)

`git add` stores a file in another form when its attributes changed after it was committed, for
example a CRLF file that `.gitattributes` now declares as text. Every writing call then captured
that file as `modified`, and `std.patterns.isolatedEdits` with `owns` rejected every item. Whether
Git looked at the file at all depended on file times, so a large checkout could behave differently,
and a read-only call could still be blamed when the agent only touched the file.

- After staging, the runtime compares the index with the commit that the checkout started from. A
  modified file whose bytes are exactly that commit's blob gets this blob back in the index. The
  snapshot then holds the bytes that are in the checkout, so no edit can be lost, and a later merge
  does not carry the conversion.
- The comparison is with the stored bytes, not with a second staged tree. Two staged trees are also
  equal when the agent converted the line endings, which is a real edit.
- A file that the checkout itself converted (`eol=crlf` with mixed line endings, `ident`) can differ
  from its blob. It is captured as before.
- `git add --renormalize` in an isolated call has no effect on the snapshot, because it changes no
  file. The guide says to run it in the repository.
- Read-only calls use the same staging, before and after the call.

A warning that names the files was the alternative. It would leave `owns` unusable in such a
repository until someone converts the files.

## Amendment: a creation that was killed (#893)

`git worktree add` locks its registration with the reason `initializing` until the checkout is
complete. A killed one leaves that lock, so Git refused to remove the checkout or to create it
again. Every cleanup only warned, `workflow rm` stopped, and a handle could not be used again.

- The runtime discards such a checkout when its cache is still `planned` and the reason is exactly
  `initializing`. The ledger saves `planned` before Git starts, now also when a handle's removed
  checkout is created again, and `ready` after Git has finished. So a lock with this reason on a
  `ready` cache is not Git's, and is kept like every other lock.
- It deletes the directory first, with the checks of #889, and then runs `git worktree remove` or
  `add` with a second `--force`. Git refuses to remove a checkout that it had not linked yet, even
  with both, but it accepts a registered path that is missing.
- Nothing is discarded while a recorded Git process still runs. Only the run itself creates the
  path, and it opens only when no recorded process of an earlier owner is alive. In the same
  process, a running `git worktree add` holds the administration lock of ADR 0032, which listing the
  registration needs.
- A Git process that its killed owner had not recorded yet is not seen, as
  [process ownership](../process-lifecycle.md) says. If it still runs, a resume deletes its checkout
  and creates it again at the same path. That Git then fails, because nothing reads its output, and
  deletes the new checkout and its registration. The step that uses the checkout fails, and another
  resume creates it again. Before this change the resume failed instead and deleted nothing. The gap
  lasts only until the process record is written, so the runtime accepts it.
- The repair of an empty `commondir` on resume now passes over a registration that has this lock and
  no `commondir` yet, and an empty `.git` file. Both stopped the resume. Git can still list these.
- A cleanup now makes the same repair for each `planned` cache before it lists the registrations.
  Otherwise one empty file blocks the removal of every checkout until the run is resumed.
- Git can also leave a directory that it does not list: before it has written the registration's
  `gitdir`, or when it is killed while it undoes its own work after a cancellation or a time limit.
  A cleanup deletes such a directory only for a `planned` cache, and only if it has no `.git` file
  or one that names a missing registration of the recorded repository. A `ready` cache can hold
  work, so an unregistered one is still refused. A resume still refuses a `.git` file that names a
  missing registration, as before; `workflow clean` removes the checkout first. (Amended by #899
  below.)

## Amendment: resuming after a creation that Git was undoing (#899)

On a cancellation or at its time limit, `git worktree add` deletes the registration and then the
checkout. If it is killed in between, the `.git` file can still name the registration that is gone.
A cleanup already deleted such a checkout, but a resume refused it, and every step that needed a
worktree failed until someone ran `workflow clean`.

- A resume now passes over this checkout, and the next use of a handle deletes it and creates it
  again. The conditions are those of a cleanup: the cache is `planned`, Git does not list the path,
  and the `.git` file names a missing registration directly inside the recorded repository's
  `worktrees` directory.
- This is safe because a `planned` checkout holds only what the unfinished `git worktree add` wrote.
  The cache becomes `ready` before setup or any effect can use the checkout, so a `ready` one is
  never deleted this way. The files come again from the handle's pinned commit.
- The gap above for a Git process that nobody recorded is the same here.
- A resume still refuses a `.git` file that names a missing registration anywhere else, because that
  checkout is linked to something that this run did not create. All other checks of the registration
  are unchanged.

## Amendment: fresh checkouts for commands and local steps (#772, 2026-12-24)

Only agent calls could ask for a fresh checkout. A test or a probe of one commit needed a handle:
one more effect, one lock for every command on it, a snapshot whenever a test wrote a file, and a
checkout that stayed until the execution ended. `ctx.exec`, `ctx.exec.json` and `ctx.step` now take
`true` and `{ base }`, with the attempts, base pin, `setup` and early removal of an agent call. The
identity is that of an agent's selection, and a handle's is unchanged.

- What the effect writes is thrown away. Nothing is staged, committed or pinned beside the base, and
  the saved receipt is the empty one. `exec.json` and `ctx.step` return the author's own value, so
  they have no place for a change, and most of these commands are tests that would pay for a capture
  that nobody reads. The cost is that a formatter run this way loses its work without a warning. The
  guides and API comments say so, and a handle covers that case.
- An opt-in capture for plain `ctx.exec` can be added later without changing this default.
- `access` stays an option of agent calls. A command's writes go with its checkout, so there is
  nothing to check.

This also settles the release of a handle that #795 asked for. Its workflow made one handle for each
probe only because a local step could not have a checkout of its own. With one, the checkout goes
when the step is saved. So there is no early release: a handle is for effects that share files, and
its checkout still stays until the execution ends.

## Amendment: a branch that outlives a run stays with the workflow (#681, 2026-12-24)

#681 asked for a worktree that adopts an existing named branch, is shared by several runs and keeps
the agent's own commits. The runtime does not get that mode. It would undo two rules that recovery
relies on here: a handle belongs to one run, and every live attempt starts from its latest snapshot.
It would also need locks, ownership and cleanup of its own across runs. The two packages that keep
such a branch, execute-epic-ticket and merge-down, do it in versioned local steps on a persistent
checkout. Most of that code is their policy: when to refuse, how to rebase and what the push may
replace. A runtime option would not replace it.

## Amendment: prepared files stay out of every snapshot (#913)

Capture relied on `git add` to leave out what setup made: the recorded untracked paths by an
exclusion, everything else by the ignore rules. Neither applies to a file that is already in the
index. An agent that ran `git add --all && git commit` put a linked `node_modules` into the
snapshot, and one that forced in an ignored `.env`, or removed its ignore rule, put a secret there.
`ctx.merge` then published it.

- After setup, the runtime lists the ignored names as well as the untracked ones. After staging, it
  compares the index with the starting commit and puts each listed name back to that commit's state
  with `git reset <start> --pathspec-from-file=-`. If there was something to put back, the run
  warns. `setupPaths` keeps its meaning, the untracked names that `git add` passes over.
- An exclusion of the ignored names in `git add` was the first idea. Git exits with 1 when an
  exclusion names an ignored file, so every isolated step would fail.
- Only names are compared. The same content under another name is captured, and an agent that pushes
  its own commit is not stopped.
- Ignored files outlive a step on a handle, so the runtime has to tell what setup made from what an
  earlier step left. Otherwise a build output from one step could not be committed by the next. The
  cache entry of a handle therefore keeps the prepared names (`preparedPaths`, record schema
  revision 29), and a preparation lists the checkout before and after setup. The list is removed
  while setup runs. After an interrupted or failed setup there is none, and everything in the
  checkout counts as prepared, because a file too few in a snapshot is better than a published
  secret. Setup is not part of a step's identity, so a resume can come without one. It then uses the
  saved list, or lists the checkout if there is none. A handle that never had a setup has an empty
  list, so the two cases stay apart.
- Setup can also write into what a step left. Before and after setup, the runtime reads the inode,
  size and change time of each such file, and of everything in such a directory. What differs counts
  as prepared, a directory as a whole. Comparing only the directory itself would miss a file that
  setup overwrites or adds further down. The cost is about 1 to 5 seconds for 50,000 files on a busy
  machine, only for what steps left, and only on a handle with a setup.
- The names of a per-call checkout are not saved. Each attempt prepares a new checkout, and the
  ledger is written often, so thousands of ignored build outputs in every call of a map would make
  the record grow for nothing.
- Git's output is decoded as UTF-8. A prepared name that is not valid UTF-8 cannot be passed back to
  Git, so a step fails if such a file is staged. The runtime's own `git add` stages it unless Git
  ignores it, so setup must not create one without an ignore rule.

## Amendment: untracked files in the target checkout (#759, 2026-12-24)

A merge into the checkout refused any untracked file that Git does not ignore. So a run that wrote a
new file with `ctx.writeFile` could never publish afterwards, and an uncommitted input file stopped
a run whose agent calls were already paid for. The rule protected nothing: a fast-forward does not
touch an unrelated untracked file, and refuses to overwrite one.

- The check before the preparation and the one before the publication now read
  `git status --untracked-files=no`, so only changes to tracked files refuse the merge. They stay
  refused also where the merge does not touch the file: a checkout with staged or edited files is
  one that somebody works in. The message names the first ten.
- Git decides about untracked and ignored files in `git merge --ff-only --no-overwrite-ignore`. A
  refusal comes after the integration is recorded, with the reason `publish-refused`. When the merge
  throws, a resume publishes that integration once the file is gone; under `onError: 'return'` the
  refusal is saved and replays (ADR 0007). A second implementation of Git's rule in the real merge
  could only disagree with it.
- The dry-run preview cannot run that command, so it looks for such files itself (ADR 0016).
- The merge's identity does not contain the check, so no step changes its identity.

`std.exec.assertClean` is the same check for the start of a workflow. It recorded the status and
threw in the body, so its own remedy, to clean the tree and resume, replayed the old answer. It is
now one local step that fails, as ADR 0007 has it for any effect that did not succeed. A completed
`assertClean` step of an earlier build is a command, not a local step, so its run does not resume.
`std` builds on the public entry point only (ADR 0068), so the helper does not share the merge's
code. With `allowUntracked: true` it asks Git the same question, and a test runs both on the same
checkouts.

## Amendment: one base pin per commit, and no shared checkouts (#771, 2026-12-24)

Each per-call isolation pinned its base under its own step, so twenty readers of one commit left
twenty equal refs. A run now pins each base commit once, in the ref of `base:<commit>`.

- An execution remembers the pins that it made, and concurrent calls wait for one `update-ref`. Two
  of them that both expect a missing ref would otherwise race. The shared command follows the run
  and not the scope of the first call, whose cancellation must not fail the others. A failed pin is
  forgotten, so a retry tries again.
- Pins of handles, snapshots and merges keep their own refs, because each of them can move or name
  another commit. The ledger's shape is the same, and old pins stay until `workflow clean --refs`.

Sharing one checkout between readers was considered and not taken. The saving is one
`git worktree add` per reader, and no workflow in this repository reads one commit widely enough to
need it. The price is the guarantee of #770: in a shared checkout, nobody can tell which of several
overlapping readers wrote a file. So one stray write would fail all of them, or leave verdicts about
a tree that was not the pinned commit. A pool behind `access: 'read'` can still follow without an
API change, which is why the guide does not promise readers a checkout of their own.

## Amendment: exclusions that hold, and that Git accepts (#924, #925, 2026-12-24)

Capture passed each setup path and each `captureExclude` pattern to `git add` as an exclusion. Git
exits with 1 when the text of a pathspec before its first wildcard names an ignored path, or
something in one, and it makes no exception for an exclusion. So a step failed after the agent's
work when the agent added a linked `node_modules` to `.gitignore`. With `captureExclude: ['tmp/**']`
in a repository that ignores `tmp/`, a step that wrote there failed too. Git also refuses an
exclusion that names something behind a symbolic link.

- **Setup paths are still passed as literal names.** If Git refuses one, `git status` lists what is
  still untracked and not ignored, and a second `git add` excludes only the setup paths in that
  list. Git accepts all of these, and it does not take the others anyway. The second round runs only
  after a refusal, and no name is special.
- Passing every setup path as a glob that changes nothing, such as `[n]ode_modules`, needed no
  second round. But Git compares each file with each glob, and 3,000 generated files beside 20,000
  tracked ones took 13 seconds instead of 1.5.
- `git check-ignore` was the other alternative. It refuses a path behind a symbolic link itself.
- **`captureExclude` patterns do get such a wildcard,** as in `[t]mp/**`. They are few, and an
  ignored name in one is normal, so a refusal would come with every capture. The wildcard needs an
  ASCII letter or digit, `_` or `-` in the first segment. A backslash would work for every name, but
  Git on Windows reads it as a separator. A pattern without such a character is passed as before.

An exclusion says only what `git add` passes over. A file that the agent had staged or committed
stayed in the snapshot, although it matched a `captureExclude` pattern. Before `git add`, the
runtime now puts the index entries that match a pattern back to their state at the start of the
effect. Prepared files need the opposite order (#913): the exclusions do not cover those that Git
ignored when setup returned, so they are taken out after `git add`.

- A matching tracked file keeps its content. An `access: 'read'` call does not fail over a match.
- If the agent put a file or a link in the place of a directory that held a match, the new file or
  link is captured and the match is not. With the reset after `git add`, the snapshot would have
  lost the new one without a word.
- There is no warning. A prepared file in a commit is an accident, while the patterns are the
  author's own choice.

## Amendment: preparing a new checkout once (#773, 2026-12-24)

Only `worktrees.setup` could prepare a checkout. It is a callback, so someone who runs a finished
package could not use it, and it runs before every effect on a handle, which is wrong for an
install. Two steps now run before it, each once per checkout: the copying of ignored files
(`worktrees.files`) and one command, the hook `worktree.created`. Both can come from a flag,
`RunOptions` or the root definition.

- **Two mechanisms, not one.** Which files a worktree may have is a property of the repository, and
  other tools already read it from `.worktreeinclude`. What installs the dependencies is a command.
  The files are copied without being asked, because committing that file already says that worktrees
  may have them. The CLI names the copied files, since an agent can now read them, and the record
  keeps the names for an embedded caller.
- **waft copies.** The runtime has no copier of its own. Two would have to stay equal, and waft does
  this carefully. The price is an installation, so a missing waft stops the run before the checkout
  is made: an agent without `.env` could not run the tests, and would still be paid for. waft reads
  every linked worktree, so it fails when Git adds or removes one at that moment. It therefore runs
  under the administration lock of [ADR 0032](0032-interprocess-worktree-administration-lock.md). A
  command that replaces waft does not, because it can do anything, also start another run.
- **The order** is files, hook, `setup`. The issue proposed the operator's command last. If an
  author's `setup` links `node_modules` to the source checkout and `npm ci` runs afterwards, npm
  deletes the packages in the source checkout through the link.
- **Once per checkout.** The cache entry of a handle says which of the two are done (`created`), and
  only after both succeeded. While they run it says `preparing`. If that is still there at the next
  effect, the runtime makes the checkout again: waft does not replace a file, so a corrected `.env`
  would not arrive, and a hook could stumble over half of its own work. In a new checkout `setup`
  must succeed too before the mark goes, because a copied file can also be why it failed. In one
  that an effect has used, a failed `setup` does not cost what that effect left. A step that had
  nothing to do is not marked. So a resume that brings the first hook runs it in a checkout that a
  failed effect kept, which is the usual reason to add one. The reset of a handle keeps what the two
  left, with `git clean -e` for the names that Git would delete. What `setup` left is removed as
  before, because `setup` makes it again.
- **Tracked files are put back**, with a warning. Otherwise a lockfile that `npm install` rewrites
  would count as the agent's edit in a per-call checkout, and vanish before the first effect on a
  handle. HEAD is detached before the reset, because a reset moves the branch that is checked out,
  and that branch is the user's. A submodule at another commit is put back as well, because a reset
  leaves it alone. What cannot be put back is a configuration failure, not a warning.
- **A failure is a configuration failure**: never retried, never settled. A broken install must not
  be saved as "the agent failed". `setup` keeps its softer rule, because it is code that can handle
  its own failure.
- **Capture** treats all three alike: what #913 and #924 decided for the paths of `worktrees.setup`
  also holds for the copied files and for what the hook made.
- **No removal hook, no hook per step and no hook for a run.** Nobody needs the first yet, and the
  others are a step or a command before the run. A flag names its event, so another event needs no
  new flag.
- **The layers** are one pure function (`configuration-layers.ts`): the last layer that sets a
  setting wins, and "nothing" is a value. With a fixture harness only what is given for the run
  counts, so a test neither needs waft nor pays for an install. The run saves one entry per layer
  with its source, for people and `workflow inspect`; no execution reads a command from there.
- **The project layer is prepared but not used.** A committed file may name a hook later. Its
  command must then be approved, so the one function that starts a hook already refuses a command
  from that layer unless a check allows it. [ADR 0073](0073-project-file-and-approval.md) adds that
  file and that check.

The two packages that make their own checkouts do not get either step. Their checkouts stay across
runs and move from pull request to pull request, so "once" would leave old dependencies there, and
their agents' commits are pushed without passing the capture that keeps a copied `.env` out.

## Amendment: a reset moves no branch (#948, 2026-12-24)

An effect on a handle can check out a branch of the user's repository. The reset before the next
effect was a plain `git reset --hard`, which moved that branch to the handle's snapshot. The reset
now does what #773 does after a hook: it detaches HEAD first, and it puts back a submodule that has
another commit than the snapshot records. Only a merge with an explicit target moves a branch.

A submodule can lack the recorded commit, for example after a shallow update. That is a
configuration failure, because no retry helps and it says nothing about the step. The runtime does
not make the checkout again by itself, because that would lose the ignored files of earlier effects.

A checkout can lead to a submodule of the user's main checkout, through a link in the place of a
directory or through a `.git` file. `worktrees.setup` and the hook are the usual authors of such a
link. The runtime puts back only a submodule whose own checkout is inside this one. A reset removes
a link in the place of a submodule or of a directory above it, and nothing is written behind it. Git
cannot decide this: 2.43 leaves a link that leads to the recorded commit, and 2.56 refuses to reset
while there is one above a submodule. So the hook cannot link a submodule and gets a warning;
`worktrees.setup` can, because it runs again before every step. A `.git` file that leads to a
repository at another commit is the configuration failure above. Every reset passes
`--no-recurse-submodules`, because `submodule.recurse` in the user's configuration makes Git follow
such a link, and fail in a new checkout whose submodules are empty.

## Amendment: a reset covers the files inside submodules (#961, 2026-12-24)

`git reset --hard` and `git clean` do not go into a submodule, so what a failed effect changed in
one stayed for the next effect. The reset of a handle now does both in every submodule that has a
checkout of its own there, at any depth. As in the checkout itself, ignored files stay, and so does
what the copied files and the hook left. Their names are in the same saved list (`created.paths`),
as `sub/name`. A tracked file that the hook changed in a submodule is put back at once, with the
warning that the hook gets for other tracked files.

- **Whose checkout it is.** The rule of #948 holds, and it is checked more strictly, because the
  reset now writes at every effect and not only when a commit differs. A `.git` file can also lead
  to an ordinary repository or to a linked worktree somewhere else. Git then takes the directory of
  that file as the checkout, but HEAD and the index are the other one's. So the place of the Git
  directory decides, not its name. It counts as the submodule's own when it is the `.git` directory
  there, when it lies in `modules/` of the Git directory of the checkout above, where Git puts it,
  or when it is a linked worktree that names this `.git` file. Any other one is left alone, such as
  a clone made with `--separate-git-dir`.
- **A branch stays checked out** in a submodule that is at the recorded commit. The snapshot records
  that commit, and the reset to it moves nothing.
- **A completed effect can lose work.** A snapshot holds only the commit of a submodule. Before, the
  files of an effect that forgot to commit there were still seen by the next one, by accident, and
  never by a merge. Now they are removed, so the capture warns and names the submodule and the
  files. It is a warning and not a failure, because build output that nobody ignores looks the same.
  What was there before the effect does not count. A resume that finishes a call with its saved
  report knows only the names of that, not the files' states: `preparedPaths` has them for a call
  with `answerBy: 'report'`.
- **A submodule further down can stay at its commit.** The snapshot records only the commits of the
  submodules of the checkout itself, so only there is a missing commit a failure. An effect that
  succeeds can move `sub` without fetching what the new commit of `sub` records for `sub/nested`.
  Then the files of `sub/nested` are reset at the commit that it has, with a warning. Deleting the
  checkout would not help, because the effect that fetched the submodules is not run again.
- **No cost without submodules.** Nothing is started when the checkout has no `.gitmodules`. A
  repository that an effect put into the checkout without one is recorded as a submodule by Git, and
  is only put back to its commit, as before.
- **Not `git submodule foreach` and not `submodule.recurse`**: neither checks whose checkout it is.
  Git's own listing is asked with settings that a user cannot override. Only `ignore` in the
  `.gitmodules` of a submodule can hide one below it, so submodules that have submodules are always
  opened.

## Amendment: a checkout keeps its own `.git` file (#967, 2026-12-24)

A linked worktree has a `.git` file, not a directory. When the user works in one and a hook, a
command or an agent copies all of it into the checkout, that file comes along. Git commands in the
checkout then use the `HEAD` and the index of the user's worktree. The runtime's reset detached the
user's branch, and its capture replaced the user's index.

The runtime now reads the file before its first Git command after anything else has worked in the
checkout: after the copied files, the hook and `worktrees.setup`, before the reset, the capture and
the removal. When the file names the registration of another checkout, the runtime finds the
checkout's own registration and writes the file again, with a warning. This starts no process.

It is not a failure, because the rest of the copy is usually what the author wanted, and nothing is
lost. A `.git` directory in that place is a repository of its own, and a Git command there does not
touch the user's; it is still refused as a checkout of another repository. What the hook or the
agent itself does with Git after its copy cannot be prevented.

## Amendment: a session goes on in its checkout (#23, 2026-12-24)

[ADR 0074](0074-continue-the-last-session.md) lets an attempt go on with the last session of its
step. That conversation names the files that the session left, by their full paths, and says what is
in them. So such an attempt needs the old checkout, as it is, although both programs also open a
conversation from another directory. The rule that every attempt starts clean protected a new
session from the unknown edits of another one. A session that goes on made these edits itself.

- **A checkout is reused only together with its session.** `RunWorktrees.reopen` hands it over
  without a reset, a clean, a hook or `setup`. A new session gets a clean checkout, as before. The
  runner asks for the session before it prepares anything. What decides later, such as a program
  that was updated, can still say no, and then the attempt leaves the old checkout and gets a clean
  one.
- **Nothing else may have used it.** Between two attempts, the lock of a handle is free, and another
  effect may take it and reset the checkout. The cache entry names the step and the attempt that it
  was prepared for, so any other use shows, and the attempt starts again. Holding the lock until the
  retry was the alternative. It would make every other effect on the handle wait for a retry delay,
  and could not cover a resume. The entry is not changed when a session goes on: the attempts say
  which session they went on with, and the first of these is the one in the entry.
- **One snapshot has the work of all sessions.** It is compared with the commit that the checkout
  was made from, which is still the pinned base or the handle's latest snapshot. So what prepared
  the checkout, and the tree that a read-only call must leave, are saved with the cache entry for
  every call whose session can go on. The entry of a completed call drops them.
- **A read-only call that changed its checkout starts again,** because what it did wrong is still
  there, and the capture would refuse the result of a session that goes on. So `reopen` compares the
  checkout with the saved `readTree`, whatever the session failed over. When the capture itself had
  found the change, the record says so (kind `permission` with `captureFailed`), and `inspect` does
  not promise that the session goes on.
- **The directory of the call must still be there.** A session can move it, such as a package that
  it renames. The program of the next attempt could not start there, and that would count as no
  session at all, so every resume would try the same again. Going on in the root of the checkout was
  the alternative, but the call asks for that directory.
- **The agent hears why its files could not be captured.** The cause is often in the files, such as
  a new repository without a commit, and stays there when the session goes on. The attempt has the
  diagnostic `captureFailed`, and the message to the agent has the error. A clean checkout was the
  alternative; it would lose work that is done, over something that the agent can correct.
- **A checkout is not prepared later.** A hook runs before the first effect, and what it changes in
  tracked files is put back with a reset, which would delete the agent's work. So when a resume
  brings a hook, or files to copy, the attempt starts again in a checkout that has them.
- **`keep: 'none'` still removes a failed attempt's checkout,** but only once no retry goes on
  there, and at the latest when the execution ends. A resume then starts a new session. A checkout
  in which no session began goes at once.
- **Git's `index.lock` is deleted** when a checkout is taken over. A Git that was killed with its
  agent leaves it, and the capture would fail after the session has been paid for. No recorded
  program of the step is alive then, and nothing else uses this index. A `.git` file that the
  session replaced is put back first (#967), because the lock would otherwise be the user's. The
  reset of a handle deletes it too, in submodules as well, but only after Git has refused to reset.
  Before, every later step on the handle failed until somebody deleted the file.

Commands and local steps have no session, so each of their attempts still starts clean.
