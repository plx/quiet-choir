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
configuration mode from the selected roster entry; for example, a trusted inherited role can also
use `worktree: true`. See [worktree isolation](worktrees.md).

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
[report tool](harness-controls.md#answers-through-the-report-tool). It takes the answer and can do
nothing else, so it needs no grant and is in no manifest.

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
load only when `features.memories` is enabled through explicit `config`, so they are not detected. A
call whose conversation is kept
([go on with the last session](harness-controls.md#go-on-with-the-last-session)) passes
`--config features.memories=false`, also with `isolation: 'inherit'`, because Codex would otherwise
start model calls that turn the conversation into memories; `config: { 'features.memories': true }`
turns them back on. Other `inherit` calls follow the user's `config.toml`. That key, like other
inherit-mode config keys such as `project_doc_max_bytes`, is not modelled.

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

Instruction-free Codex calls. Set `instructions: 'none'` on a Codex call, on a Codex roster entry
(`{ harness: 'codex', instructions: 'none', ... }`) or in `defaults.codex` to run without these
files. The adapter adds `--config project_doc_max_bytes=0`, which stops project
`AGENTS.md`/`AGENTS.override.md` loading, and `--config skills.include_instructions=false`, which
removes the skill listing of every skill root. It runs the child against a private temporary
`CODEX_HOME` (mode 0700) that holds only a 0600 copy of the real `auth.json`. Nothing else is
copied: no `AGENTS.md`, skills, plugins, memories or `config.toml`. The directory is removed after
success, failure and cancellation. When the conversation of the call is kept, so that a later
attempt can [go on with it](harness-controls.md#go-on-with-the-last-session), the private home also
has a link named `sessions` to that folder of the real home. Codex then writes the conversation
there. If it could not write there, as in a home that is mounted read-only, the call runs without
the link and with a warning, and a later attempt starts a new session. The real home is the one the
child would otherwise use, so `env.set.CODEX_HOME` still selects where authentication comes from.
When Codex refreshes its token during the call, the refreshed `auth.json` is written back to the
real home atomically (temporary file in the same directory, fsync, rename, original mode) under a
lock file in `os.tmpdir()`, and only while the real file still equals the copy. If another process
changed it meanwhile, the file with the later `last_refresh` wins and the call records a warning
that names the path, never the contents. A missing `auth.json` (API-key or `env_key` providers)
gives an empty private home and nothing is written back; a torn copy left by a killed child is never
written back.

A [Codex review](code-review.md#how-codex-runs-it) runs in such a private home as well, also with
`instructions: 'native'`. Its home then holds copies of the user's `AGENTS.md` and
`AGENTS.override.md` too. The skills under `CODEX_HOME` are not copied. A
[Claude review](code-review.md#project-rules-and-reviewmd) needs no such home. It follows
`REVIEW.md` only with `isolation: 'inherit'`.

The trade-off: calls lose guidance users may expect from their own or the project's `AGENTS.md` and
skills. Supply instructions deliberately through the prompt or explicit, fingerprinted `config` such
as `developer_instructions`.

One path stays open. A prompt that contains `$skill-name` still loads that skill's `SKILL.md` body
from `$HOME/.agents/skills`, the project's `.agents/skills` or `<cwd>/.codex/skills` (measured on
Codex 0.157.1, 0.160.0 and 0.180.0). So `'none'` does not make results independent of who runs the
workflow when a prompt can contain such a name, for example through text it quotes. To close it for
a file you know, disable the file by its absolute path:
`config: { 'skills.config': [{ path: '/abs/path/SKILL.md', enabled: false }] }`.

`'none'` requires restricted isolation and is rejected with `inherit`: inherit loads `config.toml`,
which can carry instructions of its own and which the private home deliberately omits. The mode also
owns the `project_doc_max_bytes` and `skills.include_instructions` config keys. A whole `skills`
table is refused for the same reason, so write other skill settings as dotted keys such as
`skills.config`. Custom providers still need explicit `config`, as in any restricted call.
`instructions` is not a capability control: it removes context and grants nothing, so call sites may
set it under `strictProfiles`. `'none'` enters step identity, while `'native'` (the default) and
unset fingerprint identically, so existing runs keep their identities. Codex steps record the
resolved value as `request.instructions`, `workflow inspect` lists `no native instructions` among a
step's limits, and dry-run call plans carry `codexHome: 'private'` next to the argv. The restricted
default is unchanged; making `'none'` the default is a separate decision. See
[ADR 0031](decisions/0031-private-codex-home-for-instruction-free-calls.md).

Limitations: the lock coordinates quiet-choir processes that share a temporary directory. A plain
`codex` run refreshing the same `auth.json` at the same moment is covered only by the
compare-and-swap re-read. A lock file that is not a quiet-choir owner record (corrupt, or another
user's file in a shared `/tmp`) is moved aside with a warning once it is older than 60 s; one that
cannot be moved aside makes write-back warn at once with the lock path to remove. Credentials Codex
keeps in the OS keyring instead of `auth.json` are not copied, and that setup is unverified. Codex
writes its own state files into each private home, so every call starts with a fresh installation
ID. Detection still describes what Codex would load without the opt-out: user-level detection reads
the real home, so a workflow that uses only `'none'` still gets the user-level warning, and `'none'`
calls still get a `projectInstructions` entry for their `cwd`. `request.instructions` records what
each call actually did.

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
[Claude review](code-review.md#how-claude-runs-it) does not get the last two. Native authentication
variables (`ANTHROPIC_*`, `OPENAI_*`, `CODEX_API_KEY`) and config-home paths (`CLAUDE_CONFIG_DIR`,
`CODEX_HOME`) remain available. Other host `CLAUDE_CODE_*` settings, such as
`CLAUDE_CODE_MAX_OUTPUT_TOKENS`, are removed too; restore one deliberately with `env.set`.
`CliHarnessOptions.scrubEnv` adds exact names with an array, or explicitly disables scrubbing with
`false`; `--harness-config` accepts the same option. Custom adapters get the same scrub from
`childEnvironment` in `quiet-choir/harness-kit`. Commands are not scrubbed by default: a `ctx.exec`
or `context.exec` that launches an agent CLI opts in with `scrubEnv`
([commands](command-effects.md)).

`CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_SUBAGENT_MODEL` are the person's own defaults, and
Claude Code would take the first one before a call's `effort`. So the adapter removes
`CLAUDE_CODE_EFFORT_LEVEL` when the call, or one of its `agents`, names an `effort`; otherwise
Claude Code uses it. `CLAUDE_CODE_SUBAGENT_MODEL` always stays, because Claude Code uses it only for
a subagent that names no `model`. A value in `env.set` counts in any case, and `scrubEnv: false`
keeps both.

Harness metadata records observed names for `ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_CODE_USE_*`, Claude
effort/subagent-model/OAuth/config-home variables, `MAX_THINKING_TOKENS`, `CODEX_HOME`, and
`CODEX_API_KEY`. It also records names actually removed by scrubbing, but not the effort variable
that one call removes, because other calls of the run use it. Resume warns if these name sets change
on the first live call; credential rotation under the same name is not fingerprinted. Completed-only
replay does not probe the environment. Values may still appear if workflow code or an agent
deliberately returns or logs them; old checkpoints are not retroactively scrubbed.

Changing the resolved mode is a semantic change, not a raisable execution policy. Runs from before
this default was introduced have incompatible completed agent fingerprints, including original
format-one migrations. Start a new run or explicitly invalidate affected work in a fork; accepting
source edits does not bypass completed effect checks. The runtime never silently falls back to
inherited mode if a CLI rejects the flags.

## Verified native behavior

`npm run test:contract:isolation` after a build is an opt-in local fake-API regression for the
installed CLIs. It last passed on Linux with Claude 2.1.283, 2.1.290, 2.1.293, 2.1.314, 2.1.335 and
2.1.357 and with Codex 0.157.1, 0.160.0, 0.165.0, 0.172.0 and 0.180.0. It uses fresh homes and dummy
keys. Keep `TMPDIR` outside `/tmp/claude-<uid>`, where Claude 2.1.335 and later load no `CLAUDE.md`;
the script refuses to run there. It confirms hook and project-instruction suppression, explicit
settings/MCP/plugin/prompt/tool opt-ins, outside-read denial and `addDirs` restoration, protected
settings-write denial, that a call's effort wins over the person's own (checked with Claude 2.1.283,
2.1.335 and 2.1.358), and Codex's explicit provider override. For restricted Codex it also records,
without asserting, whether canaries in a user and a project `AGENTS.md` reach the request body and
whether the request lists a user skill (`userInstructionsReachedRequest`,
`projectInstructionsReachedRequest` and `userSkillReachedRequest`, all true on every version above,
and the same with an explicit `instructions: 'native'`), how `AGENTS.override.md` replaces
`AGENTS.md`, that discovery runs from the Git root down to `cwd`, and that an empty user-level
override falls back to `AGENTS.md` while an empty project-level one does not. Whitespace-only files
(spaces, tabs, newlines) behave the same on 0.157.1: a whitespace-only user override falls back to
`AGENTS.md`, a whitespace-only project override still replaces `AGENTS.md`, and a blank `AGENTS.md`
at either level sends no instructions message (`instructionsMessageReachedRequest`, recorded true on
the plain restricted case so a reworded header shows as a diff). Instruction detection treats blank
files accordingly, following Rust's `trim` (Unicode White_Space). A change in Codex then shows as a
fixture diff. It asserts that with `instructions: 'none'` none of these canaries and none of the
skill canaries below reaches the request, the call still reaches the explicit provider, and the real
`CODEX_HOME` listing and `auth.json` stay unchanged. A probe on 0.157.1 showed that
`project_doc_max_bytes=0` (spelled `--config` or `-c`) removes only the project canary; the private
home removes the user file and skill.

The probe also records skill roots and memories, with the same result on every version above. A
skill counts as reaching the request when the request lists it by name and path. In the plain
restricted call, a skill under the project's `.agents/skills`, one under `$HOME/.agents/skills`, one
under the project's `.codex/skills` and a nested `CODEX_HOME/skills/group/nested` skill all reach
the request. `skillDescriptionsReachedRequest` records whether their descriptions do: true up to
0.172.0, false on 0.180.0. Neither `CODEX_HOME/memories/memory_summary.md` nor `MEMORY.md` reaches
it. With `instructions: 'none'` none of those skills reaches the request.
`codex-instructions-none-skill-mention` records that a prompt naming the three skills outside
`CODEX_HOME` as `$skill-name` still loads their bodies, and `codex-instructions-none-skill-disabled`
that `skills.config` entries with `enabled: false` stop that. `codex-restricted-skill-layout` (Git
root `project/pkg`, `cwd` `project/pkg/mid/leaf`) shows `.agents/skills` loading at the root, an
intermediate directory and `cwd` but not above the root, `.codex/skills` loading only in `cwd`,
`$HOME/.agents/skills` loading, dot-directories skipped, skills six levels below a root loading but
not seven, and a skill nested inside another loading. `codex-restricted-skill-no-git` shows only
`cwd` contributing without a `.git` entry, and `$HOME/.agents/skills` loading when `HOME` is not an
ancestor of `cwd`. `codex-restricted-memories-enabled` shows `memory_summary.md` (not `MEMORY.md`)
loading with `features.memories` set. For Claude, `claude-user-instructions` asserts that an inherit
call loads `<CLAUDE_CONFIG_DIR>/CLAUDE.md` and a restricted one does not, that
`HOME/.claude/CLAUDE.md` does not load when `CLAUDE_CONFIG_DIR` is set and `HOME` is not an ancestor
of `cwd`, and that it loads when `CLAUDE_CONFIG_DIR` is unset; it also records whether
`HOME/.claude/CLAUDE.md` loads as an ancestor's file when `HOME` is an ancestor of `cwd` (true on
2.1.283, false on 2.1.357).

Every Claude case compares the files that reached the request with the files that `CliHarness` would
record for the same call, and fails when one loaded without being detected. Ten cases also record
the lists, so a change in Claude shows as a fixture diff: `reached` loaded, and `recordedOnly` is
recorded although this version did not load it. `claude-inherit-instructions` runs below the Git
root with canaries above it, at it, in `cwd` and below `cwd`, including rules, five import hops,
imports in code and comments and auto-memory. `claude-inherit-markdown` holds imports and `paths`
values in layouts that are easy to misread, such as a fence inside a fence or a YAML comment.
`claude-inherit-extensions` holds skills, commands and agent definitions of the user, an added
directory and every level of a project, and some with the same name.
`claude-inherit-linked-worktree` and `claude-inherit-nested-worktree` use real Git worktrees, which
take skills and commands from the main checkout. `claude-inherit-agents-md` has `AGENTS.md` files at
every level, with imports, beside a project `CLAUDE.md` that holds only a comment, and asserts that
they load. `claude-inherit-agents-md-stopped` adds text to a `CLAUDE.md` above the Git root, and
`claude-restricted-agents-md` is a restricted call; both assert that none loads. The last two record
gaps in `reachedOnly` instead of failing. `claude-inherit-approved-import` has an import from
outside `cwd` that the user approved. `claude-inherit-not-detected` has an output style and the
added-directory opt-in, both from the user's settings.

Canaries in an added directory (`CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, a
`.claude/rules` file, a `.claude/skills` skill, a `.claude/commands` command and a `.claude/agents`
definition) cover four runs. `claude-added-dir-restricted` (tools `Read`, `Task` and `Skill`, and
the existing `outside-allowed` run) asserts that none reaches the request and that the skill,
command and agent names are absent from the init `skills`, `slash_commands` and `agents` lists; it
looks for the canary names because those lists still carry the CLI's bundled entries. Two positive
controls are asserted so that this cannot pass vacuously, and a failure there is a native change,
not a quiet-choir regression: `claude-added-dir-restricted-claude-md-opt-in` (the opt-in variable
set through the contract's `extras.env`) must reach the `CLAUDE.md` canary, and
`claude-added-dir-inherit` must list the skill and the agent definition. Their other facts are
recorded only: the opt-in also reaches `.claude/CLAUDE.md` and the rule but not `CLAUDE.local.md`,
the skill, the command or the agent definition, and inherit reaches those three (in the request and
the listings) but none of the instruction files. `claude-added-dir-inherit-claude-md-opt-in` reaches
all seven. The scrub of the opt-in variable is pinned by `test/harness-kit-helpers.test.ts`. Every
case asserts that the native CLI reached the local fake API; an explicit Codex `config` is merged
over the fixture provider, and a negative case confirms that a call steered away from it fails the
contract. No upstream inference occurs. The sanitized report is in
[`test/fixtures/harness-isolation-results.json`](../test/fixtures/harness-isolation-results.json).

Earlier zero-cost OAuth probes on the same Claude version reached invalid-model responses with
`apiKeySource: none`, no tools/MCP/hooks or memory field, and zero usage/cost. That evidence
supports retaining subscription authentication; it is not a successful inference test or a fresh
account availability check. Managed policy and future CLI versions can change the effective
boundary.
