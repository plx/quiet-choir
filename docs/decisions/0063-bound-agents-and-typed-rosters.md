# 0063: Bind agents as values and make the roster the one inventory

- Status: accepted
- Issue: #576 (the packaged-workflows epic)
- Amends: [0010](0010-agent-profiles-and-grants.md) (profiles become an internal representation;
  strict call sites, grants, access classes and delegation ceilings move behind `requireGrants`) and
  [0026](0026-inline-children-and-definition-registry.md) (same-name child role delegation is no
  longer the default path)
- Amended by #784: the up-front grant check stays, and a workflow is split by authority instead (see
  the amendment below)
- Amended by #783 (§5): the names in `options.profiles` are typed and are checked in every run (see
  the last section)
- Amended by #799 (§1) on 2026-12-24: `throwOn` ([ADR 0007](0007-durable-failure-outcomes.md)) is a
  per-call-only key, like `onError` and `retry`
- Amended by #24 (§1) on 2026-12-24: `answerBy` ([ADR 0071](0071-answer-through-a-report-tool.md))
  is a per-call-only key
- Amended by #873 (§5): run-wide grants hold in every child (see the amendment below)
- Amended by #745 (§1, §2, §4): `bind` can add allowed rules to a Claude entry (see the last
  section)
- Amended by #670 on 2026-12-24: the client of a harness that declares `review: 'native'` has one
  method with a result that is the same for every harness
  ([ADR 0072](0072-run-a-harness-review-as-a-call.md)). It is the one deliberate exception to "no
  cross-harness abstraction" in the bottom layer. `target` and `focus` belong to that call alone, so
  neither `bind` nor a roster entry can set them
- Builds on: [0011](0011-harness-controls-and-contracts.md) (typed harness controls),
  [0027](0027-typed-harness-registry-and-integration-helpers.md) (registered harnesses) and
  [0062](0062-type-call-site-adddirs-by-profile-roots.md) (literal inference in `defineWorkflow`)

## Context

The intended design has three layers.

1. **Bottom: complete, typed, per-harness interfaces with no cross-harness abstraction.** This
   exists. `ctx.claude` and `ctx.codex` expose every typed native control (ADR 0011), and
   `ctx.agent(name)` does the same for a registered harness (ADR 0027). The shared `AgentOptions`
   base is runtime plumbing: prompt, working directory, deadlines, retry, checkout and environment.
   Only `model` and `effort` share a name across harnesses, and `effort` is mapped per harness.
2. **Top: a fully encapsulated agent.** A value that is configured in every respect except what
   varies per invocation: the prompt, the output contract, and where it works. Nothing represents
   this today. `ctx.agent(name)` selects a harness and `ctx.within(prefix)` only prefixes step IDs.
3. **Middle: an inventory of named, concrete configurations**, which workflow code reaches by typed
   name rather than by string, which a standard library can ship, and which team structures
   (ADR 0067) are filled from.

What occupies the middle today is the profile system from ADR 0010, introduced by the #32 review
wave rather than by the original design issues. A profile is a **cross-harness role**: one name
carrying a `claude` block, a `codex` block, a block per registered harness and shared limits,
resolved against whichever harness the call site picks. Around it sit three built-in presets, an
access lattice (`none`, `read`, `write`, `exec`) that reads Claude tool names and the Codex sandbox
onto one scale, launch grants for write-capable roles, strict call sites that forbid 14 Claude and 8
Codex option keys unless they come from a profile, a redacted capability manifest, and child
delegation that matches a child's roles to parent roles by name and refuses any that exceed the
parent. Four runtime files hold 1,599 lines of this, and ADRs 0033, 0054 and 0062 exist to support
strict mode. ADR 0010 itself states that grants are operator policy and not a sandbox for the
workflow's own TypeScript, which is trusted code.

The role is the wrong unit for an inventory. An inventory entry is a concrete configuration, harness
included; the cross-harness role and the access lattice are exactly the abstractions the bottom
layer was meant to avoid. Two inventories, profiles beside a roster, would be one too many. The type
machinery needed is already present: `defineWorkflow` infers the profile-name union from a literal,
so a typed roster is an ergonomics change, not a type-system project.

## Decision

### 1. `Agent`: the encapsulated agent

