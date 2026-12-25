# Worktree isolation and integration

Use `worktree: true` on a Claude or Codex call when writers may touch the same files, concurrent
commands need a stable tree, or failed partial edits are unsafe to build on. Keep file sharding when
writers have structurally disjoint targets and do not run commands that observe each other's edits.
Isolation is explicit; ordinary calls still run in their configured directory. Commands and local
steps can run [in a fresh checkout](#commands-and-steps-in-a-fresh-checkout) too, for a test or a
probe of one commit.

The runtime creates detached Git worktrees above the harness interface. The harness receives an
absolute `cwd`; native Claude/Codex worktree flags are never used. Git 2.38+ is required. Embedded
callers supply `RunOptions.processRunner`, usually `new NodeProcessRunner()`; the CLI supplies it.
Dry-run synthesizes isolation instead of creating it. An agent call or command with a `worktree` is
planned in an absolute placeholder directory under the cache root that is never created and that
nothing [prepares](#prepare-new-checkouts), and an agent call returns an unchanged change
`{ base, commit: null, ref: null, files: [] }`. `ctx.worktree` returns a placeholder handle, whose
tree never changes, so a `ctx.merge` of it integrates nothing and a branch that needs a captured
change is not reached. A handle that a dry-run resume replays keeps its recorded snapshot. A local
step's callback would find no directory there, so a step with a `worktree` fails with a
configuration error unless `--stub-steps` matches it or a [`steps` entry](rehearsal.md#step-outputs)
of the fixture file has its output. The base is resolved with a read-only `git rev-parse`, so an
unresolvable base or an isolated `cwd` outside the repository fails with the same configuration
error as a real run. A rehearsal runs only read-only Git: `rev-parse`, `--version`, `git status` of
the source checkout, a merge target's `check-ref-format`, `worktree list` and `symbolic-ref -q`,
configuration reads, and a merge preview's quarantined commands (below). Git older than 2.38, an
invalid branch name, a `branch` target that is checked out in any worktree (the current checkout
included) or is a symbolic ref, and a dirty `checkout` target fail as in a real run, and a dirty
source checkout records the real uncommitted-changes warning. Outside a Git working tree a
placeholder of forty zeros stands in, with a warning that the real run would fail. `ctx.merge` over
unchanged changes returns the real no-op result `{ base, commit, merged: [], conflicts: [] }`, where
`base` and `commit` are the existing target branch or `HEAD`. `onto` and `from` refuse a moved
target as in a real run. A dry-run resume or fork that reaches `ctx.merge` with captured commits (a
replayed or reused isolated step) or a replayed `ctx.worktree` handle previews the merge with the
real integration code, so `merged` and `conflicts` (and an `onConflict: 'fail'` error) match a real
merge. Its objects go to a temporary object directory, with the repository's objects as a read-only
alternate, that is removed when the rehearsal ends, so the preview `commit` (dated at the rehearsal
attempt's start) resolves only during the rehearsal and differs from a later real run's. A preview
into the checkout also fails when an untracked or ignored file is in its way. A merge that already
recorded its preparation is previewed from the recorded base, inputs, date, identity and result, as
a resume continues it, whatever `HEAD` is now. A preview needs the repository: outside a Git working
tree it fails with a configuration error. The rehearsal report marks synthesized calls with
`worktree.synthesized` and lists the merges under `merges`, with `merged` and `conflicts`; no refs,
worktrees, cache directories or repository objects are created. To see real captures or run a local
step's callback, rehearse with a fixture harness in a temporary repository: Git, commands, and local
callbacks remain real, while agent responses incur no model calls.

The source directory must belong to a Git working tree with committed history. Isolated calls and
handles start from a commit, so [commit or stash first](#commit-or-stash-before-the-run). Unmet
prerequisites (Git version, repository, cache root, isolated `cwd`, or a foreign handle) are
configuration failures: they are never retried or settled as data, so correcting them and resuming
runs the call live.

```ts
// roster: { Editor: { harness: 'codex', sandbox: 'workspace-write' } }
const edit = await ctx.roster.Editor.text('edit', {
  prompt: 'Fix the failing parser test.',
  worktree: true,
});
const integration = await ctx.merge('integrate', [edit.worktree]);
```

Declare the editing entry in the roster (and grant it under `requireGrants`). Isolation does not
grant tools or filesystem access. It is not a sandbox: a command can still write outside its
directory. Native configuration now defaults to restricted mode;
[harness isolation](harness-isolation.md) explains explicit opt-ins and remaining managed-policy
dependencies. `worktree` is the only checkout selector and `isolation` is only that configuration
mode, so `worktree: true` or a handle combines with an explicit `isolation: 'inherit'` role.

## Check the change before merging it

A prompt that names the files an agent may change is not a check. The result lists every file the
agent changed, so compare the list with what it may touch before `ctx.merge`:

```ts
const checked = std.data.ownedChange(edit.worktree, ['src/parser', 'test/parser.test.ts']);
if (!checked.ok) {
  const files = checked.unexpected.map((file) => `${file.status} ${file.path}`);
  throw new Error(`The editor changed files it does not own: ${files.join(', ')}`);
}
if (checked.change !== null) await ctx.merge('integrate', [checked.change]);
```

`std.data.ownedChange` from `quiet-choir/std` takes files and directories, as paths from the
repository root. `change` is null when the agent changed nothing. A renamed file is always
unexpected, because the change names only its destination; to allow renames, list both paths with
`std.exec.changedFiles` over the change's `base..commit`. The function throws when the call was not
isolated and so has no change. A handle's change is cumulative from the handle's base, so list
everything the whole sequence may touch.

For an agent that should only read its checkout, own nothing: `std.data.ownedChange(change, [])` is
`ok` only when the agent left no change. The check records no step. For several editors at once,
`std.patterns.isolatedEdits` checks each change against its item's paths and leaves out one that
goes outside them.

## Attempt lifecycle

Use `worktree: { base: 'branch-name' }` or `worktree: { base: { commit: 'full-object-id' } }` to
select a base. The default is `HEAD`. The runtime resolves and saves the base before invocation;
resume does not follow a moved ref. It also pins the commit under `refs/quiet-choir/`, once per run
however many calls start from it. Logical options enter the effect identity. Disposable attempt
paths do not. Relative `cwd` retains its position within the source repository, including when the
run starts in a monorepo subdirectory.

Every new session gets a clean checkout. The checkouts of failed, timed-out, and cancelled attempts
are kept according to policy, and only a
[continued session](#when-a-session-goes-on-in-its-checkout) works in one again. A resume can also
capture the checkout that the last session left when its
[saved report](harness-controls.md#what-a-resume-does-with-a-saved-report) finishes the step. Only a
validated successful result is captured. The runtime stages tracked and untracked files, honors Git
ignores, leaves out what [prepared the checkout](#what-capture-leaves-out) and the
`worktrees.captureExclude` patterns (see [cache policy](#cache-policy-and-cleanup)), creates a
snapshot commit with a fixed identity, and pins it under `refs/quiet-choir/<run>/<namespace>/…`.
Hooks and commit signing are disabled for these internal Git operations. The agent need not run Git
commits.

An isolated `object()` or `text()` result includes `worktree: { base, commit, ref, files }`. It is
always there on a call that passes `worktree`: live, on replay and in the `ok` value of
`onError: 'return'`. The types say so (`IsolatedAgentResult`), so it needs no check. When the option
itself may be missing, as in a conditional spread, `result.worktree` stays optional. `commit` and
`ref` are null when unchanged from the base. File statuses are added, modified, deleted, or renamed;
rename paths name the destination. Ordinary and legacy results omit `worktree`, keeping their
existing schema and replay identities. `value()` returns only the output; use a result method or a
shared handle when later integration needs the captured change, or `access: 'read'` when there must
be none.

The directory is a cache, and a completed attempt's directory is removed as soon as its result is
saved. Pinned commits are the durable record. Completed replay runs neither Git nor the harness.
Effects remain at least once: a crash before checkpoint completion may repeat an agent call, and
external writes outside the isolated tree are not rolled back.

### When a session goes on in its checkout

An attempt after the first
[goes on with the last session](harness-controls.md#go-on-with-the-last-session) of its step, and it
does so in the checkout of that session, with every file as the session left it. Nothing resets or
[prepares](#prepare-new-checkouts) it again. The snapshot of the attempt that completes has what all
these sessions changed, and starts from the same base, also when the branch has moved on.

Otherwise the attempt gets a clean checkout and a new session, and `newSession` in its record says
why. That happens when:

- the session cannot go on, for
  [any other reason](harness-controls.md#when-an-attempt-starts-again), such as a changed prompt or
  `retry.session: 'fresh'`;
- the checkout is gone, because `workflow clean` or [`keep: 'none'`](#cache-policy-and-cleanup)
  removed it;
- another effect has used the handle since. It started from the handle's latest snapshot, so it
  never saw the unfinished work, and that work is lost;
- something prepares new checkouts now that this one did not get, such as a `--hook` that comes with
  the resume;
- the session moved or deleted the working directory of its own call, such as a package that it
  renamed. No program could start there;
- the call has `access: 'read'` and its checkout is no longer as it was before the first session,
  whatever that session failed over. The result of a session that goes on there would be refused.

When the answer of a session was good but its files could not be captured, the session goes on too,
and the agent gets that error. For example, Git refuses a new repository without a commit inside the
checkout, and the agent can remove it.

Commands and local steps always start in a clean checkout.

### Commit or stash before the run

Isolated work starts from a commit, never from the files in your checkout. Uncommitted edits and
untracked files are not in it, and the run records a warning when there are any. Before you start:

- Commit what the agents must see, on a temporary branch if you like. This includes a workflow that
  reviews your current changes.
- Stash the rest with `git stash` if the run publishes to the checkout, because such a merge
  [refuses](#publish-to-the-checkout) uncommitted changes to tracked files.

The runtime does not make a commit of your working tree by itself. New files are part of the work,
so it would have to take in every untracked file that Git does not ignore. A forgotten `.env` would
then be shown to the agents, and stay in the repository's objects after the run. When you commit,
you see what goes in.

### Calls that only read

`worktree: { base, access: 'read' }` declares that a gate, audit or review only reads its checkout.
After the output validates, the runtime compares the checkout with its state before the call instead
of capturing it. An unchanged checkout returns the usual receipt,
`{ base, commit: null, ref: null, files: [] }`. A changed one fails the attempt with kind
`permission` and a message that names the files, up to ten. `retry.on: ['permission']` tries again
in a fresh checkout, `onError: 'return'` settles the failure, and no snapshot commit or pin is made.
So `value()` is safe here: no change can be lost with the receipt.

```ts
const commit = integrated.commit;
const verdicts = await ctx.map(
  'review',
  lenses,
  { key: (lens) => lens, version: '1', concurrency: 4 },
  (lens) =>
    ctx.roster.Reviewer.value('read', {
      prompt: `Review this commit for ${lens}.`,
      schema: Verdict,
      worktree: { base: { commit }, access: 'read' },
    }),
);
```

A commit that the agent makes counts as a change. Ignored files, what prepared the checkout, and
`worktrees.captureExclude` matches do not. This is a check after the call, not a sandbox: give the
role read-only tools as well. Every call has a checkout of its own, also when many read the same
commit, so a stray write is blamed on exactly one call. That is not a promise: a later version may
let such readers share one. `'write'` is the default, and only `'read'` enters the step identity. A
`ctx.worktree` handle takes no `access`.

### Commands and steps in a fresh checkout

`ctx.exec`, `ctx.exec.json` and `ctx.step` take `worktree: true` and `worktree: { base }` too. Each
attempt runs in a fresh checkout that is [prepared](#prepare-new-checkouts) first, from a base that
is resolved once and saved, as for an agent call. This suits a test or a probe of one commit:

```ts
const tests = await ctx.exec('test', ['npm', 'test'], {
  worktree: { base: { commit: integrated.commit } },
  onError: 'return',
});
```

**What a command or a callback writes in a fresh checkout is thrown away.** There is no snapshot and
no receipt, and nothing reports which files changed. A formatter, a code generator or `npm install`
run this way loses its work. When the files matter, use a
[`ctx.worktree` handle](#shared-write-test-fix-sequences), which keeps them for later effects and
for `ctx.merge`.

These effects do not wait for each other, and a completed one's checkout is removed as soon as its
result is saved, so a fan-out of probes needs no handle for each probe. When a probe needs its own
preparation, run both commands in one local step, which has one checkout:

```ts
const probe = await ctx.step('probe', {
  worktree: { base: { commit } },
  input: { argv },
  schema: z.object({ code: z.number().nullable(), stdout: z.string() }),
  run: async ({ exec }) => {
    await exec(['npm', 'ci']);
    const { code, stdout } = await exec(argv, { okExitCodes: 'any' });
    return { code, stdout };
  },
});
```

`okExitCodes: 'any'` makes a failing probe a completed step. Without it the attempt fails, and the
default `keep` holds a failed attempt's checkout until the run completes. `access` is for agent
calls only.

A run keeps one ref to each base commit under `refs/quiet-choir/<run>/`, however many commands,
steps and agent calls start from it. It stays until `workflow clean RUN --refs` or
`workflow rm RUN --refs`.

## Runs started in a subdirectory

An isolated call starts in the directory of its checkout that matches the run's directory, and
`ctx.cwd`, `ctx.readFile` and `ctx.writeFile` use that directory too. But a receipt's `files`, a
merge's conflicting `files` and `worktrees.captureExclude` always name paths from the repository
root. In a run started in `pkg/app`, an agent's new `src/x.ts` is reported as `pkg/app/src/x.ts`.
`std.exec.repositoryPrefix` maps between the two with one durable Git call:

```ts
const at = await std.exec.repositoryPrefix(ctx, 'prefix');
const edit = await ctx.roster.Editor.text('edit', { prompt: 'Fix it.', worktree: true });
// Relative to ctx.cwd, or null for a file outside it.
const local = edit.worktree?.files.map((file) => at.toCwd(file.path));
// The repository-relative path of one that is relative to ctx.cwd.
const planned = at.toRoot('src/x.ts');
```

Pass `cwd: at.root` to start an isolated call at the root of its checkout. At the repository root,
`at.root` is `.` and both functions return the path unchanged.

## Shared write, test, fix sequences

`ctx.worktree(id, { base? })` returns a JSON `{ id, path, base }` handle owned by the creating run.
Use it as the `worktree` of an agent call, a local step, or an exec:

```ts
const tree = await ctx.worktree('workspace');
await ctx.roster.Editor.text('edit', { prompt: 'Implement the change.', worktree: tree });
const test = await ctx.exec('test', ['npm', 'test'], { worktree: tree, onError: 'return' });
await ctx.step('inspect', {
  input: { passed: test.ok, testCode: test.ok ? test.value.code : (test.error.code ?? null) },
  worktree: tree,
  schema: z.null(),
  run: async ({ cwd }) => {
    /* local work inside cwd */ return null;
  },
});
const merged = await ctx.merge('integrate', [tree]);
```

With `onError: 'return'` a failing test (a nonzero exit, a signal or a timeout) settles as
`{ ok: false, error }` instead of rejecting. The error keeps the exit code and the start and end of
the output, and replays on resume without rerunning the command, so later steps can branch on
`test.ok`; a caught throwing command would rerun on resume. A settled failure, like any failed
effect, does not advance the handle's snapshot. See [command effects](command-effects.md).

Effects on one handle serialize through result validation, snapshot capture, and checkpoint save.
Before each live attempt the cache resets to its latest completed snapshot and cleans untracked
files, unless an agent's session [goes on there](#when-a-session-goes-on-in-its-checkout); ignored
caches such as `node_modules` remain, and so does what the copied files and the hook left. Missing
directories rebuild from the saved commit. A failed write cannot become the next effect's baseline.

An agent or a command may check out a branch in the handle. The reset detaches `HEAD` first, so the
branch stays where that effect left it, and the next effect starts at the handle's snapshot and not
on the branch. A submodule goes back to the commit that the snapshot records. If the submodule does
not have that commit, the run stops with a configuration error: delete the directory that it names
and resume. The runtime never goes through a link into a submodule of your main checkout, so work in
progress there is safe when an effect, the hook or `worktrees.setup` links its directory. The reset
removes such a link. Only `worktrees.setup` can keep a submodule linked, because it runs again
before every effect; a hook that links one gets a warning, and the directory is empty again.

When you work in a linked worktree yourself, a copy of all of it brings its `.git` file along, and
Git commands in the checkout then change your own `HEAD` and index. The runtime puts the checkout's
file back before it runs Git there, with a warning. Leave `.git` out of such a copy.

The reset also covers the files inside each submodule that has a checkout in the handle, at any
depth, by the same rules: tracked files go back, new files go, and ignored files and what the hook
left there stay. **A snapshot holds only the commit of a submodule**, not its files. So an effect
that succeeds with uncommitted changes in one loses them, and the run gets a warning that names the
submodule. Tell the agent to commit there, and to push if the commit must outlive the run, because
the submodule's own repository is removed with the checkout. This holds for a call with
`worktree: true` too. All of this needs the repository's `.gitmodules`; another repository that an
effect put into the checkout is not looked into.

Two things stay for the next effect. A submodule inside a submodule keeps its commit when its
repository does not have the one that is recorded for it, as after an effect that moved the outer
one without a fetch; the run then gets a warning. And files in the directory of a submodule that was
never initialized stay, because Git does not list them. No snapshot has those files either, and
nothing warns about them.

Local `StepContext.cwd` is the mapped execution directory; the handle's `path` is the repository
root. Write through managed effects, not body code using `handle.path`: body code reruns and
bypasses serialization.

An agent call's receipt on a handle is cumulative: `files` lists everything that differs from
`handle.base`, whichever effect changed it. To see whether one effect changed anything, compare
`commit` with the previous receipt. The same `commit` means that it changed nothing, and null means
that the tree is back at `handle.base`. Commands and local steps return no receipt. Inside the
handle, `HEAD` is always its latest snapshot, so the [std Git helpers](std.md) list what any single
effect changed:

```ts
const before = await std.exec.head(ctx, 'before', { worktree: tree });
await ctx.exec('install', ['npm', 'install', 'zod'], { worktree: tree });
const installed = await std.exec.head(ctx, 'installed', { worktree: tree });
const files = await std.exec.changedFiles(ctx, 'files', `${before}..${installed}`);
```

A command that only reads leaves the snapshot as it is. One that writes is captured too, so a test
run can add its coverage report to the handle. To integrate without such by-products, merge what was
there before them instead of the handle: an agent's receipt, or a commit recorded with
`std.exec.head` after a command.

```ts
await ctx.exec('test', ['npm', 'test'], { worktree: tree });
const change = {
  base: tree.base,
  commit: installed === tree.base ? null : installed,
  ref: null,
  files: [],
};
const merged = await ctx.merge('integrate', [change]);
```

`worktrees.captureExclude` keeps known by-products out of the snapshots instead.

Handles belong to one run. Forks create new handles; immutable `WorktreeChange` results can be
reused from the source run. Cleaning a fork never removes source-owned caches or pins.

A handle cannot adopt a named branch, or be shared by several runs, and it captures snapshots
instead of keeping an agent's own commits. Keep that lifecycle in versioned local steps on a
persistent checkout. The
[execute-epic-ticket](../packages/execute-epic-ticket.quiet-choir/README.md) and
[merge-down](../packages/merge-down.quiet-choir/README.md) packages do, in their `lib/git.ts`.

## Explicit integration

`ctx.merge(id, changes, options?)` integrates changes or shared handles in input order. Shared
handles are resolved to saved snapshots under their locks before integration starts. Options are:

| Option                 | Behavior                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------- |
| `strategy: 'rebase'`   | Default: apply each snapshot's net change onto the preceding clean result                                  |
| `strategy: 'merge'`    | Preserve source commits as merge parents                                                                   |
| `strategy: 'squash'`   | Publish one final commit parented on the starting commit                                                   |
| `onConflict: 'report'` | Default: record conflicting inputs, skip them, and continue with other inputs                              |
| `onConflict: 'fail'`   | Reject without publishing the integration target                                                           |
| `target: 'ref'`        | Default: publish a run-owned ref; leave the source checkout unchanged                                      |
| `target: { branch }`   | Create/update an unoccupied local branch; refuse a branch checked out anywhere                             |
| `target: 'checkout'`   | Explicitly fast-forward the source checkout; refuse uncommitted changes to tracked files or a moved target |
| `commit: { message }`  | Message of the final commit; intermediate commits keep generated messages                                  |
| `commit.author`        | `'quiet-choir'` (default), `'git-config'` or `{ name, email }` for every created commit                    |
| `onto`                 | Start from this commit; refuse a checkout or branch target that is not at it                               |
| `from`                 | Integrate nothing: fast-forward the target to an earlier `MergeResult`                                     |
| `onError: 'return'`    | Save a merge failure and return it as `Settled`; resume replays it without Git                             |

`onError: 'return'` makes a failed merge a durable branch decision: an `onConflict: 'fail'`
conflict, a dirty checkout target or a target that moved is saved as a settled failure and returned
as `{ ok: false, error }`, and resume replays it without running Git. Cancellation, configuration
failures (including a rehearsal Git refusal) and checkpoint failures still reject, and invalid
options reject before the step is recorded. `'return'` changes the merge's identity; omitting it or
passing `'throw'` does not. The default `onConflict: 'report'` already returns conflicts as data, so
with `'return'` it yields `{ ok: true, value }` holding the same conflicts.

The settled `error` is a `MergeStepError`. Beside `message`, `kind` and `attempts` it says why the
merge was refused, so branch on `error.reason`, never on the message:

| `reason`            | The merge was refused because                                                         |
| ------------------- | ------------------------------------------------------------------------------------- |
| `conflict`          | an input conflicted under `onConflict: 'fail'`                                        |
| `dirty-target`      | the checkout has uncommitted changes to tracked files                                 |
| `target-moved`      | the target does not hold the commit that `onto`, `from` or the prepared merge expects |
| `branch-changed`    | another branch was checked out after the merge was prepared                           |
| `branch-occupied`   | the target branch is checked out in a worktree                                        |
| `invalid-target`    | the target is not a valid branch name, or it is a symbolic ref                        |
| `target-exists`     | the run-owned target ref exists, but the run did not record it                        |
| `no-base`           | `HEAD` has no commit to start from                                                    |
| `input-unavailable` | an input commit, `onto` or `from.commit` is not in the repository                     |
| `publish-refused`   | the target could not be fast-forwarded, as when an untracked file is in the way       |

`conflicts` lists every input that conflicts, in the form of `MergeResult.conflicts`; the message
names only the first. `target` is the refused target: `HEAD` for the checkout, otherwise the full
ref name. For `target-moved`, `expected` and `actual` are commits, and null means that the ref does
not exist. For `branch-changed` they are full branch refs, and null means a detached `HEAD`. A
failure that is not one of these refusals has no `reason`, such as a Git command that could not
start, and neither has one saved by a build without these fields. A dry run settles a refused
preview with the same fields.

The result is `{ base, commit, merged, conflicts: [{ commit, files }] }`. `base` is the commit the
integration started from: the target branch, or `HEAD` for the checkout, a run-owned ref or a branch
that does not exist yet, as it was when the merge was prepared, unless `onto` names another. It is
absent only from a result that a build without the field recorded. `commit` always names the last
clean integrated tree, never a tree containing conflict markers. Conflict path lists can be empty
for structural conflicts. Inspect source snapshots when building a repair prompt, then base the
repair call on `result.commit`. An unchanged source is a no-op. The target's initial commit,
resolved inputs, and computed result are checkpointed so retries do not silently rebase onto a moved
`HEAD`. Publishing a branch compares its old value; a resumed publication recognizes its
already-published result. External repository writers still need coordination.

`commit` gives the integration commits a message and identity, so a published branch can back a pull
request. The message replaces the generated one on the final commit: the squash commit, or the last
clean integrate commit for `rebase` and `merge`. Intermediate commits keep their generated
`quiet-choir integrate` messages. The author applies to every commit the merge creates, as both
author and committer. `'quiet-choir'` is `quiet-choir <quiet-choir@localhost>`. `'git-config'` runs
`git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT` in the repository. quiet-choir strips
every `GIT_*` variable from git's environment, so the identity comes from `user.name` and
`user.email` in git config, never from `GIT_AUTHOR_NAME` in the parent process. If git cannot
produce an identity the step fails; there is no fallback to `quiet-choir`. The identity is resolved
once, when the merge is prepared, and recorded with the target and commit date, so a retry or resume
reproduces the same commit ID even after git config changes. An empty message, or a name or email
with a newline, NUL or angle bracket, is rejected before anything is prepared. When nothing merges
(unchanged inputs, or every input conflicted) no commit is created and `commit` has no effect.
Supplying `commit` changes the step identity; merges without it keep theirs. Snapshot commits of
isolated attempts always keep the fixed `quiet-choir` identity.

Git's [merge-tree protocol](https://git-scm.com/docs/git-merge-tree/2.38.0) computes integration
without an index or worktree. Explicit checkout publication uses a fast-forward-only merge with
[ignored-file overwrite disabled](https://git-scm.com/docs/git-merge/2.38.0#Documentation/git-merge.txt---no-overwrite-ignore).

### Publish to the checkout

`target: 'checkout'` refuses a checkout with uncommitted changes to tracked files, staged or not,
and names the first ten. Untracked files do not count, because the fast-forward leaves them alone.
So a draft that you never committed, or a new file that the run wrote with `ctx.writeFile`, does not
stop the publication. A tracked file that the run changed with `ctx.writeFile` does.

If the merge adds a file where the checkout has an untracked or ignored one, Git refuses the
fast-forward. That file stays as it is, and the reason is `publish-refused`. If the merge threw,
move the file away and resume: the recorded integration is published without computing it again.
With `onError: 'return'` the refusal is saved and a resume replays it, so move the file away and
merge again under a new step ID, or fork the run and invalidate the step.

The merge runs after the agent calls. Check the checkout before the first one, so that nothing is
paid for in vain:

```ts
await std.exec.assertClean(ctx, 'clean', { allowUntracked: true });
```

It fails while tracked files have uncommitted changes, also in a dry run, and a resume checks again.

### Publish exactly what was verified

Without `onto` or `from`, every merge starts from what its target holds when the merge is prepared.
So when someone commits between a verified integration and its publication, often during an approval
wait, the publication lands a tree that no check ran on. Integrate onto a run-owned ref, verify it,
and publish that result with `from`:

```ts
const integrated = await ctx.merge('integrate', [edit.worktree]);
await ctx.exec('test', ['npm', 'test'], { worktree: { base: { commit: integrated.commit } } });
const published = await ctx.merge('publish', [], {
  from: integrated,
  target: 'checkout',
  onError: 'return',
});
if (!published.ok && published.error.reason === 'target-moved')
  ctx.log(`The checkout moved to ${String(published.error.actual)}; integrate again.`);
```

`from` fast-forwards the target to `integrated.commit` itself, so an approval that names that commit
names what lands. The target must still be at `integrated.base`, or already at `integrated.commit`;
a missing branch is created. It takes no changes, `strategy`, `onConflict`, `commit` or `onto`: set
them on the integration. `onto: integrated.base` with the same changes and options gives the same
tree instead, but new commits, because their dates and generated messages differ; use it to verify
and publish with different commit messages, or to integrate on a ref from a commit that `HEAD` has
left. Both refuse a moved target with the reason `target-moved`, also on a resume after another
refusal, and both enter the step identity. A merge without them keeps its identity. A result
recorded without `base` cannot be published this way: the options are rejected before the step is
recorded. The `merge` of a `std.patterns.isolatedEdits` result has no `base` either: pin
`merge.onto` in its options, and pass that commit as `base` in `from`.

### Open a PR from an isolated change

Integrate into a branch with `commit`, then push `result.commit` in one `ctx.exec`:

```ts
const tree = await ctx.worktree('ticket');
await ctx.roster.Editor.text('fix', { prompt: 'Fix #42.', worktree: tree });
const result = await ctx.merge('integrate', [tree], {
  strategy: 'squash',
  target: { branch: 'ticket-42' },
  commit: { message: 'Fix #42', author: 'git-config' },
});
if (result.merged.length)
  await ctx.exec('push', [
    'git',
    'push',
    'origin',
    `${result.commit}:refs/heads/ticket-42`,
    '--force-with-lease=refs/heads/ticket-42:',
  ]);
```

The published branch is exactly the recorded `result.commit`, so nothing rewrites it after the
merge. `--force-with-lease=refs/heads/<branch>:<expected>` refuses to move a remote branch that does
not hold `<expected>`; leave `<expected>` empty when the remote branch must not exist yet, and pass
the commit you last pushed when updating it. Like every `ctx.exec`, the push is at least once: it
can run again if the run stops after the push but before its checkpoint. Pushing the same commit
again with the empty lease, after it succeeded, exits 0 and prints `Everything up-to-date` (checked
against a local bare repository). Open the PR itself (for example `gh pr create`) with another
ordinary `ctx.exec`; quiet-choir has no PR helper.

## Prepare new checkouts

A new checkout has tracked files only: no `.env`, no `node_modules`, and empty submodules. Three
things can prepare it, in this order, before the agent or command starts:

1. **Ignored files** are copied from the repository's main worktree, if the repository has a
   `.worktreeinclude`.
2. **The hook `worktree.created`** runs one command, such as `npm ci`.
3. **`worktrees.setup`**, a callback in code, runs before every effect; see
   [cache policy](#cache-policy-and-cleanup).

```sh
quiet-choir workflow execute --hook 'worktree.created=npm ci' ticket.workflow.ts
```

This applies to every checkout that the runtime makes: for an agent call, a command or a local step
with `worktree`, and for a `ctx.worktree` handle. It does not apply to a checkout that a workflow
makes with its own Git commands, as the merge-down and execute-epic-ticket packages do.

Files and hook run once in each checkout. A per-call checkout is new for every attempt, unless a
session [goes on in it](#when-a-session-goes-on-in-its-checkout). A handle's checkout is prepared
once and then shared by its effects, also after a resume, unless it was removed or was never
prepared. By default it is removed when the run ends or waits, so the next effect prepares it again,
with the files as they are then. In a checkout that is already prepared, a changed hook does not
run, and a hook that is new on a resume does.

If the copying or the hook does not finish in a handle's checkout, the next effect or the resume
makes the checkout again from the handle's latest snapshot. So a corrected `.env` arrives there, and
the hook never finds half of its own work. The same happens when `worktrees.setup` fails after them
in a new checkout. What earlier effects left there that Git ignores is lost, as after a removal.

### Ignored files

`.worktreeinclude` lists files with `.gitignore` patterns. Only files that match and that Git
ignores are copied. Claude Code, Codex, Conductor and other tools read the same file.

```gitignore
.env
config/*.local
```

`worktrees.files` says what happens, and `--worktree-files` replaces it for a run:

| Value              | Effect                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------- |
| `'auto'` (default) | Copy with [waft](https://github.com/plx/waft) if there is a `.worktreeinclude`, otherwise do nothing |
| `'off'`            | Copy nothing. The default with a fixture harness                                                     |
| a command          | Run this command in every new checkout instead of waft                                               |

- **The source is the main worktree**, the checkout that `git clone` made. waft accepts no other
  one. A run that you start in a linked worktree gets the main worktree's `.env`, not its own.
- quiet-choir runs `waft copy --quiet --isolated --source <main worktree> --dest <new checkout>`,
  for at most 5 minutes. `--isolated` leaves out your own waft settings. A `.waft.toml` in the
  repository counts, also without a `.worktreeinclude`.
- waft reads every worktree of the repository, and fails while Git adds or removes one. So
  quiet-choir does neither during a copy, and a slow copy holds up the other checkouts. A command of
  your own runs at any time.
- **If waft is missing**, the run stops before the agent starts and before a checkout is made.
  Install waft, or pass `--worktree-files off` or another command, and resume.
- In a bare repository with linked worktrees, or if only the checkout where you started has a
  `.worktreeinclude`, nothing is copied and the run warns once.
- **waft does not copy a symbolic link and does not say so.** If `.env` is a link, the checkout has
  none. `waft info .env` shows the reason. Copy it with a command instead.
- Do not list `node_modules`. waft leaves out the links in `node_modules/.bin`, and copying takes
  longer than `npm ci`. Install dependencies in the hook.

A command on the command line is a shell command. In code it can also be an argument list:

```sh
--worktree-files 'wt step copy-ignored --require-include'
--worktree-files 'cp "$QUIET_CHOIR_SOURCE_CHECKOUT/.env" .'
```

**Agents can read the copies.** Their contents can reach the model provider, the transcript and
saved command output. The CLI prints the names at the first copy of a run, and `workflow inspect`
shows them for each checkout. A program that calls `runWorkflow` gets no message. It finds the names
in the run record, in `copied` of each entry of `worktrees.caches`. The run saves names only, never
contents. A copy lives as long as its checkout. So list development credentials with a short life,
and pass `--worktree-files off` when the agents read text from strangers and can use the network. A
copied `AGENTS.override.md` or `.agents/skills` changes what a Codex call loads as instructions,
also in restricted mode.

### The hook `worktree.created`

`--hook 'worktree.created=COMMAND'` runs a shell command (`cmd.exe` on Windows) at the root of the
new checkout. In code:

```ts
export default defineWorkflow({
  // ...
  worktrees: { files: 'off' },
  hooks: { 'worktree.created': 'npm ci' },
});
```

The value is a shell command, `{ command, timeoutMs? }` with an argument list or `{ shell }`, or
`null` for no command. A general package does not know how your repository installs its
dependencies, so it should not set one. To give every run in your repository the same command,
commit it in [`quiet-choir.json`](configuration.md). A person then approves it once per clone.

- **What it does outside the checkout must be safe to repeat**, such as starting a container. If it
  does not finish, it runs again, in a new checkout.
- **It may add only files that Git ignores or does not track.** If it changes tracked files, as
  `npm install` can change the lockfile, the runtime restores them and warns. It also goes back to
  the starting commit if the hook checked out a branch, which stays where it is, and puts back a
  submodule that the hook moved to another commit, and tracked files inside a submodule. If it
  cannot restore something, the step does not start. `git submodule update --init` is fine. To patch
  a submodule for every step, use `worktrees.setup`.
- **If it fails** (an exit code other than 0, a signal or the time limit), the step does not start
  and the run fails with a configuration error that has the exit code and the end of the output.
  `retry` and `onError: 'return'` do not apply. Agents that already run finish and are saved. Fix
  the cause and resume. For an unreliable registry, write `npm ci || npm ci`.
- **The time limit** is 20 minutes, or `timeoutMs` in code. It is separate from the agent's.
- **Every checkout pays for it**, also that of a reviewer that only reads. Twenty parallel calls run
  twenty installs at once, and only the map's `concurrency` limits them. To skip readers, write
  `[ "$QUIET_CHOIR_WORKTREE_ACCESS" = read ] || npm ci`.
- The CLI prints a line when the hook starts and when it ends. Its output is not saved.

The command gets no input. Its environment is yours, without the variables that describe a
surrounding agent session and without `GIT_*`, plus:

| Variable                                     | Value                                                      |
| -------------------------------------------- | ---------------------------------------------------------- |
| `QUIET_CHOIR_HOOK`                           | `worktree.created`                                         |
| `QUIET_CHOIR_WORKTREE`                       | the new checkout                                           |
| `QUIET_CHOIR_WORKTREE_BASE`                  | the commit it was made from                                |
| `QUIET_CHOIR_WORKTREE_ACCESS`                | `read` for a call with `access: 'read'`, otherwise `write` |
| `QUIET_CHOIR_SOURCE_CHECKOUT`                | the checkout in which the run was started                  |
| `QUIET_CHOIR_MAIN_WORKTREE`                  | the main worktree; not set in a bare repository            |
| `QUIET_CHOIR_RUN_ID`, `_STEP_ID`, `_ATTEMPT` | as every command gets them                                 |

A command that copies files gets the same variables, except `QUIET_CHOIR_HOOK`.

**The hook runs with your rights, outside any agent sandbox, and the files in the checkout can
decide what it does.** `npm ci` runs the install scripts of the commit in the checkout. That commit
can come from a stranger's pull request. It can also come from an agent: a sandboxed agent can add
an install script to `package.json`, and a later step that starts from its snapshot then runs that
script without the sandbox. The same is true of `worktrees.setup`. What helps:

- `npm ci --ignore-scripts` stops install scripts. It is not a wall, because npm can run a program
  that the checkout's `.npmrc` names.
- Install only for commits of the main branch:
  `if git merge-base --is-ancestor HEAD origin/main; then npm ci; fi`.
- For a real limit, run quiet-choir in a container or as another user.

### Which value counts

A flag replaces `RunOptions`, `RunOptions` replaces the root workflow's own value, and that replaces
the value in the repository's [`quiet-choir.json`](configuration.md), for each setting on its own.
"Nothing" is a value too: `null` in code, `--hook worktree.created=` on the command line, and `off`
for the files. A child workflow's settings are ignored.

With a fixture harness (`--harness fixture:FILE`, with or without named ones), only `RunOptions` and
the flags count, and files are off by default. So a test needs no waft and pays for no install, and
the CLI prints a line for each setting of the workflow that it left out. `worktrees.setup` still
runs.

`--worktree-files` and `--hook` are saved with the run, as their text, so keep secrets out of them.
A resume, `answer --resume` and `workflow tick` use them again, and printed resume commands repeat
them. `tick` runs the hook unattended. Neither setting is part of a step's identity or of the
workflow fingerprint, so a changed one never repeats a finished step.

`workflow inspect` shows each value with its source:

```
Worktree files: off (workflow file)
Hook worktree.created: pnpm install (--hook; replaces npm ci from /home/me/app/quiet-choir.json)
```

A dry run copies nothing and runs no hook. It says what the real run would do, and fails if waft is
missing and needed.

## Cache policy and cleanup

The policy fields are `root`, `keep`, `files`, `setup` and `captureExclude`. Declare them on the
root workflow definition, so `workflow execute` uses them too.
[Prepare new checkouts](#prepare-new-checkouts) describes `files`:

```ts
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { defineWorkflow, z } from 'quiet-choir';

export default defineWorkflow({
  name: 'ticket',
  version: '1',
  input: z.object({}),
  output: z.array(z.string()),
  worktrees: {
    captureExclude: ['**/*.log', 'tmp/**'],
    // This module sits at the repository root; link its dependencies into each checkout.
    setup: async ({ path }) => {
      await symlink(join(import.meta.dirname, 'node_modules'), join(path, 'node_modules'));
    },
  },
  async run(ctx) {
    const edit = await ctx.codex.text('edit', {
      prompt: 'Fix the failing test.',
      worktree: true,
    });
    return edit.worktree.files.map((file) => file.path);
  },
});
```

`RunOptions.worktrees` takes the same fields. Each field it sets replaces the definition's field of
the same name; the others keep the definition's values. Only the root definition passed to
`runWorkflow` (or the CLI) is read: a child workflow's `worktrees` field is ignored. The definition
field is validated when the workflow loads (`workflow validate` reports a bad `keep`, an empty
`root`, `files` that is no command, a non-function `setup` or a non-string pattern). None of these
fields enters step identity or the workflow fingerprint, so changing them never needs
`--accept-code-change` beyond the usual source drift check.

From the CLI, `--worktree-keep all|failed|none` and `--worktree-root DIR` on `workflow execute`,
`workflow start` and `workflow resume` replace the definition's `keep` and `root`. A relative root
resolves against the invocation's directory. Like `--wait-mode`, both are recorded in the run's
launch policy and inherited, field by field, by a later `workflow resume`, `execute --resume`,
`answer --resume` or `workflow tick` that does not repeat them; emitted resume commands include
them. So are `--worktree-files`, `--hook` and `--skip-config`. Tick has no worktree flags of its
own. `setup` and `captureExclude` have no flags: declare them in code.

The default root is project-specific XDG state outside the checkout; an explicit root must also be
outside it. The canonical root is pinned on first use, so a different root on a later execution does
not relocate an existing run's caches and handles: the run keeps its root and records a worktree
warning naming both paths. Each run has a unique namespace, including runs with the same ID in
different state containers.

`keep` decides when a checkout is removed:

| Checkout                   | `'failed'` (default)     | `'none'`                                             | `'all'` |
| -------------------------- | ------------------------ | ---------------------------------------------------- | ------- |
| Completed per-call attempt | once its result is saved | once its result is saved                             | kept    |
| Failed per-call attempt    | when the run completes   | once its failure is saved and no retry goes on in it | kept    |
| `ctx.worktree` handle      | when the execution ends  | when the execution ends                              | kept    |

An execution ends when the run completes, fails or suspends. So a fan-out of isolated calls holds
only the checkouts that are in use, but every handle holds its checkout, with whatever was installed
in it, until the execution ends. A handle has no earlier release: give an effect that shares no
files with another one a fresh checkout instead. By default, a handle whose last effect failed keeps
its checkout until the run completes. Pins remain in all three cases. The effect returns once the
removal, which takes the repository's administration lock, is done; its agent slot is free before
that. A removal that fails is a warning, is tried again when the execution ends, and never repeats
validated agent work. If `git worktree remove` takes longer than 10 seconds, or an earlier one was
stopped halfway, quiet-choir deletes the rest of the directory itself and Git drops only that
registration. It does the same with a checkout whose `git worktree add` was killed. A checkout that
you locked with `git worktree lock` stays, with a warning. Under `'none'`, a failed attempt loses
its checkout before any retry delay, unless the retry can go on with its session there. An attempt
whose `worktrees.setup` fails keeps it until the execution ends. A resume finds no checkout under
`'none'`, so its agent calls with a `worktree` start new sessions.

`setup(context)` runs code after creation/reset, for per-call attempts and for shared handles (at
`ctx.worktree` and before each effect on the handle). An install belongs in the
[hook](#the-hook-worktreecreated), which runs once per checkout. Its context includes `path`, mapped
`cwd`, pinned `base`, run/step IDs, attempt, and cancellation signal. Honor cancellation and keep
provisioning repeatable. It is a live callback, not a durable step; do not nest context operations.
Meaningful dependency changes still require explicit workflow version/dependency discipline. It
never runs under `--dry-run`. Unlike the hook's, a failure of `setup` is an ordinary failure of the
attempt, which `retry` repeats and `onError: 'return'` settles.

`workflow inspect RUN` includes base, commit, changed files, and current directory state. A command
or a local step in a fresh checkout has no commit or changed files there, whatever it wrote.
`workflow clean RUN` acquires the usual writer/orphan guards and removes owned leftover caches
without loading workflow source. `--refs` additionally deletes recorded pins only if their values
still match. It does not delete user branches or run Git garbage collection. Removing pins can make
future recovery or integration impossible after Git collects otherwise unreachable objects.
`workflow rm RUN` removes the whole run and reuses this cleanup first; it deletes pins only with
`--refs` and otherwise reports them as `keptRefs`; so does `workflow prune`, which removes each run
through rm. If Git cannot remove a cache while the repository exists, rm stops before deleting the
run: caches Git already removed stay removed and are recorded in the ledger, no ref is deleted, and
the record stays for a `workflow clean` retry. When the repository is gone, rm deletes the run's
caches inside `<root>/<runId>-<namespace>/` directly, and then the empty namespace directory. It
deletes only a real directory named by a SHA-256 digest that matches its ledger key, so a corrupt
record cannot point it elsewhere; otherwise it refuses and deletes nothing. See
[removing runs](storage.md#removing-runs).

### What capture leaves out

A snapshot never contains what prepared the checkout: copied files, and what the hook or setup made.
When setup returns, before any agent or command starts, the runtime lists everything there that Git
ignores or does not track, with
`git status --porcelain --untracked-files=normal --ignored=matching`. A new or ignored directory is
one name, so a `node_modules` tree is one entry, not thousands. The trade-off is that a file an
agent creates inside a directory that a preparation created is not captured either. Tracked files
that setup modifies are captured like agent edits; setup should only add untracked or ignored
artifacts.

This also holds when the agent commits everything, runs `git add --force .env`, or removes the rule
that ignores `.env`. The snapshot then has the starting commit's state for these names, usually no
file, and the run warns with the names. An `access: 'read'` call does not fail over them. An agent
may also add a prepared name such as `node_modules` to `.gitignore`, and that edit is captured like
any other. The limits are:

- **Only the snapshot is protected.** The agent can read the file. An agent that pushes a commit
  itself, or makes a branch, can still publish it.
- Names count, not contents. A copy under another name is captured.
- A step cannot start to track a file that a preparation makes, such as a generated `dist/`. Create
  it in a step instead.
- If a prepared file whose name is not valid UTF-8 is staged, the step fails, because the runtime
  cannot name it to Git. The runtime itself stages what Git does not ignore, so every isolated step
  fails if a preparation creates such a file without an ignore rule.
- The step also fails if the names take more than 16 MiB. An ignored directory is one name, so
  ignore the directory instead of a very large number of files in it, such as `*.o`.

On a handle, ignored files stay between steps. The names of the prepared ones are saved with the
run, so they are still left out after a resume, even when the resumed run prepares nothing. An
ignored file that an earlier step made is not prepared, and a later step can add it to Git. But if a
preparation changes that file, or anything in an ignored directory that a step made, the file or the
whole directory counts as prepared from then on. If `worktrees.setup` fails or is interrupted on a
handle, the runtime cannot tell the two apart, and every ignored file in the checkout then counts as
prepared. Later effects on a handle see what earlier ones left: if an agent edits the copied `.env`,
the next one gets the edited file.

`captureExclude` lists Git glob pathspecs, relative to the repository root, for files that stay out
of the snapshot. `*` stays within one directory and `**` spans directories: `tmp/**` is everything
under `tmp`, `*.log` is top-level logs, and `**/*.log` is logs at any depth. This also holds for a
file that the agent stages or commits itself. A matching tracked file keeps its previous content in
the snapshot, unless the agent put a file or a link in the place of its directory: the snapshot
cannot hold both, and it takes the new one. The patterns are your own choice, so the run does not
warn about what they leave out. If the first segment of a pattern has no ASCII letter, digit, `_` or
`-`, as in `é/**`, and Git ignores what it names, the step fails: leave the pattern out, or write
`**/é/**`. Files that match neither list are still captured.

A captured symlink whose target is absolute, or climbs out of the repository from the link's
directory (judged lexically, without following other links), adds a worktree warning naming the
step, the link and its target. Run results and `workflow inspect` show it. The link is still
captured; create it from `setup` or list it in `captureExclude` to keep it out.

A file that only Git would change is left out too. Git stores a file in another form when it is
staged again if it was committed with CRLF before `.gitattributes` declared it as `text`, or raw
before a clean filter such as LFS applied to it. While such a file has the bytes that the starting
commit stores, the snapshot keeps that version, even if the agent ran `git add`. An edit of the file
is captured in Git's form, which can change every line. To convert all such files, run
`git add --renormalize .` in the repository itself and commit; an isolated call leaves that out.

### Node dependencies

Install them once per checkout with the [hook](#the-hook-worktreecreated):
`--hook 'worktree.created=npm ci --prefer-offline'`. The installed `node_modules/` directory is
ignored and never captured, and `--prefer-offline` installs from npm's local cache when it can.

Or link the source checkout's dependencies from setup, as in the example above. That is faster, but
a tool that writes through the link changes your own checkout. Git's `node_modules/` ignore rule
matches directories only, so the link is untracked and not ignored. It is left out of the snapshot
because setup created it; an agent that creates the same link gets it captured, with the symlink
warning. Do not combine the two: with both, setup fails with a "file exists" error. In the other
order, npm would delete the packages in your own checkout through the link.

### Interrupted worktree registration

Git registration commands (`worktree add`, `list` and `remove`, and the repair below) are serialized
per repository (common Git directory), while isolated agent work remains concurrent. This keeps
sibling creation from observing partially written Git metadata. Calls in one process first queue in
memory; then each takes the repository lock `<common Git dir>/quiet-choir/worktree-admin.lock`,
which excludes every other quiet-choir process using that repository, whatever its state directory
or linked checkout. So `workflow clean` and live runs serialize against each other. The lock reuses
the run lock's crash-atomic design: a dead or crashed owner's lock is recovered automatically, as is
one whose release failed in a still-running process (the failed release marks it released), and a
live owner is waited on (the wait ends only with cancellation, except that cleanup's wait is bounded
at 30 s and then reports a warning). An owner on another host, or one whose liveness or metadata
cannot be verified, fails the attempt after about 30 s with the command that clears it once no
quiet-choir process on any machine sharing the repository is administering it:
`workflow unlock --worktree-admin <common Git dir>`, with `--force-remote` for another host. Plain
`workflow inspect RUN` shows a held lock for a run with a worktree ledger, with its holder's PID,
host, token, liveness and age. Unlock refuses a holder that is alive or unverifiable on this
machine, and removes a lock only while holding its recovery claim, so automatic recovery in another
process cannot retire and replace the lock underneath it; never delete the lock directory by hand.
Git commands run outside quiet-choir, such as a manual `git worktree add`, are not serialized. See
[ADR 0032](decisions/0032-interprocess-worktree-administration-lock.md).

A hard kill can still interrupt Git while it writes a new worktree's `commondir` file. An empty file
prevents later Git worktree commands, including Git's own repair command. On the next live use after
ownership/orphan recovery, and before a cleanup or `workflow clean` removes a checkout, quiet-choir
repairs this specific empty-file state only for a saved `planned` cache. It requires both the
checkout's `.git` pointer and the registration's `gitdir` backlink to match the run-owned path and
recorded repository, then conditionally replaces the empty file and records an inspection warning.
No session worked in that checkout, so the next attempt gets a new one.

A kill also leaves a lock. Git locks a new registration with the reason `initializing` until the
checkout is complete, and then refuses to remove it or to create it again. If the saved cache is
still `planned` and the reason is exactly `initializing`, the next cleanup or `workflow clean`
deletes the directory and drops the registration, and the next use of a handle creates its checkout
again. A checkout locked for any other reason is left alone. So is the live `git worktree add` of
another run: a cleanup touches only the caches of its own run, and it starts only when no recorded
process of that run is alive.

Git can also be killed before it has registered the checkout, or while it deletes an unfinished one
because the run was cancelled or the command reached its time limit. The directory is then there,
but `git worktree list` does not name it. A cleanup or `workflow clean` deletes it if the saved
cache is `planned` and the directory has no `.git` file, or one that names a registration of the
recorded repository that is gone. In the same case, the next use of a handle deletes the directory
and creates its checkout again, so the run can be resumed at once. In a cleanup, any other directory
that Git does not list stays, with a warning. A resume stops with
`Interrupted worktree metadata is missing.` if the `.git` file of a `planned` cache names a missing
registration anywhere else. A kill before Git has registered the checkout can also leave a small
directory in `<common Git dir>/worktrees` that Git ignores. quiet-choir does not delete it.

This is not arbitrary repository repair: changed owners, redirected metadata, nonempty corruption
and unrelated worktrees are not rewritten. Other interrupted Git states may still require manual
repair. A cleanup only warns. On a live use, every such refusal throws `ConfigurationError`, since
it is validation that fails before the harness launches: it is never retried or settled, and the
step stays resumable once an operator corrects the underlying registration. The Workflow Lab SIGKILL
matrix exercises the writer boundary; deterministic runtime tests cover this registration window and
a mismatched-owner refusal.
