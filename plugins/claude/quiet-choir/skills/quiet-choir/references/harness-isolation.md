# Restricted harness calls

Agent calls default to `isolation: 'restricted'`. The runtime resolves this mode before computing
the effect fingerprint. Set it on a call, a workflow's `defaults`, a roster entry, or the
provider-specific `claude`/`codex` options. Explicit `inherit` loads native configuration and is
classified as exec capability. Under `strictProfiles: true` declare it on a roster entry; under
`requireGrants` that role, or a raw `inherit` call, needs an exec grant. Narrowing a call to
`restricted` is allowed.

Configuration mode and Git checkout selection are separate: `isolation` is only the configuration
mode (`'restricted' | 'inherit'`), and `worktree` is the only checkout selector. `worktree: true`
requests a checkout of the call's own, `worktree: { base }` pins another ref or commit for it, and a
shared `ctx.worktree` handle serializes the call on that checkout. Checkout selection keeps the
configuration mode from the selected entry; for example, a trusted inherited role can also use
`worktree: true`. See [worktree isolation](worktrees.md).

## Native boundary

| Provider | Restricted invocation                                                 | Remaining dependencies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude   | `--restricted --strict-mcp-config`                                    | Authentication, managed settings/policy, built-ins, and explicit opt-ins                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Codex    | `--ignore-user-config --ignore-rules --config features.plugins=false` | Authentication through `CODEX_HOME`, managed/system layers, user `CODEX_HOME/AGENTS.md` or `AGENTS.override.md`, skills under `CODEX_HOME/skills` and `$HOME/.agents/skills`, project `AGENTS.md`/`AGENTS.override.md` and `.agents/skills` from the Git root to `cwd`, skills under `<cwd>/.codex/skills`, and explicit config. With `instructions: 'none'`: authentication (a private copy of `auth.json`), managed/system layers, explicit config, and any skill outside `CODEX_HOME` that the prompt names as `$skill-name` |

Claude suppresses user/project/local settings, their hooks, discovered MCP servers, project
instructions, user plugins/skills, and auto-memory. Built-in components can remain. Explicit
`mcpServers`, `settings`, `plugins`, `agents`, `systemPrompt`, and `appendSystemPrompt` opt content
back in. `strictMcpConfig: false` is rejected under restricted mode. Plugin paths are fingerprinted;
their changing filesystem contents are not snapshotted. Settings and MCP configuration are trusted
code/configuration, not inert descriptions.

A call with a `schema` has one MCP server and its hooks from quiet-choir itself, on both programs
and in both modes, also with `tools: []`: the
[report tool](agent-calls.md#answers-checked-in-the-session). It takes the answer and can do nothing
else, so it needs no grant and is in no manifest.

Claude's file tools are confined to the working directories, including `addDirs`. Naming `Bash` in
`tools` makes it available again; this does not confine arbitrary shell commands. Writes to
protected settings, Git, and tool-configuration files require a human or permission handler;
`dontAsk` does not supply one. A writer may therefore need a different task design. Runtime-owned
worktree snapshotting runs outside the agent and does not require the agent to commit.

`inherit` is an explicit trust decision. `cwd` selects project `.claude`/`.codex` inputs, and an
inherit call also loads skills, commands and agent definitions from the `.claude` directory of each
`addDirs` directory; the run records them, as described below. Headless Claude skips the workspace
trust dialog and can execute project hooks in never-trusted directories. Do not point inherited
calls at untrusted checkouts. `tools: []` alone does not suppress inherited MCP or hooks. Custom
providers normally stored in `config.toml` need explicit `config` or an inherited role.
`harnessProfile` selects a native profile from the same skipped `config.toml`, so restricted mode
rejects it; select `inherit` or configure the equivalent settings through `config`.

Codex instruction boundary. Unlike restricted Claude, restricted Codex still loads instruction
files. `--ignore-user-config` skips `config.toml` and `--ignore-rules` skips execpolicy rules, but
Codex 0.180.0 still reads the user's `CODEX_HOME/AGENTS.md` (or `AGENTS.override.md`, which replaces
it unless empty or whitespace-only; blank files contribute nothing), the skills under
`CODEX_HOME/skills` and `$HOME/.agents/skills`, project `AGENTS.md` or `AGENTS.override.md` and the
skills under `.agents/skills` in each directory from the nearest Git root down to `cwd` (only `cwd`
when no `.git` entry exists), and the skills under `cwd`'s own `.codex/skills` (not those of its
parents), as well as managed layers. A skill is a `SKILL.md` file anywhere up to six directory
levels below a skill root, skipping names that start with a dot, including one nested inside another
skill's directory. Codex lists each skill to the model by name and path; the model reads the file
when it uses the skill. Codex 0.172.0 and older also list its description; 0.180.0 does so only when
`config` sets `features.omit_skill_descriptions` to `false`. Results can therefore depend on who
runs the workflow. The run records these files as paths and SHA-256 digests, never contents.
User-level files, including `$HOME/.agents/skills` (`HOME` from the child environment), are detected
once per run invocation and recorded under `harnesses.<name>.instructionSources`; the run warns once
about them and again if they change on resume. Project files are detected once per distinct resolved
`cwd`, isolation mode, env edits and `addDirs` (including each runtime-owned worktree), before the
first live call there, and recorded in the run's `projectInstructions` list (at most 128 entries,
oldest dropped; the first detection for a harness and `cwd` in a run invocation replaces its entry,
so a resume refreshes it, and later detections there add their files to it). Up to 64 skill files
are listed per detection; the rest are counted, in the user-level warning or in a run warning for
project skills. `configuration doctor` names the user-level files. None of it enters step identity
or replay. Codex memories (`CODEX_HOME/memories/memory_summary.md`) do not load by default; they
load only when `features.memories` is enabled through explicit `config` or an inherited
`config.toml`, so they are not detected. That key, like other inherit-mode config keys such as
`project_doc_max_bytes`, is not modelled.