```ts
/** Fixed in every respect except the prompt, the output contract and where it works. */
type BoundCallOptions = Pick<
  AgentOptions,
  'prompt' | 'cwd' | 'addDirs' | 'worktree' | 'onError' | 'retry' | 'timeoutMs' | 'idleTimeoutMs'
>;
// The same capability conditional as RegisteredAgentClient: text-only harnesses bind to a text-only agent.
type Agent<C extends HarnessCapabilities = BuiltInCapabilities> = RegisteredAgentClient<
  BoundCallOptions,
  C
>;
```

- The prompt and the schema are the work. `cwd`, `addDirs` and `worktree` are placement: a fan-out
  over per-task directories, or a batch over an existing inventory of task directories, chooses them
  per call. `timeoutMs` and `idleTimeoutMs` are execution policy, never identity (ADR 0005).
- Two groups of keys. **Per-call only**: `prompt`, the schema, `cwd`, `worktree`, `onError`, `retry`
  and Codex `images`; neither `bind` nor a roster entry can set them. **Both sides**: `addDirs`,
  `timeoutMs` and `idleTimeoutMs`; an entry or `bind` sets the default, a call may set its own, the
  call's deadline wins and its `addDirs` append.
- `Agent` is generic over the harness's capabilities exactly as `RegisteredAgentClient` is today. A
  registered harness whose `structuredOutput` is `none` binds to a text-only agent without `object`
  or schema-bearing `value`, and a team slot (ADR 0067) typed as a structured `Agent` rejects it at
  typecheck. Built-in harnesses bind to the full interface.
- Nothing else is callable. Model, effort, tools, skills, plugins, system prompts, permissions,
  sandbox, isolation, environment and escape arguments are fixed by construction.
- `addDirs` keeps its harness meaning: Claude reads them, Codex may write to them. A call's entries
  are appended to the bound list so a call cannot drop a declared directory. Codex `images` are a
  per-call attachment and join the bound options for Codex-backed agents.

### 2. `bind`: partial application on every harness client

```ts
const reviewer = ctx.claude.bind({ model: 'opus', effort: 'high', tools: ['Read', 'Grep'] });
const verdict = await reviewer.value('review', { prompt, schema: Review });
```

`AgentClient` gains `bind(options)` on `ctx.claude`, `ctx.codex` and `ctx.agent(name)`. `options` is
that client's full option type minus the per-call-only keys of §1; the both-sides keys may be set
here as defaults. The result keeps the client's capability conditional. Binding is pure: it closes
over the options, and each call fingerprints exactly as if they had been spelled at the call site.

### 3. The roster: the one inventory

```ts
// roster.ts: data only.
export const roster = defineRoster({
  Clerk: { harness: 'claude', model: 'haiku', effort: 'low', description: 'Copies and formats.' },
  Mechanic: {
    harness: 'codex',
    model: 'gpt-5-codex',
    effort: 'high',
    sandbox: 'workspace-write',
    timeoutMs: 1_800_000,
  },
  Reviewer: {
    harness: 'claude',
    model: 'opus',
    effort: 'high',
    tools: ['Read', 'Grep', 'Glob'],
    maxTurns: 40,
    maxBudgetUsd: 4,
    appendSystemPrompt: prompts.ReviewerStandingOrders({ repo: 'plx/quiet-choir' }),
  },
});

export default defineWorkflow({
  name: 'merge-down',
  version: '1',
  input,
  output,
  roster,
  async run(ctx, input) {
    const review = await ctx.roster.Reviewer.value('review', { prompt, schema: Review });
  },
});
```

- An entry is `{ harness, description?, expectsToolUse? }` plus **that harness's own option type**
  minus the per-call-only keys of §1 (the both-sides keys are allowed, as the `timeoutMs` on
  `Mechanic` shows). The `harness` discriminant selects the type: `ClaudeOptions` for `'claude'`,
  `CodexOptions` for `'codex'`, and a registered harness's declared schema for its name (pass the
  harness list to `defineRoster` to type those entries). There is no cross-harness block and no
  `extends`; TypeScript object spread is the inheritance, and the standard library ships entries to
  spread into.
- Entries hold concrete values only. A standing prompt comes from a template (ADR 0064) rendered
  with literal parameters when the module loads, so `defineRoster` sees a string.
- `defineWorkflow` gains a `roster` field and infers its keys. `ctx.roster` is
  `{ readonly [K in keyof TRoster]: Agent }`, with `ctx.roster.X` equal to
  `ctx.<harness>.bind(entry)`. Keys are identifiers (`/^[A-Za-z][A-Za-z0-9_]*$/`), PascalCase by
  convention, so dot access always works and a misspelling fails typecheck.
