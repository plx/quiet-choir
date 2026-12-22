# 0069: Built-in Antigravity CLI (`agy`) harness

- Status: accepted
- Builds on: [0011](0011-harness-controls-and-contracts.md) (typed controls and doctor contracts),
  [0023](0023-restricted-harness-configuration.md) (restricted harness configuration),
  [0024](0024-stream-attempt-evidence.md) (streaming attempt evidence),
  [0040](0040-grade-harness-versions-against-a-tested-range.md) (tested version ranges),
  [0052](0052-run-record-schema-revision.md) (record schema revision),
  [0063](0063-bound-agents-and-typed-rosters.md) (bound agents and typed rosters),
  [0068](0068-standard-library-scope.md) (standard library scope)

## Context

`quiet-choir` shipped with two built-in harnesses: Claude Code (`ctx.claude`) and Codex
(`ctx.codex`), alongside a typed harness registry for custom adapters
([ADR 0027](0027-typed-harness-registry-and-integration-helpers.md)). Google Antigravity CLI (`agy`)
provides a comparable local agent CLI with headless NDJSON streaming
(`--input-format stream-json --output-format stream-json`), native JSON Schema enforcement
(`--json-schema`), reasoning effort control (`--effort`), OS-level terminal sandboxing
(`--sandbox`), and granular `allow`/`ask`/`deny` permission rules passed via an ephemeral
`--settings` file.

Integrating Antigravity as a third built-in harness rather than an out-of-tree adapter gives
workflows first-class typed access (`ctx.agy`, `{ harness: 'agy', ... }` roster entries,
`quiet-choir/std` fragments and roles), uniform grant/delegation enforcement, doctor contract
checks, rehearsal planning, and durability linting.

Antigravity CLI differs from Claude Code and Codex in four important ways that shape the design:

1. **Headless default is permissive.** Without an explicit `--mode`, Antigravity headless mode
   defaults to `auto`, which auto-approves edits and sandboxed commands.
2. **Closed-baseline permissions live in `--settings`.** Action-level denials (`read_file(*)`,
   `write_file(*)`, `command(*)`, `read_url(*)`, `execute_url(*)`, `download_url(*)`, `mcp(*)`) and
   `toolPermission` (`strict`, `request-review`, `proceed-in-sandbox`) are configured in an
   ephemeral JSON settings file passed to `--settings <path>` rather than individual tool-list CLI
   flags.
3. **Structured stdin framing and slash-command expansion.** Stream-JSON input reads NDJSON user
   messages (`{"event":"user","message":{"content":"..."}}`) from stdin rather than raw text, and
   headless mode expands `/command` prefixes unless `--disable-slash-commands` is passed.
4. **No `--restricted` flag for ambient instruction files.** Like Codex, Antigravity still reads
   ambient user and project instruction, rule, and skill files (`~/.gemini/AGENTS.md`,
   `~/.gemini/GEMINI.md`, `~/.gemini/config/{AGENTS.md,GEMINI.md,rules/*.md}`, `~/.gemini/skills`,
   `~/.agents/skills`, and project `AGENTS.md`, `GEMINI.md`, `.agents/`, and `.agent/` rules and
   skills).

## Decision

1. **First-class built-in harness (`agy`).** Add `AgyOptions`, `AgyMode`, `AgyToolPermission`,
   `AgyPermissions`, `agyOptionsSchema`, `agyCapabilityKeys`, `AgyAdapter`, `ctx.agy`, and
   `{ harness: 'agy', ... }` roster entries alongside `claude` and `codex`. `CliHarness` wires
   `claude`, `codex`, and `agy` by default and accepts `agyBinary` (and `--agy-binary` on
   `configuration doctor`, plus `harnesses.agy.binary` in `--harness-config`).
   `HarnessRegistry.kind()` preserves `'cli'` for both two-adapter (`claude`, `codex`) and
   three-adapter (`claude`, `codex`, `agy`) CLI setups.

2. **Closed text baseline and typed controls.** `CliHarness` always passes
   `--input-format stream-json --output-format stream-json --disable-slash-commands` and an explicit
   `--mode=<mode>` (defaulting to `'default'`, overriding headless `auto`), writes an ephemeral
   `0600` `--settings` file inside the attempt's private temporary directory (removed on completion
   or cancellation), and frames the prompt as a single NDJSON user message on stdin. The text
   baseline sets `mode: 'default'`, `toolPermission: 'strict'`, and denies all seven action families
   (`read_file(*)`, `write_file(*)`, `command(*)`, `read_url(*)`, `execute_url(*)`,
   `download_url(*)`, `mcp(*)`). Structured output writes the Zod JSON Schema to an ephemeral `0600`
   file passed to `--json-schema`. Bypass controls (`toolPermission: 'always-proceed'`,
   `--dangerously-skip-permissions`, and any `--dangerously*` escape flag) are rejected at
   validation time. `settings` rejects aliases of typed controls (`model`, `effort`, `mode`,
   `sandbox`, `agent`, `permissions`, `toolPermission`, `env`) and is redacted by digest/keys in
   public capability manifests.

3. **Conservative access classification and legacy grant-digest compatibility.**
   `controlAccess('agy', ...)` classifies escape hatches (`isolation: 'inherit'`, `agent`,
   `settings`, `extraArgs`, `env`), `mode: 'auto'`, `toolPermission: 'proceed-in-sandbox'`, any
   missing exec deny (`command(*)`, `execute_url(*)`, `download_url(*)`, `mcp(*)`), or any
   exec-family allow/ask rule as `'exec'`; un-denied `write_file(*)` as `'write'`; un-denied
   `read_file(*)`, `read_url(*)`, or non-empty `addDirs` as `'read'`; and all-denied as `'none'`.
   `profileGrantDigest` omits the `agy` block when a role is not pinned to `agy` and keeps the
   untouched text baseline, so existing Claude and Codex named grant pins do not rotate.

