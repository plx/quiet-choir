# quiet-choir

quiet-choir is a local TypeScript workflow engine for agents. Workflows use ordinary loops and
branches around durable named effects: local callbacks, Claude Code calls, Codex calls, and sleeps.
Zod schemas define the data contracts. The installed harness CLIs provide authentication and agent
execution; quiet-choir owns checkpointing and replay.

This is a private, version 0.0.0 prototype. Resume restarts the workflow body and reuses completed
effects; it does not restore a JavaScript continuation. An unfinished agent step goes on with its
last native session when it can. Effects are at least once; ordinary filesystem edits are not rolled
back. Explicit runtime worktree isolation gives each new session a clean checkout and pins
snapshots. There is no service, scheduler, or distributed worker.

The public boundary is `src/index.ts` plus the documented `harness-kit`, `decision`, `github` and
`std` subpaths. The core owns orchestration and depends on `HarnessAdapter`/`Harness` contracts;
adapters depend on the public harness kit, and service helpers and the `std` library use public
context methods and import only the public entry point. CLI commands translate arguments into
plain-data plans/results and leave execution to framework-independent executors. See
[architecture](docs/architecture.md) and [decisions](docs/decisions/README.md) before changing these
boundaries. Before adding or changing a rule that more than one module relies on, read
[internal contracts](CONTRIBUTING.md#internal-contracts).

Start with [README.md](README.md) for a runnable local example and
[CONTRIBUTING.md](CONTRIBUTING.md) for development checks. The
[agent reference skill](plugins/agents/quiet-choir/skills/quiet-choir/SKILL.md) routes to
operational details. Agent Plugins and Claude packages intentionally keep separate copies of their
skills; see [marketplace setup](docs/plugins.md). Keep instructions about the current runtime
distinct from proposals in research notes.