- **The roster is the only author-facing inventory.** Built-in presets stop being an authoring
  concept; the standard library offers per-harness entries such as a read-only Claude reviewer or a
  workspace-write Codex mechanic. `defaults` remains for workflow-wide limits and per-harness model
  and effort, without `defaults.profile`. A raw call that sets nothing keeps today's text baseline
  as plain runtime defaults: no tools, 10 turns, 0.50 USD and a 300,000 ms deadline for Claude, a
  read-only sandbox for Codex.

### 4. Profiles become an internal representation

- Roster entries compile to the runtime's existing resolved-role record, so resolution, launch
  overrides, attempt records and the manifest reuse the code without exposing the role concept.
  `--profile X.maxTurns=60` keeps working with roster names, attempts keep recording the name in
  `profile`, and the manifest lists each entry with its harness, model, tools or sandbox, limits and
  a derived access label.
- `profiles` and the call-site `profile:` option are not documented for new code. They stay
  functional through this epic so the comparison ports and examples can migrate to rosters, and are
  removed in a ticket at the end of it, in keeping with one spelling per concept at 0.0.0.

### 5. The authorization layer moves behind `requireGrants`

- A definition may set `requireGrants: true`, or a run may pass `--require-grants`
  (`RunOptions.requireGrants`). Then write- and exec-capable entries (since #779 also those with
  `+network` access, see ADR 0010) need `--grant` before the body runs, named grants pin as today,
  and child delegation ceilings are enforced.
- Without it, which is the default, no grant is needed, no role is compared to a parent's, and a
  child package's roster is simply its own. `--grant` is still accepted and recorded. The manifest
  and `validate --json` are unchanged, so the audit trail stays.
- `strictProfiles` becomes an opt-in flag with default `false`; an explicit `true` keeps the ADR
  0054 and 0062 typing. Access classes are computed only to label the manifest.
- Same-name role mapping between parent and child, and the `options.profiles` remap on
  `ctx.workflow`, are no longer how a child is parameterized. Teams (ADR 0067) are. Both remain for
  `requireGrants` runs that want ceilings.

## Alternatives

- **Add a harness pin to profiles and call that the inventory.** Rejected: the cross-harness role
  stays the unit, and the lattice comes with it.
- **Keep roster entries as profiles underneath permanently** (the first draft of this record).
  Rejected: it reuses the machinery but drags the lattice and grants into every entry. Reuse is kept
  as an implementation detail only.
- **Roster in YAML with generated types.** Rejected for this revision: the prose lives in template
  files, so a roster module is small, typed by inference with no generation step, and still plain
  data that `validate` reads without running the body.
- **Generalize `ctx.agent(name)` to roster names.** Rejected: it selects harnesses, and overloading
  it makes name resolution depend on declaration order.
- **Fill team slots from the roster by name inside the runtime.** Rejected here and deferred to ADR
  0067, which keeps matching a one-line helper at the call site.

## Consequences

- `src/workflow/runtime/model.ts` gains `Agent`, `BoundCallOptions`, `AgentClient.bind`,
  `WorkflowDefinition.roster`, `WorkflowDefinition.requireGrants` and `WorkflowContext.roster`;
  `strictProfiles` defaults to `false`; `defineRoster` and `RosterEntry` are public. The Workflow
  Lab `apiSnapshot` hash is bumped in the same change.
- Batch 02 ports migrate from `profiles` to rosters; a role used with both harnesses becomes two
  entries. Batch 01 ports keep raw calls and need no grant. Tests and docs that assert the strict
  default or a required grant move to explicit opt-in.
- `docs/agent-profiles.md` is rewritten as the roster reference; delegation ceilings move to the
  `requireGrants` section of the child-workflow docs.
- A cross-harness role can no longer be written. A workflow that wants the same persona on both
  harnesses declares two entries and spreads their shared limits.
- ADR 0066 adds a second entry kind, `decider`; the `harness` discriminant stays reserved for
  agents. ADR 0067 defines teams over `Agent`.

## Amendment: the up-front grant check stays (#784)

Section 5 keeps ADR 0010's rule: every elevated entry a workflow declares needs its grant before the
body, and every entry a child declares needs its ceiling before the child's effects, even when the
input never reaches that entry. The issue asked for a way around it. The rule stays, because it
makes the list of grants a property of the definition. An operator can know it without running the
body, and no roster entry is refused for a missing grant halfway through a run.

The supported pattern is to split by authority: one workflow per authority level in a package, each
listing only the entries it calls. An entry that is not in the roster has no agent to call, so
nothing has to refuse it. A parent composes the narrower workflow.