4. **Streaming, tool diagnostics, and host-session scrubbing.** `AgyProtocol` and `HarnessStream`
   parse Antigravity NDJSON events (`init`, `step_update`, `result`, `error`, plus single-object
   JSON fallback), deduplicating tool counts by `step_index`, extracting safe targets without
   recording file contents, tracking permission denials for `onPermissionDenied: 'warn' | 'fail'`,
   and handling oversized lines without losing the terminal `result`. `childEnvironment` scrubs
   `ANTIGRAVITY_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, `AGY_SESSION_ID`, `AGY_CONVERSATION_ID`,
   `ANTIGRAVITY_INTERNAL_*`, and `AGY_INTERNAL_*` while keeping authentication/runtime variables
   (`GEMINI_*`, `GOOGLE_CLOUD_*`, `GOOGLE_API_KEY`, `AGY_CLI_MAC_OPTION_AS_ALT`) observable in
   harness metadata.

5. **Ambient instruction discovery.** Because Antigravity has no `--restricted` or `--ignore-rules`
   flag to suppress ambient instruction files, `CliHarness` inspects user-level files
   (`~/.gemini/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.gemini/config/AGENTS.md`,
   `~/.gemini/config/GEMINI.md`, `~/.gemini/config/rules/*.md`, `~/.gemini/skills`,
   `~/.agents/skills`) in `metadata` (emitting a once-per-run warning when present) and
   project-level files (`AGENTS.md`, `GEMINI.md`, `.agents/AGENTS.md`, `.agents/GEMINI.md`,
   `.agents/rules/*.md`, `.agent/rules/*.md`, `.agents/skills` from the nearest Git root down to
   `cwd`) in `projectInstructions`, recording only paths and SHA-256 digests using `'agents'`,
   `'gemini-md'`, `'rule'`, and `'skill'` kinds.

6. **Record schema revision 22.** Bump `SUPPORTED_SCHEMA_REVISION` from 21 to 22 for the nested-only
   additions: optional `agy`, `agyAccess`, `environment.agy`, and `redacted.agy` on persisted
   capability profiles, and `'gemini-md' | 'rule'` in `InstructionSource['kind']`. Revision 21
   records remain readable and resumable without migration.

7. **Standard library (`quiet-choir/std`).** Add `std.agy` with frozen `Text`, `ReadOnly`, `Web`,
   and `Edit` capability fragments, `std.agy.command` rule builders and frozen rule sets matching
   Antigravity's literal token-prefix `command(...)` and `command(regex:...)` syntax, and
   `std.agy.shell` / `std.agy.editShell` (enabling `--sandbox`). Add `AgyReader`, `AgyReviewer`,
   `AgyEditor`, and `AgyMechanic` to `std.roles` and include them in `std.rosters.readers` and
   `std.rosters.standard`. Like Codex, Antigravity entries carry no `maxTurns`, `maxBudgetUsd`,
   model tiers, or standing system prompt (`std.personas` text is prepended to prompts).

8. **Contract doctor.** Extend `probeHarnessContracts` and `configuration doctor` with
   `--harness agy` and `--agy-binary`, checking version against `testedHarnessVersions.agy`
   (`1.6.0..1.6.1`), zero-inference sentinel-model argv execution, hidden flags, effort/mode enums,
   and inherited `~/.gemini` settings/instruction defaults.

## Alternatives

- **Ship `agy` as an external `defineHarness` package.** Rejected: users requested parity with
  `claude` and `codex` including `ctx.agy`, typed roster entries without manual harness
  registration, `quiet-choir/std` roles/rosters, `configuration doctor`, and durability linting.
- **Pass prompts as raw `--prompt` arguments or raw stdin.** Rejected: positional arguments leak
  prompts into process listings and size limits, and raw headless stdin risks slash-command
  expansion; `stream-json` input with `--disable-slash-commands` keeps prompts off argv and
  explicitly framed.
- **Hardcode Antigravity model slugs in `std.agy` tiers.** Rejected: like Codex, Antigravity model
  availability varies by plan (Free, Google AI Pro/Ultra, Workspace, Enterprise, BYOK) and release;
  leaving `model` unset by default lets roles inherit the user's configured default model while
  accepting explicit `model` and `effort` overrides.

## Consequences

- Workflows can call `ctx.agy` directly or compose Claude, Codex, and Antigravity agents in one
  typed roster and `std.patterns` team without extra registration.
- `configuration doctor` with default `--harness all` now probes all three built-ins (15 checks
  total); callers checking only one or two providers pass `--harness claude` / `--harness codex` /
  `--harness agy`.
- **Verification follow-up:** The initial `agy` adapter, protocol parser, doctor checks, and
  `testedHarnessVersions.agy` baseline (`1.6.0..1.6.1`) were built from official Antigravity CLI
  documentation and verified against fake CLIs, recorded fixtures, and the full harness-kit
  conformance suite. Before widening `testedHarnessVersions.agy` or relying on live runs in
  production, run `quiet-choir configuration doctor --harness agy` and live contract captures on a
  host with the real `agy` CLI installed to confirm exact NDJSON event payloads, error wording, and
  `--help` output.
