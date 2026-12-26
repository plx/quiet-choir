# Verified workflow patterns

Read this cookbook before writing loops, fan-out, failure handling, or waits. These are complete
checkout examples from `examples/patterns/`, tested with fake harnesses through failure and resume.
Every TypeScript/JSON fence is checked against its source file; each workflow is at most 30 lines.
Save it at that checkout location, or replace `../../src/index.js` with your
[runtime import](setup-and-cli.md#run-against-another-project). Do not run files from the plugin
cache as the target workspace.

Agent recipes make real calls with the normal CLI harness. Start with
[fixture rehearsal](#rehearse-for-free) or `--dry-run --json`; local callbacks still perform real
I/O unless stubbed. Use the
[launch-directory and external-state rules](../SKILL.md#run-a-first-workflow-against-a-project). The
tests' fake responses prove replay behavior, not the quality of a model's review or edits.

Recipes become a [package](packages.md) as they grow. A recipe's roster module becomes the package's
shared `roster.ts`, its prompt strings become `prompts/*.md` templates, and a loop that takes a team
(such as the review/revise loop below) takes it from `lib/teams.ts`, filled from the roster where
the workflow calls it.

| Need                                                                          | Recipe                                                              |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Declare agents once and bind options for a helper                             | [Roster and bound agents](#roster-and-bound-agents)                 |
| Package several workflows with a shared roster, prompts and teams             | [Workflow packages](packages.md)                                    |
| Hunt, verify, vote, critique, tournament, gate, research and more, ready-made | [Standard library patterns](std.md)                                 |
| Combine Claude and Codex reviews; retry failed reviewers                      | [Cross-harness fan-out/fan-in](#cross-harness-fan-outfan-in)        |
| Preserve a quorum decision despite failed reviewers                           | [Failure-tolerant panel](#failure-tolerant-panel)                   |
| Discover until no new findings appear                                         | [Loop until dry](#loop-until-dry)                                   |
| Run sequential stages for each item                                           | [Per-item pipeline](#per-item-pipeline)                             |
| Run fewer calls of one costly stage than items                                | [Per-stage limits](#per-stage-limits)                               |
| Stop revising after approval or a round limit; fill a typed team              | [Bounded review/revise](#bounded-reviewrevise)                      |
| Review and revise a structured draft, with calls of your own                  | [Typed review/revise](#typed-reviewrevise)                          |
| Reuse a helper without ID collisions                                          | [Scoped helper](#reusable-helper)                                   |
| Isolate parallel file edits                                                   | [Worktree per item](#worktree-per-item)                             |
| Wait with a stable deadline                                                   | [Polling and deadlines](#polling-and-deadlines)                     |
| Reuse old completed work after a fix                                          | [Salvage with a fork](#salvage-an-old-run)                          |
| Freeze a failure before selecting a fallback                                  | [Latch an outcome](#latch-an-outcome)                               |
| Retry a small extraction without repeating expensive work                     | [Work, then extract](#work-then-extract)                            |
| Test before native calls                                                      | [Rehearse for free](#rehearse-for-free)                             |
| Route before an agent runs and grade after; fall back on low confidence       | [Decide, then act](#decide-then-act)                                |
| Keep a human decision attached to its saved plan                              | [Human review](#human-review)                                       |
| Let an agent ask a person instead of guessing                                 | [Let the agent ask](#let-the-agent-ask)                             |
| Branch on a trusted command's exit code                                       | [Commands and test verdicts](#commands-and-test-verdicts)           |
| Edit existing text with an optimistic baseline guard                          | [File snapshots and publication](#file-snapshots-and-publication)   |
| Restore a Git file after a journaled mutation                                 | [Hash guard for mutation](#hash-guard-for-mutation)                 |
| Read GitHub state through `gh` with typed results                             | [GitHub snapshots through gh](#github-snapshots-through-gh)         |
| Fix CI until it passes, keyed by head SHA                                     | [CI-gated fix loop](#ci-gated-fix-loop)                             |
| Burn down an epic one ticket per run                                          | [Ticket loop](#ticket-loop)                                         |
| Recognize tempting but unsafe code                                            | [Traps](#traps)                                                     |
| See the recipes expanded into strict ports                                    | [Workflow Lab acceptance recipes](#workflow-lab-acceptance-recipes) |

## Roster and bound agents

**Rule:** declare the agents a workflow calls once, in a data-only `roster.ts` module, and call them
as `ctx.roster.Name`. An entry is one concrete configuration pinned to one harness
(`harness: 'claude'` or `'codex'`), so a role that serves both harnesses becomes two entries, and a
misspelled name fails typecheck. The recipes below import this module, one small roster per recipe.
It takes its entries from [`quiet-choir/std`](std.md) instead of retyping their options. Copy it
next to your workflow, pick other entries from `std.roles`, or spread a fragment and set the fields
that differ, as `reviewRoster` does. Give each workflow only the entries it calls: under
`--require-grants`, every entry above `read` access in a workflow's roster needs a grant, used or
not: its own (`--grant Editor`) or a run-wide one such as `--grant exec`. A child's entry needs a
parent entry of its name only when no run-wide grant covers it. When one call site needs a
configuration no entry names, `ctx.claude.bind(options)` returns an `Agent` with the model, effort
and tools fixed once; pass it to a helper typed `Agent` and give each call only its placement
(`cwd`, `addDirs`, `worktree`). Calls through an entry or a bound agent fingerprint like a raw call
that spells the same options. See [agent calls](agent-calls.md#roster).

<!-- skills-check: example pattern-roster -->

```ts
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
```

The bound-agent recipe binds the reviewer once, maps over repositories with stable keys and gives
each call its own working directory. Step IDs sit under the map's item prefixes, and a resume reuses
every completed call.

<!-- skills-check: example pattern-bound-agent -->

```ts
import { defineWorkflow, z, type Agent } from '../../src/index.js';

const Finding = z.object({ summary: z.string(), severe: z.boolean() });
const triage = (agent: Agent, repo: string) =>
  agent.value('triage', { schema: Finding, cwd: repo, prompt: `Triage open risks in ${repo}.` });

export default defineWorkflow({
  name: 'bound-agent',
  version: '1',
  input: z.object({ repos: z.array(z.string()).max(8) }),
  output: z.array(Finding),
  async run(ctx, input) {
    // Bound once: the model, effort and tools are fixed for every call below.
    const reviewer = ctx.claude.bind({
      model: 'sonnet',
      effort: 'low',
      tools: ['Read', 'Grep', 'Glob'],
    });
    return ctx.map('repos', input.repos, { concurrency: 2, key: (repo) => ctx.id(repo) }, (repo) =>
      triage(reviewer, repo),
    );
  },
});
```

**Cost:** one call per repository. **Supersession:** an entry replaces repeating tools and limits at
each call site; `bind` replaces repeating the same raw options at every call site.

## Cross-harness fan-out/fan-in

**Rule:** use stable reviewer keys and named effects; merge the returned input-order array in plain
code. Default drain lets started siblings finish before a failure rejects. A compatible resume
retries unfinished reviewers and reuses completed siblings. Set the run-wide `--max-agents`
independently of this map's local concurrency.

<!-- skills-check: example pattern-cross-harness -->

```ts
import { defineWorkflow, z } from '../../src/index.js';

const Reviewer = z.object({
  id: z.string(),
  harness: z.enum(['claude', 'codex']),
  lens: z.string(),
});
const Verdict = z.object({ approved: z.boolean(), reason: z.string() });
export default defineWorkflow({
  name: 'cross-harness',
  version: '1',
  input: z.object({ topic: z.string(), reviewers: z.array(Reviewer).max(8) }),
  output: z.array(Verdict),
  async run(ctx, input) {
    return ctx.map('panel', input.reviewers, { concurrency: 2, key: (r) => ctx.id(r.id) }, (r) => {
      const options = { prompt: `${r.lens}: ${input.topic}`, schema: Verdict };
      return ctx.agent(r.harness).value('verdict', options);
    });
  },
});
```

**Cost:** one call per reviewer, plus retried attempts. A slow started sibling can delay failure.
**Supersession:** no replacement is planned for ordinary fan-in. This recipe relies on drain/scoped
cancellation rather than catching every mapper.

## Failure-tolerant panel

**Rule:** when failure participates in a quorum or fallback decision, journal that decision.
`onError: 'return'` saves each whole mapper outcome, including failures. This recipe returns
`quorum:false` as data when too few reviewers succeed. Cancellation, configuration errors,
checkpoint failures, and authoring guards still reject instead of becoming votes, and so does a
reviewer that fails with a kind in `std.patterns.throwOn` (`rate-limit`, `overloaded`, `network` or
`authentication`): the run fails, and a resume asks it again. In a map of your own, set
[`throwOn`](workflow-authoring.md#failures-that-say-not-now) for that. Use the preceding drain
recipe when failed reviewers should be retried on resume. `std.patterns.tolerantPanel` from
`quiet-choir/std` is that map: it fills a one-slot `PanelTeam` (`panelist`), names each call
`<id>/<index>/answer`, takes an optional `schema` for typed answers, and returns
`{ quorum, answers, failed }`. The settled map fingerprints the items but not the `prompt` function
or the `schema`, so set the optional `version` string and change it when either changes in a way
that should not reuse the saved votes.

`std.flow.each(ctx, id, items, options, mapper)` is the same kind of map when you need to know which
item each result belongs to, or when items go to different agents. It returns
`done: { key, item, index, value }[]` and `failed: { key, item, index, error }[]` in item order, so
no `results[index]?.ok` lookup is needed. It fingerprints the items, the keys, your mapper's source
and `version`. Prompts, commits, schemas and agents that the mapper captures are not covered: put
them in the items, or change `version` with them.

<!-- skills-check: example pattern-tolerant-panel -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import * as std from '../../src/std/index.js';

export default defineWorkflow({
  name: 'tolerant-panel',
  version: '2',
  input: z.object({ topic: z.string(), lenses: z.array(z.string()).min(1).max(8) }),
  output: z.object({ quorum: z.boolean(), answers: z.array(z.string()) }),
  async run(ctx, input) {
    const { quorum, answers } = await std.patterns.tolerantPanel(ctx, {
      id: 'panel',
      team: { panelist: ctx.claude.bind({}) },
      items: input.lenses,
      prompt: (lens) => `${lens}: ${input.topic}`,
      concurrency: 2,
    });
    return { quorum, answers };
  },
});
```

**Cost:** one call per lens. Saved failed votes cost no new calls on resume; intentionally retrying
them requires a new run/fork with appropriate invalidation. **Supersession:** this uses drain/scoped
cancellation and durable failure outcomes rather than a manual catch/latch panel.

## Loop until dry

**Rule:** round IDs, prompts, and the break condition depend only on input and recorded answers.
Deduplicate findings in plain code, stop on no new findings, and keep a hard round bound even if the
agent keeps inventing more. The strings are examples; use stable domain IDs for real findings.

<!-- skills-check: example pattern-loop-until-dry -->

```ts
import { defineWorkflow, z } from '../../src/index.js';

export default defineWorkflow({
  name: 'loop-until-dry',
  version: '1',
  input: z.object({ topic: z.string(), rounds: z.int().min(1).max(10) }),
  output: z.array(z.string()),
  async run(ctx, input) {
    const known: string[] = [];
    for (let round = 0; round < input.rounds; round++) {
      const result = await ctx.claude.value(`hunt/${String(round)}`, {
        prompt: `${input.topic}; list new findings beyond ${JSON.stringify(known)}.`,
        schema: z.object({ findings: z.array(z.string()) }),
      });
      const fresh = [...new Set(result.findings)].filter((finding) => !known.includes(finding));
      if (fresh.length === 0) break;
      known.push(...fresh);
    }
    return known;
  },
});
```

**Cost:** at most `rounds` calls per successful execution path, plus retries of unfinished calls.
Replays reuse earlier hunts, including the empty final answer. **Supersession:** none planned;
ordinary loops remain the API.

## Per-item pipeline

**Rule:** one mapper owns a sequence of named stages. Await each stage so a later stage cannot run
before its dependencies commit. This example proposes patches as text; applying parallel file edits
belongs in [separate worktrees](#worktree-per-item).

<!-- skills-check: example pattern-per-item-pipeline -->

```ts
import { defineWorkflow, z } from '../../src/index.js';

export default defineWorkflow({
  name: 'per-item-pipeline',
  version: '1',
  input: z.object({ tasks: z.array(z.string()).max(8) }),
  output: z.array(z.object({ approved: z.boolean(), patch: z.string() })),
  async run(ctx, input) {
    return ctx.map('fix', input.tasks, { concurrency: 2 }, async (task) => {
      const plan = await ctx.claude.value('plan', { prompt: `Plan this task: ${task}` });
      const patch = await ctx.codex.value('implement', {
        prompt: `Propose a patch as text, without editing files: ${task}\n${plan}`,
      });
      const check = await ctx.claude.value('check', {
        prompt: `Review this proposed patch: ${patch}`,
        schema: z.object({ approved: z.boolean() }),
      });
      return { approved: check.approved, patch };
    });
  },
});
```

**Cost:** three calls per item, with completed stages and sibling items reusable on resume.
**Supersession:** none planned; a named map with one `await` per stage is the pipeline API.

## Per-stage limits

**Rule:** the map's `concurrency` bounds the items in flight. To run fewer calls of one costly
stage, pass that stage through a small permit pool. Create the pool in the body, so that every run
starts with free permits.

<!-- skills-check: example pattern-stage-limits -->

```ts
import { defineWorkflow, z } from '../../src/index.js';

/** Runs at most `size` tasks at once; the others wait in order. */
function permits(size: number) {
  const waiting: (() => void)[] = [];
  let free = size;
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (free-- <= 0) await new Promise<void>((admit) => waiting.push(admit));
    try {
      return await task();
    } finally {
      free++;
      waiting.shift()?.();
    }
  };
}
export default defineWorkflow({
  name: 'stage-limits',
  version: '1',
  input: z.object({ files: z.array(z.string()).max(12) }),
  output: z.array(z.string()),
  async run(ctx, { files }) {
    const verifying = permits(2);
    return ctx.map('file', files, { concurrency: 8 }, async (file) => {
      const defects = await ctx.claude.value('find', { prompt: `Find the defects in ${file}` });
      return verifying(() => ctx.codex.value('verify', { prompt: `Verify: ${defects}` }));
    });
  },
});
```

A replayed stage returns its saved result and passes straight through, and a failed stage gives its
permit back. For work that must not overlap on one resource, keep a `permits(1)` pool per key, such
as the file path, and hold it over the write and its check. A pool is memory of one process: it is
not saved, and it cannot limit runs in separate processes together. **Cost:** two calls per file.
**Supersession:** none planned.

## Bounded review/revise

**Rule:** each round has fixed IDs; exhaustion is a valid output, not an exception that forces a new
attempt at the same already-rejected draft. The final round reviews without producing an unreviewed
revision afterward. The loop names the roles it needs as a typed team (ADR 0067): `defineTeam`
declares the slots (`actor`, `critic`) with one-line descriptions, plain data readable without
running a body, and `TeamOf` derives the record type. `quiet-choir/std` ships that team and loop as
`std.patterns.ReviewTeam` and `std.patterns.reviewRevise(ctx, { team, draft, rounds })`, with step
IDs `review/<n>` and `revise/<n>`; `id` runs the loop under `ctx.scope(id, ...)` so two loops do not
collide, and `prompts` replaces the default review and revise prompts. The workflow fills the team
explicitly at the call site, from its roster. Where roster names equal slot names,
`ReviewTeam.from(ctx.roster)` fills it, and
`ReviewTeam.from({ ...ctx.roster, critic: ctx.roster.Skeptic })` overrides one slot: `from` keeps
only the slot keys and throws if one is missing. A team registers nothing, checks no capability (put
expectations in the slot description) and is not listed by `workflow validate`; a text-only agent
does not fill a slot. Teams serve in-process patterns only. For a draft that is not text, use the
[typed review/revise](#typed-reviewrevise) loop.

<!-- skills-check: example pattern-review-revise -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import * as std from '../../src/std/index.js';
import { reviewRoster } from './roster.js';

export default defineWorkflow({
  name: 'review-revise',
  version: '2',
  roster: reviewRoster,
  input: z.object({ draft: z.string(), rounds: z.int().min(1).max(10) }),
  output: z.object({ approved: z.boolean(), draft: z.string() }),
  run: (ctx, { draft, rounds }) =>
    std.patterns.reviewRevise(ctx, {
      team: { actor: ctx.roster.Writer, critic: ctx.roster.Reviewer },
      draft,
      rounds,
    }),
});
```

**Cost:** at most `rounds` reviews and `rounds - 1` revisions, plus retries. Approval exits early. A
failed later effect can resume without reviewing earlier rounds again. **Supersession:** none
planned; ordinary bounded loops remain the API.

## Typed review/revise

**Rule:** for a draft that is not text, a verdict of your own type, or failures as data, give
`std.flow.untilApproved(ctx, { id, draft, rounds, review, approved, revise })` callbacks that make
the calls:

- `review(draft, n)` returns the settled verdict of round `n`, from 0. Its schema may be built from
  `draft`, such as an enum of the draft's own keys.
- `approved(verdict, draft)` decides in code. It runs again on replay, so use only its arguments.
- `revise(draft, verdict, n)` returns the settled next draft. An agent may write only a patch, which
  your code applies. No revision follows the last review.

A settled result is what a call with `onError: 'return'` gives, or `{ ok: true, value }` from your
code. A review and its revision share the scope `<id>/round/<n>`, so give them different step IDs. A
failed call ends the loop with `status: 'degraded'` and `failure: { stage, round, error }`, and a
resume replays it without a retry. A callback that throws rejects the run.

<!-- skills-check: example pattern-typed-revise -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import * as std from '../../src/std/index.js';
import { reviewRoster } from './roster.js';

const Plan = z.object({ draft: z.array(z.string()) });

export default defineWorkflow({
  name: 'typed-revise',
  version: '1',
  roster: reviewRoster,
  input: Plan.extend({ rounds: z.int().min(1).max(10) }),
  output: Plan.extend({ approved: z.boolean(), status: z.enum(['complete', 'degraded']) }),
  run(ctx, input) {
    const { Reviewer, Writer } = ctx.roster;
    return std.flow.untilApproved(ctx, {
      ...input,
      id: 'plan',
      review(draft) {
        const prompt = `Which work do these tasks miss?\n${JSON.stringify(draft)}`;
        return Reviewer.value('review', { prompt, schema: std.types.Critique, onError: 'return' });
      },
      approved: ({ issues }) => issues.length === 0,
      async revise(draft, { issues }) {
        const prompt = `Write only the missing tasks:\n${JSON.stringify(issues)}`;
        const added = await Writer.value('revise', { prompt, schema: Plan, onError: 'return' });
        return added.ok ? { ok: true, value: [...draft, ...added.value.draft] } : added;
      },
    });
  },
});
```

**Cost:** at most `rounds` reviews and `rounds - 1` revisions, plus retries. **Supersession:** none
planned.

## Reusable helper

**Rule:** a typed inline child validates its input/output, records its identity, and scopes every
effect. Named map keys separate files; `ctx.workflow` separates each review frame. `ctx.id(path)`
makes a stable legal item segment, not a filesystem security boundary.

<!-- skills-check: example pattern-reusable-helper -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import { readerRoster } from './roster.js';

const reviewFile = defineWorkflow({
  name: 'review-file',
  version: '1',
  roster: readerRoster,
  input: z.object({ path: z.string().describe('File to review') }),
  output: z.string(),
  async run(ctx, input) {
    return ctx.roster.Reader.value('verdict', {
      prompt: `Read and review this file: ${input.path}`,
    });
  },
});
export default defineWorkflow({
  name: 'reusable-helper',
  version: '2',
  roster: readerRoster,
  children: [reviewFile],
  input: z.object({ paths: z.array(z.string()).max(8) }),
  output: z.array(z.string()),
  async run(ctx, input) {
    return ctx.map('files', input.paths, { concurrency: 2, key: (path) => ctx.id(path) }, (path) =>
      ctx.workflow('review', reviewFile, { path }),
    );
  },
});
```

**Cost:** one call per file; child frames add no inference. **Supersession:** child workflows add
child identity, validated I/O and their own roster to the scoped-helper recipe. Plain function
helpers can still use `within` or `scope`; see [child workflows and discovery](child-workflows.md).

## Worktree per item

**Rule:** use runtime isolation when targets may overlap, commands observe concurrent edits, or a
failed writer's partial state is unsafe to reuse. Structural file sharding remains valid for
disjoint writers. When an item may change only some files, check each change with
[`std.data.ownedChange`](worktrees.md#check-the-change-before-merging-it) before the merge. Launch
from the target repository; under `--require-grants`, add `--grant CodexEditor` when edits are
authorized. Git 2.38+ is required; embedded callers also supply `NodeProcessRunner` and may
configure cache policy.

<!-- skills-check: example pattern-worktrees -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import { codexEditorRoster } from './roster.js';

export default defineWorkflow({
  name: 'worktrees',
  version: '2',
  input: z.object({ items: z.array(z.string()).max(8) }),
  output: z.object({ commit: z.string(), conflicts: z.array(z.string()) }),
  roster: codexEditorRoster,
  async run(ctx, input) {
    const changes = await ctx.map(
      'items',
      input.items,
      { concurrency: 2, key: (item) => ctx.id(item) },
      async (item) => {
        const result = await ctx.roster.CodexEditor.text('edit', {
          worktree: true,
          prompt: `Implement: ${item}`,
        });
        return result.worktree;
      },
    );
    const result = await ctx.merge('integrate', changes);
    return { commit: result.commit, conflicts: result.conflicts.flatMap((c) => c.files) };
  },
});
```

**Cost:** one editing call per item plus opted-in retries; local Git preparation/capture/integration
makes no model calls. Each new session gets a clean detached checkout from its saved base, and a
session that goes on keeps the one it had. `ctx.merge` integrates in input order into a run-owned
ref; the source checkout is unchanged. Conflicts are data and conflicting inputs are skipped. Use
source commit IDs as well as filenames when designing a repair loop: some structural conflicts have
no path list. Default cleanup removes caches after success and retains commit pins.
**Supersession:** runtime isolation replaces a manual helper and its dirty retries. For shared
write/test/fix handles, retention, explicit checkout publication, and source-free cleanup, read
[worktrees](worktrees.md).

## Polling and deadlines

**Rule:** if the body does not branch on an observation, it is not a step. Use `ctx.now` for a
recorded clock anchor and `ctx.poll` for read-only readiness checks. This example reads an absolute
status file containing `pending`, `success`, or `failure`; have its producer replace it atomically.
Its `onError` policy tolerates up to three consecutive `ENOENT` errors from a producer that deletes
and rewrites the file instead, and fails at once on anything else. Use `ctx.step` for a snapshot or
a selection over changing state, with an occurrence ID derived from replayed data. An incomplete
collection is an error, never “no work left.”

<!-- skills-check: example pattern-polling -->

```ts
import { readFile } from 'node:fs/promises';
import { defineWorkflow, z } from '../../src/index.js';

const Terminal = z.enum(['success', 'failure']);
// A producer that deletes and rewrites the file can briefly leave it missing.
const missing = (error: unknown) => (error as { code?: unknown }).code === 'ENOENT';
export default defineWorkflow({
  name: 'polling',
  version: '3',
  input: z.object({ file: z.string(), ms: z.int().min(1).max(60_000) }),
  output: z.enum(['success', 'failure', 'timeout']),
  async run(ctx, input) {
    const deadline = (await ctx.now('started-at')) + input.ms;
    const result = await ctx.poll('wait', {
      input: { file: input.file },
      schema: Terminal,
      deadline,
      every: 100,
      onError: { tolerate: 3, classify: (error) => (missing(error) ? 'transient' : 'fatal') },
      async observe({ signal }) {
        const state = (await readFile(input.file, { encoding: 'utf8', signal })).trim();
        if (state === 'success' || state === 'failure') return { done: true, value: state };
        if (state !== 'pending') throw new Error('Unknown check status');
        return { done: false, note: { state } };
      },
    });
    return result.by === 'deadline' ? 'timeout' : result.value;
  },
});
```

**Cost:** one clock step and one wait record, regardless of check count. Progress overwrites its
check count, last note, and next check time; only the terminal value determines the branch. There
are no agent calls. The demo's 100 ms interval stays in-process; an interval above 1000 ms parks
when no active sibling remains. Use `workflow tick` to resume when due, or `--wait-mode block` to
keep the process alive. Existing execution diagnostics can still grow across resumes.

`ctx.sleepUntil('release-at', deadline)` uses an absolute deadline from input or `ctx.now`.
`ctx.sleep('pause', ms)` pins a relative timeout once. Never compute a changing sleep duration from
`Date.now()` in the body. For competing signal/poll/deadline sources, use one `ctx.wait`: recorded
on-time signal wins, then a final poll (even after a missed deadline), then deadline. Never use
`Promise.race` over durable operations; replay completion order is not the original timing.
Observers must be read-only and cannot call context operations. Put reconciled writes in `ctx.step`.
See [durable waits](waits.md) for suspension, tick, and notifications.

## Salvage an old run

**Rule:** use checkpoint-aware fork reuse instead of copying arbitrary `readRun` outputs into a new
workflow. This small sequential workflow lets you fail the third call, then reuse the first two in a
new run. The source remains unchanged; reused results still pass compatibility checks.

<!-- skills-check: example pattern-salvage -->

```ts
import { defineWorkflow, z } from '../../src/index.js';

export default defineWorkflow({
  name: 'salvage',
  version: '1',
  input: z.object({ topics: z.array(z.string()).max(8) }),
  output: z.array(z.string()),
  async run(ctx, input) {
    const answers: string[] = [];
    for (const [index, topic] of input.topics.entries()) {
      answers.push(await ctx.claude.value(`answer/${String(index)}`, { prompt: topic }));
    }
    return answers;
  },
});
```

With the same launch directory and state, choose a fresh target ID:

```sh
node "$QC_CHECKOUT/bin/run.js" workflow execute "$QC_CHECKOUT/examples/patterns/salvage.workflow.ts" \
  --run-id salvaged --fork-from original --state-dir "$QC_RUNS" --json
```

Default reuse copies unchanged steps whose earlier causes were copied too. Add `--reuse matching`
for matching effects launched after a change, or `--invalidate 'answer/2'` to force an otherwise
reusable answer live. Omit input to inherit it. See [recovery](durability.md#choose-a-recovery-path)
for source edits and schema compatibility. **Cost:** only non-reused agent calls; a fresh run
without fork reuse repeats all calls. **Supersession:** forks replace manual output salvage.

## Latch an outcome

**Rule:** persist the failure that selects the fallback. `onError: 'return'` freezes the final
outcome after allowed retries. A healed primary cannot erase a completed fallback on resume. The
retry policy uses the same ID and retries only transient failures (rate limit, overload, lost
connection, timeout, idle timeout); cancellations, configuration errors, and checkpoint failures
never latch; keep process/authentication/permission kinds out of `retry.on`. This fallback asks
another provider, so a used-up usage window is a good reason to take it. When your fallback gives up
or does less work instead, add
[`throwOn: ['rate-limit', 'overloaded', 'network', 'authentication']`](workflow-authoring.md#failures-that-say-not-now),
or the run completes without the work and no resume can repair it.

<!-- skills-check: example pattern-latch -->

```ts
import { defineWorkflow, z } from '../../src/index.js';

export default defineWorkflow({
  name: 'latch',
  version: '1',
  input: z.object({ topic: z.string() }),
  output: z.object({ source: z.enum(['primary', 'fallback']), answer: z.string() }),
  async run(ctx, input) {
    const primary = await ctx.claude.value('primary', {
      prompt: input.topic,
      onError: 'return',
      retry: { maxAttempts: 2, delayMs: 1, on: ['transient'] },
    });
    if (primary.ok) return { source: 'primary', answer: primary.value };
    const answer = await ctx.codex.value('fallback', { prompt: input.topic });
    return { source: 'fallback', answer };
  },
});
```

**Cost:** up to two primary attempts for a transient failure, otherwise one, plus one fallback call
if needed. Replaying a saved failure pays for neither branch again. **Supersession:** durable
failure outcomes replace a manual "call then record a latch" step; retry policy is a step option.

## Work, then extract

**Rule:** checkpoint the expensive investigation before requesting a small structured result. A
schema failure can then retry extraction alone. Choose an approved lower-cost extraction model in a
roster entry when appropriate; omitted models use native defaults under the chosen isolation mode.
Keep the schema small and put semantic constraints in the extraction prompt too.

<!-- skills-check: example pattern-work-then-extract -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import { codexReaderRoster } from './roster.js';

export default defineWorkflow({
  name: 'work-then-extract',
  version: '1',
  roster: codexReaderRoster,
  input: z.object({ task: z.string() }),
  output: z.object({ summary: z.string(), ready: z.boolean() }),
  async run(ctx, input) {
    const report = await ctx.roster.CodexReader.value('work', { prompt: input.task });
    return ctx.claude.value('extract', {
      prompt: `Extract a concise summary and readiness decision from this report: ${report}`,
      schema: z.object({ summary: z.string(), ready: z.boolean() }),
    });
  },
});
```

**Cost:** one investigation and one extraction, plus repeated extraction attempts on failure. A
failed investigation [goes on with its session](agent-calls.md#go-on-with-the-last-session) when it
is retried or resumed, so the split is no longer needed to keep long work after a broken answer. If
the answer has a schema, the agent
[corrects it in the session](agent-calls.md#answers-checked-in-the-session), and a resume can use
the report that the session left. The split still helps when another model or role should do the
extraction. Use the
[logging decorator](extensions.md#keep-raw-responses-when-local-validation-fails) if raw successful
adapter output must survive a later local validation failure.

## Rehearse for free

**Rule:** test the same schemas and control flow with fixture responses before native calls. This
workflow's two reached calls are covered by the fixture file below; unmatched calls fail rather than
silently falling through to a paid harness.

<!-- skills-check: example pattern-rehearse -->

```ts
import { defineWorkflow, z } from '../../src/index.js';

export default defineWorkflow({
  name: 'rehearse',
  version: '1',
  input: z.object({ topic: z.string() }),
  output: z.object({ approved: z.boolean() }),
  async run(ctx, input) {
    const draft = await ctx.claude.value('draft', { prompt: `Draft: ${input.topic}` });
    return ctx.codex.value('review', {
      prompt: `Review: ${draft}`,
      schema: z.object({ approved: z.boolean() }),
    });
  },
});
```

Save the matching `rehearse.fixtures.json` alongside the workflow:

<!-- skills-check: example pattern-rehearse-fixtures -->

```json
{
  "version": 1,
  "calls": [
    { "step": "draft", "text": "A fixture draft." },
    { "step": "review", "output": { "approved": true } }
  ]
}
```

From the target directory, with absolute golden-path variables set:

```sh
node "$QC_CHECKOUT/bin/run.js" workflow execute "$QC_CHECKOUT/examples/patterns/rehearse.workflow.ts" \
  --run-id rehearsal --state-dir "$QC_RUNS" --input '{"topic":"durability"}' \
  --harness "fixture:$QC_CHECKOUT/examples/patterns/rehearse.fixtures.json" --json
```

**Cost:** no agent spend in fixture mode; imports/local callbacks still run. Fixtures cover only the
branches they reach. Native contract probes still use repository fake APIs/CLIs; failing shims must
exit nonzero (normally 1). Use `.mjs`/ESM shims or an explicit CommonJS package for `require`,
rather than an extensionless `require` shim under `"type":"module"`. See [rehearsal](rehearsal.md)
for the complete loop.

## Decide, then act

**Rule:** put a branch that is a judgment about state behind a decision provider, and keep the
threshold in code. A [decider roster entry](decisions.md#roster-deciders) routes the ticket before
any agent runs. Below the confidence threshold, the workflow takes the conservative branch and calls
no agent. Otherwise a tool-less agent drafts the reply, and a second decider grades it on two
questions in one call: does the draft promise only what the ticket supports, and does it resolve the
ticket? It is sent only when both pass. Each decision is one durable `decision/2` step with
`meta.roster` naming its entry, and replay never calls the provider again. The support module holds
the provider, the roster and the questions:

<!-- skills-check: example pattern-deciders -->

```ts
import { defineRoster } from '../../src/index.js';
import { choice, jevCompatible, noul } from '../../src/integrations/decision.js';

// The operator supplies the host: --harness-config '{"decisions":{"jev":{"baseUrl":"https://..."}}}'.
// The token is read from TYPESAFE_API_KEY at request time and never recorded.
export const jev = jevCompatible({
  name: 'jev',
  apiKeyEnv: 'TYPESAFE_API_KEY',
  defaultModel: 'jev-latest',
});

// Two deciders and one tool-less agent, so the recipe needs no grant.
export const deskRoster = defineRoster({
  Triage: { decider: 'jev', description: 'Routes a support ticket before any agent runs.' },
  Grader: { decider: 'jev', description: 'Grades a drafted reply against its ticket.' },
  Responder: {
    harness: 'claude',
    description: 'Drafts a reply from the ticket text alone; uses no tools.',
    tools: [],
    maxTurns: 5,
    maxBudgetUsd: 1,
    timeoutMs: 600_000,
  },
});

export const route = choice({
  instructions:
    'Can a reply drafted from the ticket text alone resolve it, or must a human take it?',
  options: { answer: null, escalate: 'Needs account access, a refund or a judgment call.' },
});
export const resolved = noul({ instructions: 'Does the reply resolve the ticket?' });
export const grounded = noul({
  instructions: 'Does the reply promise only what the ticket supports?',
});
```

<!-- skills-check: example pattern-decide-then-act -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import { deskRoster, grounded, jev, resolved, route } from './deciders.js';

const minConfidence = 0.7; // a threshold is ordinary code; a low-confidence answer is a result

export default defineWorkflow({
  name: 'decide-then-act',
  version: '1',
  decisions: [jev],
  roster: deskRoster,
  input: z.object({ ticket: z.string() }),
  output: z.object({ outcome: z.enum(['escalated', 'sent', 'needs-review']), reply: z.string() }),
  async run(ctx, input) {
    const triage = await ctx.roster.Triage.decide('triage', { state: input, questions: { route } });
    if (triage.route.choice === 'escalate' || triage.route.confidence < minConfidence)
      return { outcome: 'escalated', reply: '' }; // conservative: no agent runs
    const reply = await ctx.roster.Responder.value('reply', {
      prompt: `Draft a reply to this support ticket:\n${input.ticket}`,
    });
    // The same step as ctx.decide('grade', { provider: 'jev', ... }), plus meta.roster 'Grader'.
    const grade = await ctx.roster.Grader.decide('grade', {
      state: { ticket: input.ticket, reply },
      questions: { grounded, resolved }, // one request and one durable step
    });
    const passed = grade.grounded.noul >= 0.9 && grade.resolved.noul >= 0.9;
    return { outcome: passed ? 'sent' : 'needs-review', reply };
  },
});
```

Save the matching `decide-then-act.fixtures.json` alongside the workflow. It answers the agent call
under `calls` and both decisions under `decisions`, so the rehearsal needs no host or token:

<!-- skills-check: example pattern-decide-then-act-fixtures -->

```json
{
  "version": 1,
  "calls": [{ "step": "reply", "text": "Reset your password from Settings, then sign in again." }],
  "decisions": {
    "triage": {
      "answers": {
        "route": {
          "choice": "answer",
          "probabilities": { "answer": 0.85, "escalate": 0.15 },
          "confidence": 0.85
        }
      },
      "model": "jev-1.13",
      "usage": { "inputTokens": 140, "outputTokens": 9 }
    },
    "grade": {
      "answers": { "grounded": { "noul": 0.97 }, "resolved": { "noul": 0.95 } },
      "model": "jev-1.13",
      "usage": { "inputTokens": 195, "outputTokens": 8 }
    }
  }
}
```

```sh
node "$QC_CHECKOUT/bin/run.js" workflow execute "$QC_CHECKOUT/examples/patterns/decide-then-act.workflow.ts" \
  --run-id desk --state-dir "$QC_RUNS" --input '{"ticket":"I forgot my password."}' \
  --harness "fixture:$QC_CHECKOUT/examples/patterns/decide-then-act.fixtures.json" --json
node "$QC_CHECKOUT/bin/run.js" workflow inspect desk --state-dir "$QC_RUNS"
```

`inspect` lists `triage` and `grade` with the provider, requested and served models, each answer and
its confidence. Change the triage entry's `confidence` below 0.7 to rehearse the escalation branch.
For a live run, set `TYPESAFE_API_KEY` and pass
`--harness-config '{"decisions":{"jev":{"baseUrl":"https://..."}}}'`; a resume reuses completed
decisions without a request. See [decision providers](decisions.md).

## Human review

**Rule:** create a plan once, bind approval to its revision and content, and continue the same run.
The `ask`/`approve` effect saves the question and suspends only after active siblings finish. The
[operator loop](operating-runs.md#answer-a-suspended-run) delivers a schema-valid human answer and
resumes without changing input. This replaces returning a plan and starting another run with
`apply:true`, which could regenerate a different plan. No application or file edits happen in this
small recipe; an applying workflow must use the same saved `plan` after the approval branch.
`std.text.clip` keeps `details` under its 16 KiB limit and ends a shortened text with `… (clipped)`,
so the reader sees that something is missing; `subject` still holds the whole plan. For a value that
is not text, put `std.data.digest(value)` in `subject` and check it again before acting.

<!-- skills-check: example pattern-human-review -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import * as std from '../../src/std/index.js';

export default defineWorkflow({
  name: 'human-review',
  version: '1',
  input: z.object({ task: z.string(), revision: z.string() }),
  output: z.object({ approved: z.boolean(), plan: z.string() }),
  async run(ctx, input) {
    const plan = await ctx.codex.value('plan', {
      prompt: `Propose a short plan for ${input.task}; do not edit files.`,
    });
    const decision = await ctx.approve(ctx.id('approve', input.revision), {
      prompt: 'Accept this plan?',
      title: 'Plan review',
      details: std.text.clip(plan, 16_000),
      subject: { revision: input.revision, plan },
      audience: 'human',
    });
    return { approved: decision.approved, plan };
  },
});
```

**Cost:** one read-only planning call, one human decision, and zero repeated calls on compatible
resume. The fixture suspends, supplies an answer, fails the workflow tail, and proves that both plan
and decision replay. Await context operations: raw timers or detached I/O are invisible to
quiescence. Suspension does not enter `catch` or execute body `finally` blocks. An abandoned
question becomes `withdrawn` when the body completes; normal failures retain waiting questions.

## Let the agent ask

**Rule:** when a task can lack a decision that only a person can make, give the agent a schema with
two branches, an answer and a question, and pass the question to `ctx.ask`. The step is complete
either way, so its work is saved while the run waits, and no session stays open. The next step is a
new session that knows only its prompt: ask for the findings together with the question, and send
them on with the answer. Bound the number of questions. `ctx.ask` takes one line of at most 1024
characters as its `prompt`; the schema says so, and the agent corrects a longer one in its session.
A task that cannot be done is not a question: the agent
[declines](agent-calls.md#answers-checked-in-the-session) it, which fails the step.

<!-- skills-check: example pattern-agent-question -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import * as std from '../../src/std/index.js';
import { readerRoster } from './roster.js';

const line = z.string().regex(/^(?=.*\S).{1,1024}$/u, 'must be one line, at most 1024 long');
const Plan = z.object({ kind: z.literal('plan'), steps: z.array(z.string()) });
const Question = z.object({ kind: z.literal('question'), question: line, findings: z.string() });
const Reply = z.discriminatedUnion('kind', [Plan, Question]);

export default defineWorkflow({
  name: 'agent-question',
  version: '1',
  roster: readerRoster,
  input: z.object({ task: z.string(), questions: z.int().min(0).max(10) }),
  output: Plan,
  async run(ctx, { task, questions }) {
    let prompt = `Plan this change: ${task}\nIf only the owner can decide something, ask.`;
    for (let asked = 0; ; asked++) {
      const reply = await ctx.roster.Reader.value(ctx.id('plan', asked), { prompt, schema: Reply });
      if (reply.kind === 'plan') return reply;
      const { question, findings } = reply;
      if (asked === questions) throw new Error(`Still open: ${question}`);
      const details = std.text.clip(findings, 16_000);
      const ask = { prompt: question, details, schema: z.string().min(1) };
      const answer = await ctx.ask(ctx.id('question', asked), ask);
      prompt += `\n\n${findings}\nQuestion: ${question}\nAnswer: ${answer}`;
    }
  },
});
```

**Cost:** one read-only planning call for each question and one for the plan. A resume after the
answer repeats none of them. Claude Code needs an object at the root of a schema for
`answerBy: 'native'`, so this recipe needs the report tool there, which is the default.

## Commands and test verdicts

Run a trusted argv directly and branch on its actual exit code. With `onError: 'return'`, a failed
exit, signal or timeout becomes a settled result that replays on resume and keeps the exit code and
the start and end of each output stream; cancellation still rejects. `error.started` is false when
the command never ran, such as a misspelled executable or a missing directory: report that as not
run, because it says nothing about the code under test. A timeout or a signal did run, so it is red.
Do not `try/catch` instead: resume reruns a caught command. These commands have operator privileges.
Agent-proposed commands need approval bound to their saved plan before this call.

<!-- skills-check: example pattern-command-verdict -->

```ts
import { defineWorkflow, z } from '../../src/index.js';

export default defineWorkflow({
  name: 'command-verdict',
  version: '1',
  input: z.object({ argv: z.tuple([z.string().min(1)], z.string()) }),
  output: z.object({
    verdict: z.enum(['green', 'red', 'not-run']),
    code: z.number().nullable(),
  }),
  async run(ctx, input) {
    const result = await ctx.exec('prove', input.argv, { onError: 'return' });
    if (result.ok) return { verdict: 'green', code: result.value.code };
    if (result.error.started === false) return { verdict: 'not-run', code: null };
    return { verdict: 'red', code: result.error.code ?? null };
  },
});
```

## File snapshots and publication

Snapshot existing text, change it in code, and publish with an optimistic baseline guard. The write
receipt stores hashes, not content. Replaying the snapshot uses saved bytes. Concurrent unrelated
writers still need isolation/coordination.

<!-- skills-check: example pattern-file-update -->

```ts
import { defineWorkflow, z } from '../../src/index.js';

export default defineWorkflow({
  name: 'file-update',
  version: '1',
  input: z.object({ file: z.string(), prefix: z.string() }),
  output: z.object({ path: z.string(), sha256: z.string() }),
  async run(ctx, input) {
    const before = await ctx.readFile('snapshot', input.file);
    return ctx.writeFile('publish', input.file, input.prefix + before.content, {
      ifMatch: before.sha256,
    });
  },
});
```

## Hash guard for mutation

Preserve a regular UTF-8 file in a Git repository, including uncommitted CRLF bytes. Code restores
after one journaled body outcome. The body success or ordinary failure is terminal for this guard
ID; resume can retry a failed restore without rerunning it. Hard kill/cancellation is not rollback
or restore-before-body-retry. The caller supplies a trusted command; no agent calls are needed.

<!-- skills-check: example pattern-guard-mutation -->

```ts
import { defineWorkflow, guardFile, z } from '../../src/index.js';

export default defineWorkflow({
  name: 'guard-mutation',
  version: '1',
  input: z.object({ file: z.string(), argv: z.tuple([z.string().min(1)], z.string()) }),
  output: z.number().nullable(),
  async run(ctx, input) {
    return guardFile(
      ctx,
      'mutation',
      input.file,
      async () => {
        const result = await ctx.exec('test', input.argv, { onError: 'return' });
        return result.ok ? result.value.code : (result.error.code ?? null);
      },
      { version: JSON.stringify(input.argv) },
    );
  },
});
```

## GitHub snapshots through gh

`quiet-choir/github` (imported from `quiet-choir/github` outside this checkout) reads GitHub through
the installed `gh` and its authentication. Each read is one `ctx.exec.json` over `gh api` argv,
returns a typed result, and throws `IncompleteCollectionError` instead of a silently truncated list;
`HOST/OWNER/REPO` adds `--hostname`. A completed read replays forever under its ID, so key reads
that must observe new state by round or head SHA, and make IDs in a loop unique per iteration. Code
scanning that is not set up returns `status: 'unavailable'`; every other `gh` failure rejects and
reruns on resume. This is a read example, not a GitHub write authorization. Environment credentials
remain inherited; do not put tokens in argv. See [GitHub reads](github.md).

<!-- skills-check: example pattern-github-snapshot -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import { github } from '../../src/integrations/github.js';

const text = z.string();
const summary = z.object({ head: text, ci: text, scanning: text, issue: text.nullable() });
export default defineWorkflow({
  name: 'github-snapshot',
  version: '2',
  input: z.object({ repo: text, pr: z.int().positive() }),
  output: summary.extend({ unresolved: z.int(), stacked: z.array(z.int()) }),
  async run(ctx, { repo, pr: number }) {
    const gh = github(ctx, { repo });
    const { nameWithOwner } = await gh.repo.info('repo');
    const pr = await gh.pr.view(ctx.id('pr', number), { number });
    // Keyed by head SHA: after a push, a new run reads fresh state under fresh IDs.
    const at = (read: string) => ctx.id(read, number, pr.headRefOid);
    const threads = await gh.pr.reviewThreads(at('threads'), { number });
    const ref = `refs/pull/${String(number)}/merge`;
    const scan = await gh.codeScanning.alerts(at('alerts'), { ref });
    // Only this repository's closing issue; another needs its own github(ctx, { repo }).
    const linked = pr.closingIssues.find((issue) => issue.repository === nameWithOwner);
    const view = (n: number) => gh.issue.view(ctx.id('issue', n), { number: n, comments: true });
    const issue = linked ? (await view(linked.number)).title : null;
    const stacked = await gh.pr.list(at('stacked'), { base: pr.headRefName });
    const unresolved = threads.filter((thread) => !thread.isResolved).length;
    const scanning = `${scan.status}: ${String(scan.alerts.length)} alerts`;
    const [head, ci] = [pr.headRefOid, pr.checks.state];
    return { head, ci, scanning, issue, unresolved, stacked: stacked.map((row) => row.number) };
  },
});
```

Full [command/file contracts](commands-files.md) cover caps, identity, process ownership, and
rehearsal.

## CI-gated fix loop

**Rule:** key each CI wait and each fix by the head SHA, and take the next head from Git, never from
a model. `gh.waitChecks` from `quiet-choir/github` is one `ctx.poll` pinned to `sha`: it reads the
pull request's head and check rollup on every check and never reports `success` for another commit.
Under `ctx.id('ci', sha)` a resume replays that head's verdict without reading GitHub, and a pushed
fix waits under a new ID. The fix agent only edits, with the `Editor` entry; one durable `ctx.exec`
commits the tracked changes and pushes, with their output (hooks included) sent to stderr, and
prints `git rev-parse HEAD`, so stdout holds only the next SHA and it is checkpointed command
output. When the agent changed nothing, the head does not move and the recipe returns `stuck`:
waiting again would reuse the wait's ID, which fails the run as a duplicate. `staleGraceMs` covers
GitHub reporting the previous head for a while after a push. Within that window, a head that `sha`
descends from keeps the wait waiting instead of ending it as `head-moved`.

Launch it from a checkout of the pull request's head branch with an upstream (under
`--require-grants`, with `--grant write`). `git diff --quiet` sees tracked files only, so a fix that
adds a file needs a different commit command. `rounds` bounds the fixes. Every other status returns
as data: `success`; `no-checks` (reported only after a 5-minute grace); `head-moved` (someone else
pushed, so start a new run for the new head); `closed`; `timeout` (one hour after the wait first
opened); `failure` once the rounds are spent; and `stuck`.

<!-- skills-check: example pattern-ci-gate -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import { github } from '../../src/integrations/github.js';
import { editorRoster } from './roster.js';

const verdict = z.enum(['success', 'failure', 'no-checks', 'head-moved', 'closed', 'timeout']);
const push =
  "((git diff --quiet || git commit -qam 'Fix CI') && git push) >&2 && git rev-parse HEAD";
export default defineWorkflow({
  name: 'ci-gate',
  version: '1',
  roster: editorRoster,
  input: z.object({ repo: z.string(), pr: z.int().positive(), rounds: z.int().min(0).max(5) }),
  output: z.object({ status: verdict.or(z.literal('stuck')), sha: z.string(), fixes: z.int() }),
  async run(ctx, { repo, pr, rounds }) {
    const gh = github(ctx, { repo });
    let sha = (await gh.pr.view('head', { number: pr })).headRefOid;
    for (let fixes = 0; ; fixes++) {
      // Keyed by head SHA: a resume replays this verdict, and a pushed fix waits under a new ID.
      const bound = { pr, sha, timeoutMs: 3_600_000, staleGraceMs: 120_000 };
      const ci = await gh.waitChecks(ctx.id('ci', sha), bound);
      if (ci.status !== 'failure' || fixes === rounds) return { status: ci.status, sha, fixes };
      const failed = ci.failed.map((check) => check.name).join(', ');
      const prompt = `CI failed on ${sha}: ${failed}. Fix the cause. Do not commit.`;
      await ctx.roster.Editor.text(ctx.id('fix', sha), { prompt });
      const pushed = await ctx.exec(ctx.id('push', sha), { shell: push }, { overflow: 'fail' });
      if (pushed.stdout.trim() === sha) return { status: 'stuck', sha, fixes: fixes + 1 };
      sha = pushed.stdout.trim();
    }
  },
});
```

**Cost:** one head read, one wait record per head however many checks it makes, and one agent call
and one command per fix round. A pending check suspends the run (exit 75) when the next check is
more than a second away (30 seconds at first); `workflow tick` resumes it when due, and
`--wait-mode block` keeps the process waiting instead. The agent sees only the failed check names;
give it more by reading the logs in a step first. To also wait for review bots and merge at the
gated head, add `gh.waitReview` with `codexReviewer()` and `codeqlReviewer()`, then `gh.pr.merge`;
the [bundled `quiet-choir/github` summary](extensions.md#service-helper-pattern) covers their
arguments. The bundled [gate](github.md#gate-example) and [land](github.md#land-example) examples
show them in full.

## Ticket loop

**Rule:** run one ticket per run, with the deterministic run ID `ticket-N`, and drive the loop from
outside. The run reads the epic snapshot under `before` and checks that `nextTicket` still picks
this ticket. If not, it returns `skipped` with the current pick and makes no agent call: someone
else moved the epic. A `skipped` return still completes the run and saves it under `ticket-N`, so
resuming it replays the same skip. Otherwise it reads the issue with every comment, makes one
`Editor` call, closes the issue and returns the next pick from an `after` snapshot. `gh.issue.close`
is check-then-act: a resume after a crash finds the issue closed and does not write again. Each ID
occurs once per run, so literal IDs are safe. The recipe keeps only the loop's shape. A real ticket
opens and lands a pull request between the implement call and the close, with the
[CI-gated fix loop](#ci-gated-fix-loop) and `gh.pr.create` and `gh.pr.merge`; when GitHub closes the
issue on merge, `close` returns `acted: false`. Here `nextTicket` gets no `outside` states, so an
item that depends on an issue outside the epic counts as waiting. The
[bundled `quiet-choir/github` summary](extensions.md#service-helper-pattern) says how to pass
`outside`, and the repository's
[next-ticket.workflow.ts](https://github.com/plx/quiet-choir/blob/main/examples/patterns/next-ticket.workflow.ts)
reads those states first. The recipes here and that example read the snapshot alone, which never
offers a ticket that only the epic's checklist names. For an epic with such tickets, also
[read them and put them in](github.md#checklist-tickets-that-are-not-sub-issues) before each
`nextTicket` call.

<!-- skills-check: example pattern-ticket-loop -->

```ts
import { defineWorkflow, z } from '../../src/index.js';
import { github, nextTicket } from '../../src/integrations/github.js';
import { editorRoster } from './roster.js';

export default defineWorkflow({
  name: 'ticket-loop',
  version: '1',
  roster: editorRoster,
  input: z.object({ repo: z.string(), epic: z.int().positive(), ticket: z.int().positive() }),
  output: z.object({ status: z.enum(['closed', 'skipped']), next: z.int().nullable() }),
  async run(ctx, { repo, epic, ticket }) {
    const gh = github(ctx, { repo });
    // One run per ticket (run ID ticket-N): each snapshot ID occurs once in the run.
    // A skip completes this run ID, so the driver removes the saved run to retry the ticket.
    const pick = async (id: string) =>
      nextTicket(await gh.epic.snapshot(id, { number: epic })).pick?.number ?? null;
    const before = await pick('before');
    if (before !== ticket) return { status: 'skipped', next: before };
    const issue = await gh.issue.view('issue', { number: ticket, comments: true });
    const thread = issue.comments.map((comment) => comment.body).join('\n\n---\n\n');
    await ctx.roster.Editor.text('implement', {
      prompt: `Implement #${String(ticket)}: ${issue.title}\n\n${issue.body}\n\n${thread}`,
    });
    // A real loop opens and lands a pull request here; close is check-then-act.
    await gh.issue.close('close', { number: ticket });
    return { status: 'closed', next: await pick('after') };
  },
});
```

Drive it from a shell. Set `QC_REPO`, `QC_EPIC` and `QC_TICKET` (the epic's current pick) as well as
the paths above. Give each repository and epic its own `$QC_RUNS`: a run ID allows only letters,
digits, `_` and `-`, so `ticket-N` cannot name the repository, and a resume reuses the saved input.
The driver first creates a missing `$QC_RUNS` owner-only, so the output redirection always opens
inside an existing directory. It records the repository and epic in `$QC_RUNS/scope` and exits with
status 1, before any workflow command, when that file names another epic, rather than resume that
epic's `ticket-N` records. Each pass inspects `ticket-$n` first. A run saved as completed with
output status `skipped` made no agent call and changed nothing, so the driver removes it with
[`workflow rm`](operating-runs.md#remove-a-run) and starts the ticket again, rather than replay the
stale skip. Any other saved run is resumed, so a rerun after an interruption continues where it
stopped, and a missing one is started. (Starting under a new run ID such as `ticket-N-2` is the
manual alternative, which this driver does not follow.) The driver follows `next` from the last JSON
line. The loop stops at `null` and at a skipped ticket, and exits with a run's nonzero status: 75 is
a suspended run, so run `workflow tick` when it is due and then this loop again; 1 is a failure to
fix before rerunning the loop, which resumes it. It also stops with status 1 when `next` names a
ticket this pass already ran: the `after` snapshot still names the ticket it just closed, or an
earlier ticket was reopened. Resuming that ticket's completed run would replay its saved `next` and
go round in a cycle. Wait until GitHub shows the close, then rerun with `QC_TICKET` set to the
epic's current pick. A reopened ticket whose run completed has a record that would replay the same
`next` again: remove that run with `workflow rm ticket-N`, then rerun with `QC_TICKET` set to the
epic's current pick.

<!-- skills-check: example ticket-driver -->

```sh
cd "$QC_TARGET" || exit 1
(umask 077 && mkdir -p "$QC_RUNS") || exit 1
scope="$QC_REPO#$QC_EPIC"
[ -f "$QC_RUNS/scope" ] || printf '%s\n' "$scope" >"$QC_RUNS/scope"
if [ "$(cat "$QC_RUNS/scope")" != "$scope" ]; then
  echo "$QC_RUNS holds runs for $(cat "$QC_RUNS/scope"); use a separate state directory per epic." >&2
  exit 1
fi
qc() { node "$QC_CHECKOUT/bin/run.js" workflow "$@" --state-dir "$QC_RUNS" --json; }
n=$QC_TICKET
seen=' '
while [ "$n" != null ]; do
  seen="$seen$n "
  out="$QC_RUNS/ticket-$n.out"
  saved=$(qc inspect "ticket-$n" 2>/dev/null | jq -r 'select(.status) | .status + "/" + (.output.status // "")')
  if [ "$saved" = completed/skipped ]; then
    qc rm "ticket-$n" >/dev/null || exit
    saved=
  fi
  if [ -n "$saved" ]; then
    qc resume "ticket-$n" >"$out"
  else
    qc execute "$QC_WORKFLOW" --run-id "ticket-$n" \
      --input "{\"repo\":\"$QC_REPO\",\"epic\":$QC_EPIC,\"ticket\":$n}" >"$out"
  fi || exit
  [ "$(tail -n 1 "$out" | jq -r .output.status)" = closed ] || break
  next=$(tail -n 1 "$out" | jq -r .output.next)
  case "$seen" in *" $next "*)
    echo "The epic points back to #$next, which this pass already ran: GitHub has not shown a close yet, or a ticket was reopened." >&2
    exit 1
    ;;
  esac
  n=$next
done
```

The alternative is one long run that loops inside the workflow, with a round-keyed snapshot and a
typed child per ticket:

```ts
import { defineRoster, defineWorkflow, z } from 'quiet-choir';
import { github, nextTicket } from 'quiet-choir/github';

const roster = defineRoster({
  Editor: {
    harness: 'claude',
    tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
    maxTurns: 40,
    maxBudgetUsd: 5,
    timeoutMs: 1_800_000,
  },
});
const ticket = defineWorkflow({
  name: 'ticket',
  version: '1',
  roster,
  input: z.object({ number: z.int().positive() }),
  output: z.string(),
  run: (ctx, { number }) =>
    ctx.roster.Editor.value('implement', { prompt: `Implement #${String(number)}.` }),
});

export default defineWorkflow({
  name: 'epic-burndown',
  version: '1',
  roster,
  input: z.object({ repo: z.string(), epic: z.int().positive(), rounds: z.int().positive() }),
  output: z.array(z.int()),
  async run(ctx, { repo, epic, rounds }) {
    const gh = github(ctx, { repo });
    const closed: number[] = [];
    for (let round = 0; round < rounds; round++) {
      // Keyed by round: each round reads fresh epic state, and a resume replays every round.
      const snapshot = await gh.epic.snapshot(ctx.id('epic', round), { number: epic });
      const { pick } = nextTicket(snapshot);
      // A lagging snapshot can still name the ticket this run just closed.
      if (!pick || closed.includes(pick.number)) break;
      await ctx.workflow(ctx.id('ticket', round, pick.number), ticket, { number: pick.number });
      await gh.issue.close(ctx.id('close', round, pick.number), { number: pick.number });
      closed.push(pick.number);
    }
    return closed;
  },
});
```

The loop stops on a repeat, as the shell driver does: a snapshot that still lists the ticket it just
closed ends the run before another child starts. Resume or restart the run once GitHub shows the
close.

It works, but every resume replays the whole body, so the record and its execution diagnostics grow
with every ticket and there is no history compaction. `workflow list` and `inspect` then show one
run, not a status per ticket. Prefer one run per ticket.

## Traps

The original prototype made several of these fail only during replay. Current guards and APIs catch
or support more cases; the table describes the current runtime, not the old failure modes.
[Inspection](inspection.md#match-a-symptom-to-its-next-action) covers exact error templates. Rows
marked with a rule code are also reported before the run by the [durability lint](#durability-lint).

| Tempting code                                                                               | Current consequence                                                                                                               | Use instead                                                                                                                                                         |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Catch a throwing durable call, then select a fallback or sentinel                           | The failed call can heal on resume and change a completed branch/input                                                            | [Latch](#latch-an-outcome) with `onError:'return'`, or fail and resume                                                                                              |
| Retry by incrementing IDs (`ask/0`, `ask/1`)                                                | An earlier call can heal and bypass later recorded effects                                                                        | Same-ID `retry` as in [latch](#latch-an-outcome)                                                                                                                    |
| Catch a map and assume its failure is a durable quorum decision                             | Catching no longer poisons the whole run, but replay can change an unjournaled decision                                           | [Tolerant panel](#failure-tolerant-panel); use [drain](#cross-harness-fan-outfan-in) for retryable failure                                                          |
| Race durable calls with `Promise.race` ([QC004](#qc004))                                    | Replay completion order can choose another branch; losing effects still need ownership/draining                                   | [Use one wait](#polling-and-deadlines) for readiness/deadlines, or an agent `timeoutMs` with `onError:'return'` for timeout decisions; do not race durable branches |
| Compute a sleep duration/deadline from a live body `Date.now()` ([QC002](#qc002))           | A later execution changes its dependency/identity                                                                                 | [Recorded clock and polling](#polling-and-deadlines)                                                                                                                |
| Read time/env/files/git diff in the body and place them in prompts ([QC002](#qc002))        | Replay sees changed inputs despite unchanged workflow input                                                                       | Record the read in a local step, as in [polling](#polling-and-deadlines), then build prompts from saved values                                                      |
| Supply undefined data indiscriminately                                                      | Undefined object members are omitted; roots, array elements/holes, classes, and non-JSON values still fail                        | [Small JSON extraction](#work-then-extract); filter arrays or use null deliberately                                                                                 |
| Use unrepresentable schemas (`z.void`, `z.undefined`, dates/bigints/transforms)             | Call-time JSON Schema conversion can fail even after top-level `validate`                                                         | [Work, then extract](#work-then-extract) with JSON shapes and string dates; [rehearse](#rehearse-for-free) the reached path                                         |
| Ban `.optional()` fields for Codex, or assume native strict mode accepts them unchanged     | Reports and native compat take optionals/arrays/records; native strict mode has narrower wire rules                               | The [flat extraction schema](#work-then-extract) and [current Codex schema rules](codex.md#structured-output-and-protocol)                                          |
| Return a wider type than the schema                                                         | Schema-first typing now rejects wider callbacks before import; local validation still matters                                     | [Typed extraction](#work-then-extract) and [rehearsal](#rehearse-for-free); use the actual output schema, not casts                                                 |
| Start `void` chains or ignore a durable promise ([QC001](#qc001))                           | Owned operations drain, ignored failures reject, and new operations after closure are refused; unowned async chains remain unsafe | Await each stage as in the [per-item pipeline](#per-item-pipeline)                                                                                                  |
| Call `ctx.step`/`ctx.exec` inside a step `run` or a poll `observe`/`done` ([QC003](#qc003)) | The runtime rejects the nested durable call when the callback runs, after earlier effects already ran                             | The callback's own `context.exec`/`context.exec.json`, or move the call into the workflow body                                                                      |
| Reuse a literal effect ID or prefix, or put one in a loop ([QC005](#qc005))                 | `Duplicate step ID` at the second use                                                                                             | Unique IDs, `ctx.id(...)` per item, `ctx.within`/`ctx.scope`, or a named `ctx.map` as in the [per-item pipeline](#per-item-pipeline)                                |
| Put `result.stdout` of a plain command straight into a prompt ([QC007](#qc007))             | A stream longer than its cap is an object, so the prompt says `[object Object]`                                                   | `overflow: 'fail'` for the whole text, or [`std.text.excerpt`](commands-files.md) to show the gap                                                                   |
| Raise limits by changing completed semantic inputs/model/tool grants                        | Limits/retry are now policy; semantic changes still invalidate terminal identity                                                  | Keep the [bounded loop](#bounded-reviewrevise), raise authorized sticky limits, and use [fork reuse](#salvage-an-old-run) for semantic edits                        |
| Run parallel editing calls in one checkout                                                  | Filesystem edits race and checkpoints cannot roll them back                                                                       | [Worktree per item](#worktree-per-item), with explicit ownership and grants                                                                                         |
| Verify one merge, then merge the same changes again into the checkout                       | A commit made in between lands under a tree that no check ran on                                                                  | [Publish exactly what was verified](worktrees.md#publish-exactly-what-was-verified) with `from`                                                                     |

For a tail-only code fix, first inspect what completed, then use explicit code acceptance or a fork.
A new ID alone repays agent calls; it does not imply salvage. Never treat paid effects as rolled
back because a checkpoint or schema validation failed.

### Durability lint

`workflow validate` runs a static lint after a clean type check and fails with exit 4
(`load.typecheck`) on any finding. `execute`, `resume`, `answer --resume`, `tick`, `check-resume`
and the runner behind `start` (in its log) print the same findings as warnings and continue;
`list-defs` lists such definitions and warns when it validates them. Each finding is
`path:line:col - error QCnnn: message` on stderr, or a
`{rule, category, file, line, column, message}` entry in the JSON `diagnostics`. Receivers are
resolved by type, so a renamed context parameter is still checked and an unrelated object with a
`step` method is not.

#### QC001

An effect, `ctx.scope` or `ctx.phase(title, body)` promise that is discarded: `void`ed or left as a
statement, also through `.then`/`.catch`/`.finally`. The runtime drains it and fails the run if it
rejects, but the workflow never sees its result. Await it, or collect it in `Promise.all`.

#### QC002

`Date.now()`, an argument-less `new Date()` or `Date()`, `Math.random()`, `performance.now()`,
`crypto.randomUUID()`, `process.env` or an `fs` `*Sync` call in the workflow body, outside a step
`run`, a poll `observe`/`done` and a poll `onError` callback. A callback passed by name (`{ run }`,
`run: readClock`) counts as one when it is a same-file `const` arrow or function expression, or a
function declaration, and the file uses it only as such a callback (apart from a direct recursive
call in the function's own body, not in a nested function). Use `ctx.now`, `ctx.readFile`,
`ctx.exec` or a `ctx.step`, or pass the value as workflow input.

#### QC003

A durable call (`ctx.step`, `ctx.exec`, an agent call and the other effects) inside a step `run`, a
poll `observe`/`done` or a poll `onError` callback: written in it, in a same-file function passed to
it by name, or in a same-file helper it calls directly by name (`helper(ctx)`), through any chain of
such calls (generator helpers are not followed). The message then names the entry point, such as
`(reached through record() from line 21)`. Use the callback's `context.exec`, or move the call into
the body.

#### QC004

`Promise.race` or `Promise.any` over durable calls, directly or through a variable or an array built
from them. Use one [`ctx.wait`](#polling-and-deadlines) for a durable choice.

#### QC005

A literal effect ID (a string or plain template literal) used twice in one ID namespace, or inside a
loop of it: `for`, `while`, `do`, an array callback (`map`, `forEach`, `reduce`, `sort`, ...), or
`Array.from` with a mapper. The receiver is the context (`ctx`, `ctx.exec`, `ctx.exec.json`), an
agent of it (`ctx.roster.Name`, `ctx.claude`, `ctx.codex`, `ctx.agent(name)`, or `.bind(...)` on
one), or a `ctx.within('a')` view. A view or agent may be held in a `const`, or in a `let` or `var`
that is never assigned again. An agent uses the namespace of its context, so `ctx.roster.Name` and
`ctx.claude` share IDs. The namespace is the literal prefix path, as the runtime builds it:
`ctx.scope('a', ...)` and `ctx.within('a')` both give `a/`, so `a/x` and `b/x` are distinct while
two `ctx.scope('s', ...)` blocks share `s/`. The workflow function, a named-map mapper, a child
workflow and a non-literal prefix (`ctx.within(ctx.id('item', item))`) each start a separate
namespace. So does a function in the body that can run under another prefix, such as one passed by
name (`ctx.scope('plan', plan)`), stored in an object or given to a function of your own; a function
that the body also calls directly by name shares the body's namespace. A view keeps its own path,
except inside a scope or named map launched through it, where it uses that callback's path; root
calls in a view's `phase` body use the view's path. A literal `ctx.scope('x', ...)` or
`ctx.within('x')` created inside a loop is reported at the prefix when a literal-ID effect runs
under it. Reuse in different branches of one `if`/`else`, `?:` or `switch`, or in an `if` branch
that ends in `return`/`throw` versus code after it in the same function, is not reported; a `return`
inside a nested function or scope callback does not count. Use `ctx.id(...)` for the ID or the
prefix, or a named map. Views and agents that are reassigned, destructured or passed to a helper are
not checked. A function with a context parameter of its own is checked only for that context, and
not at all when it has two.

#### QC007

A captured `stdout` or `stderr` in a template literal, or joined to a string with `+` or `+=`, when
its type still includes `OutputExcerpt`: a stream longer than its cap would become `[object Object]`
there. Pass `overflow: 'fail'` to the command to get the whole output or a failure, or render the
stream with `std.text.excerpt(...)`, which shows the gap. A stream narrowed with
`typeof stdout === 'string'` is not reported; a check of `truncated` does not narrow it. The rule
also covers `context.exec` in a callback and helpers that take a `CapturedOutput`. It does not cover
`String(stdout)`, `join` or a tagged template. There is no QC006: that rule was retired.

#### Suppress a finding

Put `// quiet-choir-ignore QC002 <reason>` (several rules: `QC002, QC005`) on its own line directly
before the reported line. It silences only the listed rules for findings that start on the next
line. The engine accepts a missing reason; this repository's `npm run durability:check` requires
one.

#### Limitations

The lint is lexical and per function, and resolves callbacks only within one file. It follows a
callback passed by name and direct calls by name from a callback to same-file `const` functions and
function declarations, but not imports, `let`/`var`, parameters, destructuring, method calls or
callbacks passed on (`items.map(helper)`), and an options object stored in an untyped variable is
not a callback zone. A `Date.now()` in a helper that only callbacks call is still reported where the
helper is written; move it into the callback or suppress it. It does not check reads through
`fs/promises` and `child_process`. Runtime guards still catch duplicate IDs and nested effects when
they execute.

## Workflow Lab acceptance recipes

[Batch 02](https://github.com/plx/quiet-choir/tree/main/comparisons/batches/02-idiomatic-ports)
expands these small recipes into six strict workflows using the same pinned upstream originals as
Batch 01. Its ports, notes, generated verification and paired F1–F5 matrix are maintained together.
The verifier uses inert agent replies with real temporary Git repositories, commands and SIGKILLs.
It measures replay and filesystem contracts, not agent quality or real billing savings.

| Port                     | Recipe demonstrated                                                                          | Fixture evidence                                                                                     |
| ------------------------ | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `release-notes`          | Pin a Git manifest, constrain per-slice vocabularies, compute coverage and write exact bytes | Manifest equals Git; all calls are read-only; interrupted publication reuses completed calls         |
| `project-bootstrap`      | Approve a canonical saved plan, isolate writers, verify with command exits                   | Setter prompts match the approved plan; digests match; exit 7 prevents checkout publication          |
| `test-gap-filler`        | Keep a durable pristine snapshot and reconcile an interrupted mutation before retry          | Actual SIGKILL during a test, identity-checked orphan cleanup, byte-identical restoration            |
| `incident-investigation` | Use a Codex reader roster entry and independently check repository status                    | A deliberately dirty collector fails the run                                                         |
| `sdlc-orchestrator`      | Compose typed children and bind human redo answers to one stage                              | One run ID, saved child frames, stage-local answer, CLI exit 75 and inbox resume                     |
| `bug-hunt`               | Settle panels, retain missing votes and apply sticky admission gates                         | Failed skeptics stay undecided without another call; failed finders are never dry; higher-cap resume |

Digest a plan with `std.data.digest`, never over `JSON.stringify` output: the
[key order of a value](durability.md#key-order) depends on how it reached the body. The mutation
worker heals only pristine bytes or its own exact mutant; it refuses unknown external edits. A
`finally` block alone cannot recover from SIGKILL, and `guardFile` does not promise
restore-before-retry. Code and subprocesses still run with operator privileges.

When changing one of these primitives, update the corresponding Batch 02 port and fault row in the
same PR. The focused mutation port requires the caller to select a target and command; the compact
lifecycle children differ from the original specialist conductors. Their smaller call counts are not
evidence of equivalent work or model quality. See the per-port notes before copying a pattern.