Considered and not added:

- **Withholding a child entry** with `options.profiles: { Name: null }`. It covers composition only,
  and a wrong assumption shows up as a refused call in the middle of a run. A package that needs it
  can reopen the question.
- **An entry set computed from the input** (`requiredEntries(input)`). It adds public API, a saved
  set, and resume and fork rules for when the function or its result changes. Rosters that depend on
  the input are discussed in #745.

## Amendment: the names in options.profiles are always checked (#783)

Section 5 keeps the `options.profiles` remap for `requireGrants` runs, and other runs ignored it. A
map with a misspelled name, or with the old name of a renamed entry, therefore passed typecheck and
every ordinary run, and failed only on the first `--require-grants` launch. Packages keep these maps
by hand, so they go stale when a sibling renames an entry.

Both names are now checked in every run. Each key must be a role of the child and each value a role
of the parent: a roster entry or `text`. A wrong name is a `ConfigurationError` before the child
starts, also under `onError: 'return'`. `ctx.workflow` types the map from the two rosters, for a
child passed as a definition and for one dispatched by name. An erased roster keeps any string.

Only the names are checked. Comparing capabilities, clamping limits and requiring grants still
belong to `requireGrants`, so by default a child's roles remain its own. The option keeps its name,
as the #726 amendment of [ADR 0010](0010-agent-profiles-and-grants.md) decided. The map stays out of
step and child identity.

## Amendment: run-wide grants hold in every child (#873, 2026-12-24)

Section 5 kept ADR 0010's delegation: a child got only the roles that its parent handed down, never
the run's own `write`, `exec` or `all` grant. A child agent that got a directory at the call was
therefore always refused, and the message advised the grant that the run already had.
`execute-epic-ticket` stopped at its landing child under `--require-grants --grant exec`, after the
ticket had been implemented.

A class or `all` grant now holds for the whole run. The operator approved that class, and the same
call already ran outside a child. In detail:

- A child role or raw call that a run-wide grant covers needs no parent role and may exceed one of
  the same name. Two packages that both have a `Mechanic` therefore compose.
- A named grant stays limited to its role, and reaches a child only through that role's ceiling.
- A role that `options.profiles` maps is held to the parent role under every grant. The map is the
  parent author's own limit, and it is the way to ask for one. It binds that child only.
- A grant decides only what is refused. A parent role still supplies the model, effort, limits,
  denial policy and web-search mode that a child role leaves out. If a grant changed those, adding
  one on a resume would change the identity of completed child steps. A parent role of the same name
  on another harness supplies nothing to a covered role.
- The operator's `--profile` rules reach every depth. Before, a role deep in the tree always had a
  parent role in each workflow above it, and took the rules from there. Now a workflow in between
  may lack it, so a `*` rule, and a rule for a role that a child does not have, go on to that
  child's own children.

Considered and not chosen: keeping children stricter and saying so in the refusal. An operator would
have had to run each child package on its own.

## Amendment: bind adds allowed rules to a Claude entry (#745, 2026-12-24)

Section 1 fixes an entry's tools and permissions by construction. A package that works in
repositories with different toolchains needs other shell rules in each, so merge-down and
execute-epic-ticket rebuilt their roles as raw bound agents. Those calls lost the role's name, its
`--profile` overrides and its place in the manifest.

`ctx.roster.Name.bind({ allowedTools: [...] })` now appends rules to the entry of a Claude role:

- The agent is still the entry, with its name, limits, overrides and `disallowedTools`.
- A rule must name or narrow a tool that the entry exposes, so no tool is added. Rules cannot be
  removed. A role therefore declares the rules that every run needs, and the run adds the rest. The
  two packages declare their Git and `gh` rules and bind the rules of npm or of the run's toolchain.
- Only `bind` takes the rules, not a call, so an agent's permissions are complete where it is made.
- A widened call is a call with a call-site capability. It fingerprints as a raw call that spells
  the whole list, needs a run-wide grant under `requireGrants`, and is refused by `strictProfiles`.
  A named grant covers what an operator could review, which is the entry as declared.
- The manifest does not show the added rules, because it is computed without the input. The request
  summary of each step does.

Considered and not chosen:

- **A separate method, `.with({ … })`.** It would show the change of permissions more clearly, but
  it is a second way to derive an agent.
- **A roster built from the input.** The manifest would be exact for each run, but `validate` could
  not list a package's roles without an input.
- **A role label on a raw bound agent.** The label could name a role whose permissions the agent
  does not have.