Codex plugin sync. `codex exec` normally starts a background Git sync of OpenAI's curated plugins:
it contacts github.com, clones into `CODEX_HOME/.tmp` and outlives the Codex process. Restricted
calls pass `--config features.plugins=false`, which stops it. The call's own `config` wins, so
`config: { 'features.plugins': true }` turns plugins back on; a whole `features` table replaces the
default too, so write other feature settings as dotted keys such as `'features.memories'`. An
`inherit` call keeps the user's setting. There the sync usually ends in the warning
`Reaping leftover process group after leader exit.`, which is harmless; set
`'features.plugins': false` in the call's `config` to avoid it.

Claude instruction boundary. Restricted Claude loads no user or project instruction files, so it
records nothing (one opt-in for added directories is below). An `inherit` call loads files on its
own, and the run records them in `projectInstructions` by path and digest, never contents.
`CliHarness` detects them once per distinct `cwd`, isolation mode, env edits and `addDirs`, before
the first live call. Inherit is an explicit trust decision, so the run adds no warning for them;
`configuration doctor` names the first five `CLAUDE.md`, `AGENTS.md`, rule, import and memory files
that an inherit call would load in its `cwd`, and counts the rest and the skills, commands and agent
definitions. They stay outside step identity and replay. The rules were measured on Claude 2.1.283
and 2.1.357:

- **User files** (`scope: 'user'`): `CLAUDE.md` (kind `claude-md`) and every `.md` file below
  `rules/` (kind `rule`) in Claude's configuration directory. That is `CLAUDE_CONFIG_DIR` when set
  (from the child environment, so `env.set` counts), otherwise `~/.claude`; a configured directory
  replaces `~/.claude`.
- **Project files** (`scope: 'project'`): `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` and
  every `.md` file below `.claude/rules/`, in `cwd` and in every directory above it, also above the
  Git root. Files below `cwd` do not load. When `cwd` is in a linked worktree inside its main
  checkout, only `CLAUDE.local.md` loads from that checkout. Files in `HOME` itself are recorded as
  user files.
- **`AGENTS.md` files** (kind `agents`, scope as above): `AGENTS.md` and `.claude/AGENTS.md` in the
  same directories. By default they load only when none of these directories has a `CLAUDE.md`,
  `.claude/CLAUDE.md` or `CLAUDE.local.md` that loads and holds text. An empty file, or one with
  only frontmatter and HTML comments, does not count. Neither do the user's own `CLAUDE.md`, rules
  and files of `addDirs` directories, which never add an `AGENTS.md`. The user can change this rule
  under "Project instructions" in Claude's `/config`; detection does not see that (below).
