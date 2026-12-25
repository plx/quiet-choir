# 0031: Private CODEX_HOME for instruction-free Codex calls

- Status: accepted
- Issue: #130
- Builds on [ADR 0023](0023-restricted-harness-configuration.md) (resolve restricted configuration
  before identity) and the instruction detection added by #129.
- Amended by #227: codex-cli 0.160.0 also loads skills under `$HOME/.agents/skills`, the project's
  `.agents/skills` from the Git root to `cwd` and `<cwd>/.codex/skills`. The private home does not
  remove them, so `'none'` no longer makes results independent of who runs a workflow; it removes
  the `AGENTS` files and `CODEX_HOME` skills only. See [harness isolation](../harness-isolation.md).
- Amended by #435: `'none'` also passes `--config skills.include_instructions=false`, which removes
  the skill listing of every root from the request, including the three roots of the #227 amendment
  (measured on codex-cli 0.157.1 and 0.160.0). The mode owns that config key as it owns
  `project_doc_max_bytes`, so a whole `skills` table is refused too; `skills.config` stays usable. A
  private `HOME` was rejected: it would reach only `$HOME/.agents/skills`, not the project roots,
  and it would change Git and SSH behavior inside the call. One path stays open, so `'none'` is
  still not a guarantee that results are independent of who runs a workflow: a prompt that contains
  `$skill-name` loads that skill's body from any of the three roots unless `skills.config` disables
  the file. The step identity is unchanged.
- Amended by #670 on 2026-12-24: a Codex review runs in a private home too, because the adapter
  reads the session files that Codex writes there
  ([ADR 0072](0072-run-a-harness-review-as-a-call.md)). With `instructions: 'native'` that home also
  holds copies of the user's `AGENTS.md` and `AGENTS.override.md`. The write-back and the lock are
  the same.
- Amended by #23 on 2026-12-24: when a later attempt may go on with the conversation, `sessions` in
  the private home is a link to the real home's folder
  ([ADR 0074](0074-continue-the-last-session.md#amendment-codex-calls-with-instructions-none)). That
  folder holds no instructions, and it is created when it is missing. When Codex could not write
  there, there is no link and the call has a warning. A review has no such link.
- Amended by #229: a lock file that is not a valid owner record (corrupt, or another user's file) is
  reclaimed once it is older than 60 s, instead of making every call wait out the timeout.

## Context

Restricted Codex calls pass `--ignore-user-config --ignore-rules`, yet codex-cli 0.157.1 still reads
the user's `CODEX_HOME/AGENTS.md` (or `AGENTS.override.md`), the descriptions of
`CODEX_HOME/skills`, and project `AGENTS.md` files from the Git root down to `cwd`. Results
therefore depend on who runs a workflow. There is no Codex flag that skips user-level files, and
`CODEX_HOME` also holds the credentials (`auth.json`) that Codex may refresh during a call. The
doctor already probes with a private copy of the home, but it never writes back, so a token
refreshed during an ordinary call would be lost.

A zero-cost probe against the local fake Responses API showed that `project_doc_max_bytes=0`
(spelled `--config` or `-c`) removes the project canary but not the user `AGENTS.md` or skill, and
that a private home holding only `auth.json` removes those as well.

## Decision

Codex calls accept `instructions: 'native' | 'none'`. `'native'` is the default and changes nothing.

**Plan and materialization.** `planInvocation` stays pure. For `'none'` it adds
`--config project_doc_max_bytes=0` after the isolation flags and marks the plan with
`codexHome: 'private'`, which dry-run and rehearsal plans show next to the argv.
`materializeInvocation(plan, request, { codexHome })` creates the private home and returns an `env`
override (`CODEX_HOME`) that the native adapter applies after the scrubbed and edited child
environment. `codexHome` is the real home the child would otherwise use, so `env.set.CODEX_HOME`
still chooses where authentication comes from. A private plan without a source home is refused
rather than falling back to the inherited home.

**The private home.** A fresh `mkdtemp` directory (0700) holds only a 0600 copy of the real
`auth.json`, read through a symlink if there is one. Nothing else is copied. A missing `auth.json`
gives an empty home and no write-back. The bytes read at creation are kept in memory as the
snapshot. `dispose` settles if needed and removes the home on success, failure and cancellation.

**Write-back.** `settle()` runs once the child has exited and is idempotent. A pure function decides
what happens, from the snapshot, the private copy and the real file read under the lock:

- skip when the original was absent (never create or delete a real `auth.json`), the private copy is
  missing, unchanged, already equal to the real file, or not a JSON object (a write torn by a killed
  child);
- replace the real file when it still equals the snapshot;
- when the real file changed meanwhile, keep the one with the later top-level `last_refresh`; if
  either timestamp is missing or the real file was deleted, keep the real file. Both of these record
  a warning naming the path, never contents.

A replacement writes a temporary file in the target's directory with the original mode, fsyncs it,
renames it over `auth.json` and fsyncs the directory. The lock is a file in `os.tmpdir()` named from
a SHA-256 prefix of the real home's path, published complete by `link` from a private draft and
holding the owner PID, OS birth identity and a nonce. A lock whose owner is dead, or whose PID now
has a different birth identity, is moved aside and reclaimed (and put back if a live owner replaced
it meanwhile). Our own code never leaves an unparseable lock, so a lock file that is not an owner
record and is older than 60 s is moved aside the same way, with a warning naming it; a younger one
is waited on, and a valid live owner is never reclaimed whatever its age. A lock that cannot be
moved aside (another user's file in a sticky shared `/tmp`) fails fast with a warning naming the
path to remove. Acquisition waits about 10 s with backoff; on timeout the call records a warning
that the refreshed credentials could not be saved, naming the lock path, and leaves the real file
alone. The only change to the real home is the atomic replacement of `auth.json`. Settle warnings
join `response.warnings` on success and the `HarnessError` message (`Cleanup:`) on failure; they
never fail a valid result.

**Validation and identity.** `'none'` is rejected under `isolation: 'inherit'`: inherit loads
`config.toml`, which can carry instructions of its own, and copying it would not mean `'none'` while
dropping it would silently turn inherit into restricted. Under `'none'`, the `project_doc_max_bytes`
config key (and its parent-table aliases) is owned by the mode. Explicit config such as
`developer_instructions` stays allowed and is the deliberate way back in. `instructions` is not a
capability field: it removes context and never grants access, so it does not change the access
class, call sites may set it under `strictProfiles`, and Claude rejects it. `legacyAgentIdentity`
filters `instructions: 'native'` like `sandbox: 'read-only'`, so unset and `'native'` produce the
same digests as before and `'none'` adds one `option.instructions` component.
`RequestSummary.instructions` records the resolved value for Codex; the additive field needs no
`formatVersion` bump.

## Consequences

- A workflow author can get reproducible, instruction-free Codex calls without editing the user's
  home. The restricted default is unchanged; making `'none'` the default is a separate decision.
- The lock coordinates quiet-choir processes that share a temporary directory. A plain `codex` run
  refreshing the same `auth.json` concurrently is covered only by the compare-and-swap re-read, and
  processes with different `TMPDIR` values do not share the lock. A general interprocess lock helper
  may replace it later.
- When two calls both refresh, only one credential set survives; the later `last_refresh` heuristic
  picks it and the other call warns instead of losing silently.
- Credentials stored in the OS keyring rather than `auth.json` are not copied; that setup is
  unverified.
- Each `'none'` call pays for a fresh home, and Codex writes its own state there, so every call has
  a new installation ID.
- Run metadata detection still describes the real home from the first Codex call; per-call truth is
  `RequestSummary.instructions`.
