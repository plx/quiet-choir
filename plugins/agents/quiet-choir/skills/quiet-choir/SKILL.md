---
name: quiet-choir
description: >-
  Author, run, monitor, and recover quiet-choir TypeScript workflows, including cross-project
  execution, Claude/Codex options, checkpoint inspection, and custom harness integration. Use for
  this local durable workflow engine; in Claude, also compare it with native Workflow.
---

# quiet-choir

## Run a first workflow against a project

The **directory you launch the CLI from is the run's working directory** and the default working
directory for agent calls. Relative workflow, state, and call paths resolve from it. Resume from
that same directory. `npm run cli` changes to the runtime checkout; use the absolute launcher below
for another project. Workflow paths are realpath-normalized, so equivalent path spellings work.

Installing this skill supplies documentation, not the runtime or harness binaries. Locate the user's
quiet-choir checkout; the plugin cache is not a workflow workspace. For initial build and imports,
see [setup](references/setup-and-cli.md#run-against-another-project).

Set `QC_CHECKOUT`, `QC_TARGET`, `QC_WORKFLOW`, and `QC_RUNS` to absolute paths: a built runtime
checkout, the target project, a trusted workflow file, and a state directory **outside the target
worktree**. Start with the local-only workflow below, which accepts `{}` and makes no paid calls.
Use a fresh run ID for each run; retain these paths for inspection and recovery. `workflow start`
runs the workflow in the background and returns once its record exists, so the `inspect` after it
reads the run; a failure before that (such as a type error) is reported by `start` itself. The
runner's result document and log go to `$QC_RUNS/first/launch/`, owner-only, and can hold plaintext
workflow output. `start` creates a missing `$QC_RUNS` owner-only but does not repair an existing
directory's permissions, so use a new or owner-only one.

<!-- skills-check: example golden-path -->

```sh
cd "$QC_TARGET" || exit 1
node "$QC_CHECKOUT/bin/run.js" workflow validate "$QC_WORKFLOW" --json || exit 1
node "$QC_CHECKOUT/bin/run.js" workflow start "$QC_WORKFLOW" \
  --run-id first --state-dir "$QC_RUNS" --input '{}' --json || exit 1
node "$QC_CHECKOUT/bin/run.js" workflow inspect first --state-dir "$QC_RUNS" --json --summary
```

Save this as `first.workflow.mts` outside the target worktree; replace its import with the absolute
checkout path. Import `z` from the runtime too; the target need not install Zod.

<!-- skills-check: example first-workflow -->

```ts
import { defineWorkflow, z } from '/absolute/path/to/quiet-choir/dist/index.js';

export default defineWorkflow({
  name: 'first',
  version: '1',
  input: z.object({}),
  output: z.object({ message: z.string() }),
  async run(ctx) {
    return ctx.step('greeting', {
      input: {},
      schema: z.object({ message: z.string() }),
      run: () => ({ message: 'Hello from a durable local step.' }),
    });
  },
});
```

Read [operating a run](references/operating-runs.md) next: inspection's exit 0 means it read a
record, not that the workflow completed. Use saved `status` and ownership to decide whether to wait,
recover, or inspect a failure.

<!-- skills-difference: claude-host -->

<!-- /skills-difference: claude-host -->

## Choose the next task

| Task                                                                                   | Reference                                                      |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Locate/build the runtime, import it into another project, choose CLI flags             | [Setup and CLI](references/setup-and-cli.md)                   |
| Launch in the background, poll, diagnose stalls, recover orphans, remove runs          | [Operating a run](references/operating-runs.md)                |
| Locate a run, classify its state, act on exact errors                                  | [Inspection and triage](references/inspection.md)              |
| Park for readiness, a deadline, or an external signal                                  | [Durable waits and tick](references/waits.md)                  |
| Write loops, fan-out, failure handling, or waits                                       | [Verified patterns and traps](references/patterns.md)          |
| Use a ready-made pattern, role, schema or helper from `quiet-choir/std`                | [Standard library](references/std.md)                          |
| Isolate overlapping writers, share a checkout, integrate pinned changes                | [Worktrees](references/worktrees.md)                           |
| Run durable commands, publish text, or guard a mutation                                | [Commands and files](references/commands-files.md)             |
| Compose typed children, inspect frames, discover definitions by name                   | [Child workflows and discovery](references/child-workflows.md) |
| Define schemas, compose steps, branch, map, and retry                                  | [Workflow authoring](references/workflow-authoring.md)         |
| Control native configuration, environment, and checkout trust                          | [Harness isolation](references/harness-isolation.md)           |
| Declare a roster, bind agents, shared call options, identity, usage, or process limits | [Agent calls](references/agent-calls.md)                       |
| Keep prompts in markdown templates with typed, load-checked parameters                 | [Prompt templates](references/prompts.md)                      |
| Package workflows with a shared roster, prompts and teams; run one with `--workflow`   | [Workflow packages](references/packages.md)                    |
| Route or grade with a decision provider (ctx.decide, roster deciders)                  | [Decision providers](references/decisions.md)                  |
| Observe native activity, inspect transcripts, retain failed response evidence          | [Agent streaming](references/agent-streaming.md)               |
| Inspect spend, understand token categories, stop new work at a run cap                 | [Usage and budgets](references/usage-budgets.md)               |
| Select provider-specific controls or diagnose native protocol failures                 | [Claude](references/claude.md), [Codex](references/codex.md)   |
| Let Codex or Claude Code review commits with its own reviewer                          | [Code review](references/code-review.md)                       |
| Rehearse with fixtures/dry-run before paying                                           | [Rehearsal](references/rehearsal.md)                           |
| Resume after failure, accept code edits, fork completed work                           | [Durability and resumption](references/durability.md)          |
| Read, wait on, or write GitHub through gh; burn down an epic                           | [GitHub](references/github.md)                                 |
| Embed the engine, log responses, implement a harness                                   | [Embedding and extensions](references/extensions.md)           |
| Port a native Workflow script to rosters, prompts and a package                        | [Native ports](references/porting-native-workflows.md)         |

For exit 75, use the
[suspended-run answer loop](references/operating-runs.md#answer-a-suspended-run) or
[tick for due timers/polls](references/waits.md). Route human questions to the human; resume the
same run after delivery.

## Keep the execution contract

- Await durable operations and keep orchestration deterministic. Put nondeterminism and effects in
  `ctx.step`; do not nest durable calls inside its callback. Use stable, unique IDs and scopes.
- Resume with the same run ID, launch directory, state directory, name, version, and input. Omit
  `--input` to reuse saved input; if the schema cannot restore it, supply the original again with
  `execute --resume`. Source/schema edits need explicit acceptance or a fork. An unfinished agent
  step [goes on with its last session](references/agent-calls.md#go-on-with-the-last-session) by
  itself; never resume a native session by hand.
- Rehearse agent work with `--dry-run --json`. Commands are synthesized unless the fixture file has
  exec rules (`workflow fixtures RUN` exports them from a real run) or the command is declared
  `live: true`, which runs it for real: only for read-only commands, such as pinning HEAD.
  Files/local callbacks/imports still run unless a step is explicitly stubbed, and a local step with
  a `worktree` must be. Agent calls and commands with a `worktree` are synthesized (calls marked
  `worktree.synthesized`) with only read-only Git, and a `ctx.worktree` handle is a placeholder
  whose tree never changes; merges are listed under `merges` and fail the real target checks
  (invalid, checked-out or symbolic branch, dirty checkout), and a resume or fork's merge of
  captured commits is previewed in a discarded temporary object store, with real
  `merged`/`conflicts`. Native calls retain native authentication and default to restricted
  configuration; see [harness isolation](references/harness-isolation.md).
- A repository's `quiet-choir.json` can name a command for new checkouts, which needs a person's
  approval. Never approve a project command, or pass it with `--hook`, unless your user has seen it
  and told you to ([the file](references/worktrees.md#the-repositorys-quiet-choirjson)).
- Effects are at least once. Pass `idempotencyKey` to systems that support deduplication; native
  CLIs do not deduplicate edits with it. Checkpoints cannot undo mutations.
- This private 0.0.0 engine executes trusted TypeScript locally. Harness permission flags do not
  sandbox workflow code; there is no service or scheduler. Worktree isolation is explicit.