- **Rules limited to paths** (a `paths` list in the frontmatter, other than `**`) do not load and
  are not recorded. Quote globs in a YAML list: an unquoted `- **/*.ts` is invalid YAML, so Claude
  ignores the limit and loads the rule. A linked project rule loads only when its target is inside
  `cwd`.
- **Imports** (kind `claude-md`): `@path` in any of these files, up to four hops, relative to the
  real directory of the importing file. An import from a project file loads only from inside `cwd`;
  one from a user file loads from anywhere.
- **Auto-memory** (kind `memory`, scope `user`): `projects/<project>/memory/MEMORY.md` in the
  configuration directory. `<project>` comes from the path of the main checkout, or of `cwd` outside
  Git. The files it names do not load.
- **Skills, commands and agent definitions**: `skills/<name>/SKILL.md` (kind `skill`, one level
  deep) and every `.md` file below `commands/` (kind `command`) and `agents/` (kind
  `agent-definition`). The user's are in the configuration directory (`scope: 'user'`). The
  project's (`scope: 'project'`) are in `.claude` of `cwd` and of every directory above it up to the
  Git root, or outside Git up to the filesystem root, but not of `HOME` or a directory above `HOME`.
  When the root of a linked worktree has no `.claude/skills`, `.claude/commands` or
  `.claude/agents`, Claude reads that directory of the main checkout instead. Each `addDirs`
  directory adds the ones in its own `.claude` (`scope: 'project'`).

At most 64 files each of rules, skills, commands, agent definitions and imports are listed per scope
and detection; a run warning counts the rest, and names the `cwd` only for project files. For these
files detection errs toward recording, so it also lists some that Claude skips:

- a file named by an `@path` in code, in an HTML comment or in other text that Claude does not read
  as an import, because detection does not parse Markdown;
- a rule whose `paths` value is not clearly a list of patterns;
- `AGENTS.md` files beside a `CLAUDE.md` that a rule or the user's `CLAUDE.md` imports, or whose
  only text is a comment that Claude keeps, such as one indented like code;
- imports of images and other file types that Claude does not read as text, files over 4 MiB, and
  skills with `disable-model-invocation`;
- skills, commands and agent definitions that the call has no tool for: Claude lists skills and
  commands only to a call with the `Skill` tool, and agent definitions only to one with the `Task`
  tool. A prompt that starts with `/name` and the `agent` option load one without the tool;
- a skill, command or agent definition that another one with the same name hides;
- `~/.claude` files when `HOME` is above `cwd` and `CLAUDE_CONFIG_DIR` is set elsewhere (2.1.357
  skips them);
- any `CLAUDE.md`, `AGENTS.md`, rule or import when `cwd` is below Claude's own temporary directory
  `/tmp/claude-<uid>` (2.1.357 loads none there).

Other inputs of an `inherit` call are not detected and can load without a record:

- what only a settings file turns on, because the run reads no Claude settings: the output style
  that `outputStyle` selects, and `CLAUDE.md` and rule files of `addDirs` directories (see below);
- `AGENTS.md` files beside a `CLAUDE.md` with text, when "Project instructions" is
  `claude-md-and-agents-md`. That is the option `instructionFiles` of Claude's built-in plugin
  `agents-md`, in the user's settings or the call's `settings`; project settings do not change it;
- `AGENTS.md` files, when Claude skips every `CLAUDE.md` that would stop them because it is over 4
  MiB or `claudeMdExcludes` excludes it;
- what enabled plugins add;
- imports from outside `cwd` that the user approved for the project, and managed policy files;
- the auto-memory index when the project path is longer than 200 characters or a setting moves it.

Files that a setting stops are still recorded: those that `claudeMdExcludes` excludes, every
`AGENTS.md` when "Project instructions" is `claude-md` or `managed-only` or the `agents-md` plugin
is turned off, and with `managed-only` also every `CLAUDE.md` and rule. A rule can also be missed
when its frontmatter is invalid YAML in an unusual way.

