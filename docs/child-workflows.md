# Child workflows and discovery

`ctx.workflow(id, definition, input, options?)` runs a typed child inside the current run. The child
validates input before effects and output before returning. Its effects share the root's agent
concurrency, cost/attempt budgets, cancellation, storage and working directory. It creates no extra
agent session merely by entering a frame. See the runnable
[reusable review recipe](../examples/patterns/reusable-helper.workflow.ts).

Declare `children: [reviewWorkflow]` on the parent to enable
`ctx.workflow('review', 'review-workflow-name', input)`. Name dispatch checks only that parent's
declarations. `defineWorkflow` keeps `children` as a tuple, so an undeclared name or a wrong input
fails typecheck, and the result has the child's output type; a workflow without children rejects
name dispatch at type level. A helper typed with a bare `WorkflowContext`, or a child typed as an
erased `WorkflowDeclaration`, falls back to any name with JSON input and output, still validated at
runtime. Explicit `defineWorkflow` type arguments are all-or-nothing: with a shorter prefix such as
`defineWorkflow<Input, Output>`, the rest take the permissive, childless defaults, so
`strictProfiles: true` or a nonempty `children` list fails typecheck; drop the type arguments
(preferred) or spell all six. Direct definition calls preserve inferred output types. Name dispatch
does not search the filesystem registry. Plain function helpers remain useful with `ctx.scope` or
`ctx.within`; a typed workflow adds validated I/O, a recorded version, requireGrants delegation and
a visible frame. Do not wrap a child or a multi-effect helper in `ctx.step`.

## Identity and replay

Each frame in `run.children` records its local label, child name/version, parent, depth,
input/schema digests, timestamps and status. Every context operation runs under the child's
namespace, including questions, waits, files, commands and worktrees. Long child paths compact
deterministically to a SHA-256 namespace; recorded parent links preserve the readable tree. Ordinary
scopes and historical effect IDs retain their existing spellings.

Resume reruns child bodies, reusing their named effects. A child is not a separately cached output
or a JavaScript continuation. Its name, version, validated input and I/O schemas must still match
unless the frame is unfinished and owns no terminal work (see below); source acceptance does not
waive these checks. Completed runs with frames also revisit the body so embedded callers cannot
silently change a direct child's version. Removing a completed empty frame is detected even if it
contained no effects.

Inside a settled map or a settled child frame, every invoked child must appear in its immediate
parent's `children` declaration. A committed mapper or settled frame is not invoked again: its saved
child ownership is reclaimed, and the declared tree permits version/schema checks before replay
skips it. Elsewhere an undeclared child may run, and its own declaration tree is validated, like the
root's, before its frame starts. The exception is a child that has
[prompt templates](prompts.md#templates-as-execution-dependencies), or declares a child that has
them: the run's source fingerprint covers only the templates of declared workflows, so
`ctx.workflow` refuses the call until the parent has `children: [child]`. As with the root, library
callers must supply an appropriate code fingerprint or bump versions for semantic body/dependency
changes; the CLI hashes local source.

A child failure is catchable, and its frame remains failed even if the parent completes. When a
resumed body no longer invokes a frame that is still running, parked, failed or cancelled, a
successful completion marks it `superseded` (terminal; `finishedAt` is the supersession time and the
earlier `error` is kept). A skipped frame that holds a completed or settled-failed step, or a
completed or settled frame, still fails the run as a control-flow change. A frame that the
completing body invoked but never awaited is `cancelled` instead. If a fixed child's frame failed,
either keep its name, version, input and schemas and resume with `--accept-code-change`, or change
them: a `failed`, `cancelled` or `superseded` frame may adopt a new name, version, input or schemas
when it is not settled, no completed settled-map item or settled frame owns it or an ancestor, and
nothing beneath it (its own steps, the settled maps it ran, even through a bound `within` view, and
descendant frames) is completed or settled. The frame then records the replaced identity in
`redefinitions: [{ workflow, schemaDigest, inputDigest, redefinedAt }]`, oldest first, kept across
later resumes. Running, suspended, completed and settled frames, frames holding terminal work and
owned frames still refuse the change (`run.incompatible` when declared), and the refusal names the
work or owner that blocks it; a parent change at the same frame ID is always refused. The CLI source
gate still needs `--accept-code-change` for the edited source. Completed leaf effects survive.
Infrastructure and unobserved operation failures retain the runtime's existing fatal rules. A child
question can suspend the whole run at quiescence, then resume under the same frame after an answer
arrives.

A `try/catch` around `ctx.workflow` is not a durable decision: the frame stays `failed`, its body
runs again on resume, and a healed failure takes the other branch. When the fallback itself must be
durable, pass `onError: 'return'`:

```ts
const review = await ctx.workflow(
  'review',
  reviewer,
  { diff },
  { onError: 'return', throwOn: ['rate-limit', 'overloaded'] },
);
if (!review.ok) return { status: 'unreviewed', reason: review.error.message };
```

The call returns `Settled<O, MapStepError>` (by-name dispatch returns the declared child's output
type, or JSON for a bare `WorkflowContext`). The frame records `onError: 'return'` and, when the
body ends, a terminal `settled` outcome with the effect, settled-map and child-frame IDs it owned. A
settled success keeps status `completed`; a settled failure keeps `failed`, and `error.stepId` names
the effect that failed (null for a body error). `error.kind` is the kind that effect's attempt
recorded, also when a mapper inside the child wrapped its error. Resume returns the saved outcome
without running the body, its effects or `child.started`, even if the failure would now succeed. An
accepted edit to a prompt template therefore does not reach it, and the resume
[warns](prompts.md#templates-as-execution-dependencies). Cancellation, latched run-budget stops,
configuration and checkpoint failures, and authoring guards still reject, as do input validation,
the depth guard and identity refusals, which happen before the frame starts. A failure whose `kind`
is in `throwOn` rejects too: the frame stays `failed` without a saved outcome, and a resume runs its
body again. `throwOn` is policy and may change on resume. A settled frame's descendants must be
declared, as in a settled map. Its name, version, input, schemas and `onError` cannot change on
resume, and the refusal does not suggest `--accept-code-change`; an unsettled frame may switch
modes, so a child that failed can be resumed with `onError: 'return'` added. Supersession skips
settled frames. A fork does not copy frames: it runs a settled frame's body again, reusing its
completed and settled-failed steps, so an `--invalidate` glob matching an owned step recomputes the
outcome and a plain failed step inside it runs again. A fixtures export replays a settled frame's
failed steps the same way; see [rehearsal](rehearsal.md#fixtures). See
[ADR 0007](decisions/0007-durable-failure-outcomes.md).

`RunOptions.maxChildDepth` defaults to 8, with root depth zero. `--max-child-depth N` on execute or
resume sets the sticky guard; zero prohibits child entry. Recursion is allowed and counts toward the
guard. The refusal shows the workflow chain, and a raised cap resumes existing effects. It is
policy, outside identity; `execute --policy-reset` restores the default before explicit overrides.

## Rosters and observation

By default a child's roster is its own: its entries are resolved from the child's declaration, no
role is compared to the parent's, and the parent's `--profile` limit rules still apply by name. The
child's own `strictProfiles` governs its call sites, and a child definition's `requireGrants` is
ignored: only the root's setting, or the run's `--require-grants`, counts
([ADR 0063](decisions/0063-bound-agents-and-typed-rosters.md) §5).

### Role names in options.profiles

`options.profiles` maps a child's role to a differently named role of this workflow:
`ctx.workflow('judge', kid, input, { profiles: { Judge: 'Reader' } })`. A role is a roster entry
name or the built-in `text`; a decider entry is not one. The mapping matters only under
`requireGrants`, where it is a [ceiling](#requiregrants-delegation-ceilings), but both names are
checked in every run, so a renamed entry shows up at once:

- **At typecheck**, when the child is passed as a definition or named from literal `children`. A
  bare `WorkflowContext` and an erased definition accept any name. For a child passed as a
  definition, TypeScript reports `No overload matches this call` on the child argument and does not
  name the map, so check the map as well as the input. For a child picked at run time, such as
  `input.fix ? fix : report`, the map may name a role of either; the next check decides.
- **When the call is made**, before the child starts. A wrong name is a `ConfigurationError`:
  `Unknown child role mapping: Judges. …` or
  `Child kid maps role Judge to Reeder, which is not a parent roster entry. …`. It rejects even
  under `onError: 'return'`.

### requireGrants: delegation ceilings

Under `requireGrants`, a run-wide grant (`--grant write`, `--grant network`, `--grant exec` or
`--grant all`) holds in every child, at any depth. A child role or raw call that it covers needs no
parent role and may ask for more than a parent role of the same name has, exactly as the same call
may in the root. So a child package runs under `--require-grants --grant exec` without a matching
entry in its parent. Every other child role needs a parent role, and a grant of one entry
(`--grant Fixer`) stays with that entry: it covers a child's role only through the ceiling below.

A role that `options.profiles` maps is always held to the parent role it names, whatever the run
grants. Use a map when a child must stay within a limit that you set. The map binds the child it is
passed to, not that child's own children.

Without a covering run-wide grant, child roles map to parent roles of the same name by default, and
`options.profiles` maps a child's role to a differently named parent role. Every entry the child
lists is checked before child effects, even one this input never reaches. Tools, permissions,
sandbox and native escape controls cannot exceed the delegated role; opaque controls require
matching configuration. A child call's directories must be listed by the parent role
(`claude.addDirs`, `codex.addDirs`): directory membership is literal. A child role without a parent
role fails with `Child … role … has no parent roster entry …`, and one that asks for more fails with
`Child role … exceeds parent role …`. For an elevated role that no map names, the message also names
the run-wide grant that would admit it, and the run can resume with it. Raw call-site capabilities
are checked too, even with `strictProfiles: false`. A parent role that is elevated still needs the
run's grant before the child uses it. A parent [roster entry](roster.md) delegates on its pinned
harness only: the child role must be an entry pinned to the same harness at no higher access, or
delegation fails with `Child role … exceeds parent role …: harness (…)` (or `: access`).
Restrictions on a harness a child entry cannot run on, such as a parent's Claude `disallowedTools`
for a Codex entry, do not bind it.

To compose work without a ceiling for an entry you do not need, compose a narrower child: a workflow
whose roster lists only the entries it calls ([launch grants](roster.md#launch-grants-and-pins)
shows the split). A read-only Codex entry can instead map to the built-in `text` role, whose Codex
sandbox is also read-only: `profiles: { CodexJudge: 'text' }`. The mapping delegates the entry,
within the text baseline's limits; it does not withhold it, and a call through it runs. No mapping
withholds an entry.

Under `requireGrants`, child models/effort inherit the mapped parent's values when omitted. Parent
`--profile` limit overrides pass through role mappings. A `*` rule reaches every role at any depth,
and a rule for a role that a child does not have goes on to that child's own children. Child call
limits are bounded by the delegated parent limits. This holds under a run-wide grant too, so adding
a grant on a resume does not change what a completed step was sent. A covered role without a parent
role, or whose namesake is pinned to another harness, keeps its own values. The child's entries
remain the source of its requested tools; mapping never promotes it to additional parent tools. A
delegated role that fails on permission denials stays failing: a child role that omits
`onPermissionDenied` inherits `fail`, and an explicit child entry or Claude call `warn` is refused.
Codex [`webSearch`](harness-controls.md#typed-controls) works alike: a child role that sets none
takes a narrower mode from its parent role, and a wider one is refused. Workflow JavaScript remains
trusted operator code, not a security sandbox.

### Observation

Events carry `frame`; `child.started`, `child.completed`, `child.failed` and `child.settled` (a
settled failure of an `onError: 'return'` frame) follow frame saves, `child.redefined` (message
`kid@1 -> kid@2: running`) precedes `child.started` when a frame adopted a new identity, and
`child.superseded` follows `run.completed` for each frame the completed run retired. Phase/log
observations retain their frame, and imperative phase updates stay local to each child.
`inspect --json` includes the raw `children` ledger. Text inspection and compact JSON show the tree
with status, step counts, reported usage, unknown costs and phases; a settled frame is marked
`(settled)` and its compact row carries `settled: { ok: true }` or `{ ok: false, error }`. A
redefined frame carries its `redefinitions`, and its tree row ends with
`redefined from kid@1 at <time>`. Frame totals include descendants, so do not add every row
together. Child records use individual journal changes rather than rewriting the entire child
collection. Storage remains format 7 with replay contract 6.

## Describe, discover and execute

Definitions accept optional `description`, `whenToUse`, `phases: [{ title, detail? }]` and
`children`. These descriptions stay outside runtime identity, although CLI source hashing still
notices edits. Use required Zod fields for required input, and `.describe()` for field guidance.
Missing required input fails before a new run record or agent call; returning `{error: ...}` is an
ordinary successful output and should not replace input validation.

`workflow validate FILE --json` includes input/output JSON Schemas, descriptions, phases,
capabilities and a declared child tree, in a compact form: no harness option JSON Schemas, no
`capabilities.defaults` (use `profiles[defaultProfile]`), a shared `capabilities.environment` with
per-entry differences only, and no root `entrypoint` (it equals the document's own). Pass
`--harness-schemas` for the complete document; `list-defs --json` follows the same rules. Recursive
declarations end in `recursive: true` reference nodes. Inline children have `entrypoint: null` when
no source entrypoint is known.

```sh
quiet-choir workflow list-defs ./examples/patterns --json
quiet-choir workflow execute reusable-helper --registry-dir ./examples/patterns \
  --input '{"paths":["src/index.ts"]}' --max-child-depth 8
```

`execute`'s argument is a file unless it looks like a registered name: no matching filesystem entry,
no `.ts`/`.tsx`/`.mts`/`.cts` or `.quiet-choir` suffix, and either no `/` or `\` at all or the
`<package>/<workflow>` shape of a package workflow. Pass `--registry-dir` to always resolve it as a
registered name instead, including one that otherwise matches a local path. An exact listing name
wins, then a bare workflow name that exactly one package declares; a bare name several packages
declare is refused as ambiguous, naming the qualified names, and an unrecognized name fails with
`Unknown workflow name`.

`list-defs [DIR…]` defaults to the current directory, recursively discovers `*.workflow.ts`,
`*.workflow.mts` and `*.workflow.cts` (not `.d.ts` or `.tsx`) and `*.quiet-choir` packages, and
rejects duplicate listing names. Each workflow of a package is listed as `<package>/<workflow>` with
the package's description and `whenToUse`, and a package is not scanned for loose files. It skips
generated/state/dependency directories and does not follow directory symlinks. These are trusted
imports; module top-level code must have no workflow effects. The private metadata cache under
`$XDG_CACHE_HOME/quiet-choir/definitions` (default `~/.cache/quiet-choir/definitions`) checks
source/dependency/config fingerprints and existing package manifests/locks. The cache key also
includes a digest of the running engine's code plus its Node major and TypeScript, zod and tsx
versions, so any engine upgrade or rebuild revalidates every entry, and older-format entries are
revalidated, never served. `--refresh` forces revalidation and imports. Descriptions should be
static; use refresh if external configuration affects module exports. Cache failure falls back to
validation. Execution always loads the selected module anew and verifies its registered name.

Separate-run `ctx.child`, linked-run IDs and a `run` wait source remain later work tracked by
[#18](https://github.com/plx/quiet-choir/issues/18). They are not implemented by inline composition.
No scheduler or distributed worker is introduced.