Added directories. Restricted Claude loads no `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`,
`.claude/rules` file, `.claude/skills` skill, `.claude/commands` command or `.claude/agents`
definition from an `addDirs` directory: none reaches the request, and the skill, command and agent
are absent from the init listing. This holds for static `addDirs` and call-site `addDirs` alike,
which are the same `--add-dir` argument. The directory only extends the file tools' reach. It is not
a trust decision about its contents, so the run records nothing for it. Claude's native opt-in
`CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD` (`1`, `true`, `yes` or `on`) is not blocked, only
gated: with it, even restricted Claude loads the added directory's `CLAUDE.md`, `.claude/CLAUDE.md`
and `.claude/rules` files, and an inherit call also its `CLAUDE.local.md`. A host-exported value is
removed by the `CLAUDE_CODE_*` scrub below. `env.set` restores it. That belongs on a roster entry
under `strictProfiles: true`, is classified as exec access (a grant under `requireGrants`) and
enters the step fingerprint. The run records the files loaded that way in `projectInstructions`, for
restricted calls too, under the project rules above. For an `inherit` call, the `env` block of the
user's or the project's settings files can also turn it on. The run does not read those settings, so
it does not record the files that load that way.

Set Codex `instructions: 'none'` (on a Codex call, on a Codex roster entry
`{ harness: 'codex', instructions: 'none', ... }` or in `defaults.codex`) to run without these
files. The adapter adds `--config project_doc_max_bytes=0`, which stops project `AGENTS.md` loading,
and `--config skills.include_instructions=false`, which removes the skill listing of every skill
root. It runs the child against a private temporary `CODEX_HOME` holding only a 0600 copy of the
real `auth.json`, removed after every outcome. A conversation that a later attempt can
[go on with](agent-calls.md#go-on-with-the-last-session) is kept in the user's own `sessions`
folder, through a link. When that home cannot be written, the call still runs, with a warning, and a
later attempt starts a new session. A [review](code-review.md#codex) runs in such a home with either
value of `instructions`; with `'native'` it also holds copies of the user's `AGENTS.md` files. A
token refreshed during the call is written back to the real `auth.json` atomically under a lock, and
only if the real file is unchanged; when another process changed it meanwhile, the later
`last_refresh` wins and the call warns (paths, never contents). One path stays open: a prompt that
contains `$skill-name` still loads that skill's body from `$HOME/.agents/skills`, the project's
`.agents/skills` or `<cwd>/.codex/skills`, so results can still depend on who runs the workflow when
a prompt quotes such text. Disable a file you know with
`config: { 'skills.config': [{ path: '/abs/path/SKILL.md', enabled: false }] }`. The trade-off:
calls lose guidance users may expect from their own or the project's `AGENTS.md` and skills. Supply
instructions deliberately through the prompt or explicit `config` such as `developer_instructions`.
`'none'` requires restricted isolation and is rejected with `inherit`, whose `config.toml` can carry
instructions of its own; it also owns the `project_doc_max_bytes` and `skills.include_instructions`
config keys, so a whole `skills` table is refused: write dotted keys such as `skills.config`. Custom
providers still need explicit `config`. It grants nothing, so call sites may set it under
`strictProfiles`. `'none'` enters step identity; `'native'` (the default) and unset fingerprint
identically. Steps record `request.instructions`, inspect shows `no native instructions`, and
dry-run plans show `codexHome: 'private'`. The restricted default is unchanged; making `'none'` the
default is a separate decision. The lock covers quiet-choir processes sharing a temporary directory,
not a concurrent plain `codex` run, and keyring-stored credentials are not copied.

Neither mode confines the workflow's TypeScript, local callbacks, or `ctx.exec`. OS sandbox
selection and tool grants remain separate controls. Custom harnesses must enforce the resolved mode
themselves. The native contracts are documented in the
[Claude CLI reference](https://code.claude.com/docs/en/cli-reference),
[Codex non-interactive guide](https://learn.chatgpt.com/docs/non-interactive-mode), and
[Codex configuration precedence](https://learn.chatgpt.com/docs/config-file/config-basic).

## Environment and diagnostics

Use `env: { set: { NAME: 'stable-value' }, unset: ['REMOVE_ME'] }`. Existing flat set-only overlays
remain supported. Edits are applied after host-session scrubbing; explicit `set` can intentionally
restore a scrubbed name. A name cannot be both set and unset; `__proto__` assignments are rejected
before parsing. `QUIET_CHOIR_RUN_ID`, `QUIET_CHOIR_STEP_ID`, `QUIET_CHOIR_ATTEMPT`, and
`QUIET_CHOIR_IDEMPOTENCY_KEY` are reserved for engine call metadata. Normalized edits enter
identity; diagnostics and saved capability manifests contain only their names and SHA-256 digest.
Settings, MCP servers, agents, system prompts and Codex config are likewise reduced to digests and
names. Keep rotating secrets in the inherited environment.

Both modes scrub host agent-session variables by pattern: `CLAUDECODE`, `CLAUDE_PID`,
`CLAUDE_EFFORT`, `AI_AGENT`, `TRACEPARENT`, `CODEX_THREAD_ID`, `CODEX_SESSION_ID`, `CODEX_TURN_ID`,
and every `CLAUDE_PLUGIN_*`, `CODEX_INTERNAL_*`, `CODEX_COMPANION_*` and `CLAUDE_CODE_*` name. Four
`CLAUDE_CODE_*` forms select authentication or behavior and are kept: `CLAUDE_CODE_USE_*`,
`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_SUBAGENT_MODEL`. A
[Claude review](code-review.md#claude) does not get the last two. Native authentication variables
(`ANTHROPIC_*`, `OPENAI_*`, `CODEX_API_KEY`) and config-home paths (`CLAUDE_CONFIG_DIR`,
`CODEX_HOME`) remain available. Other host `CLAUDE_CODE_*` settings, such as
`CLAUDE_CODE_MAX_OUTPUT_TOKENS`, are removed too; restore one deliberately with `env.set`.
`CliHarnessOptions.scrubEnv` adds exact names with an array, or explicitly disables scrubbing with
`false`; `--harness-config` accepts the same option. Custom adapters get the same scrub from
`childEnvironment` in `quiet-choir/harness-kit`. Commands are not scrubbed by default: a `ctx.exec`
or `context.exec` that launches an agent CLI opts in with `scrubEnv`
([commands](commands-files.md)).

`CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_SUBAGENT_MODEL` are the person's own defaults. The first
is removed when the call, or one of its `agents`, names an `effort`, because Claude Code would take
it first; otherwise Claude Code uses it. The second always stays: Claude Code uses it only for a
subagent that names no `model`. A value in `env.set` counts in any case.

Harness metadata records observed names for `ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_CODE_USE_*`, Claude
effort/subagent-model/OAuth/config-home variables, `MAX_THINKING_TOKENS`, `CODEX_HOME`, and
`CODEX_API_KEY`. It also records names actually removed by scrubbing. Resume warns if these name
sets change on the first live call; credential rotation under the same name is not fingerprinted.
Completed-only replay does not probe the environment. Values may still appear if workflow code or an
agent deliberately returns or logs them; old checkpoints are not retroactively scrubbed.

Changing the resolved mode is a semantic change, not a raisable execution policy. Runs from before
this default was introduced have incompatible completed agent fingerprints, including original
format-one migrations. Start a new run or explicitly invalidate affected work in a fork; accepting
source edits does not bypass completed effect checks. The runtime never silently falls back to
inherited mode if a CLI rejects the flags.

## Verified native behavior

Claude 2.1.283, 2.1.290, 2.1.293, 2.1.314, 2.1.335 and 2.1.357 and Codex 0.157.1, 0.160.0, 0.165.0,
0.172.0 and 0.180.0 were checked on Linux using fresh homes, dummy credentials, and local fake APIs.
The tests verified inherited hook suppression, explicit opt-ins, file boundaries, and Codex provider
configuration. For restricted Codex they also recorded that user and project `AGENTS.md` and the
list of user skills reach the request, how `AGENTS.override.md` takes precedence, and that discovery
runs from the Git root down to `cwd`. With `instructions: 'none'` none of those, and no skill from
any root, reached the request, and the real `CODEX_HOME` stayed unchanged; a prompt that names a
skill as `$skill-name` still loaded its body until `skills.config` disabled the file. They also
recorded the skill roots above and that memories load only with `features.memories`. For Claude they
confirmed that every file an inherit call loaded in the tested layouts is one the run records, and
that restricted Claude loads no instruction file, rule, skill, command or agent definition from an
`addDirs` directory. Two asserted positive controls keep that from passing vacuously: the native
opt-in loads the added `CLAUDE.md`, and inherit lists the added skill and agent definition. Earlier
zero-cost invalid-model probes support retained Claude subscription authentication; they are not
successful inference or fresh account-availability checks. Managed policy and future native versions
can change the effective boundary.
