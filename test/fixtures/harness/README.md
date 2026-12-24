# Harness failure captures

Captured during the September 26, 2026 runtime review, using Claude Code 2.1.283 and codex-cli
0.157.1. Each JSON file stores stdout/stderr bytes as strings, the observed exit code, and
expectations. Session IDs and UUIDs are replaced with a fixed UUID; tool IDs and local file paths
are replaced with fixture values. Protocol fields and error text are otherwise preserved.

- `claude-auth`, `claude-turn-limit`, `claude-budget-limit`, `claude-invalid-structured`: real
  Claude CLI against an isolated local fake Anthropic API. Invalid structured output retried until
  the turn limit. The reported costs come from fake token counts.
- `claude-unknown-model`, `codex-invalid-effort`: real CLIs with invalid model/effort settings,
  rejected before inference.
- `codex-rate-limit`: real Codex CLI against a local fake Responses API, reconnecting three times
  before emitting a terminal failure.

All seven captures in this list exited 1. See
[CONTRIBUTING](../../../CONTRIBUTING.md#harness-protocol-captures) for refresh instructions. Tests
replay them locally through fake executables.

`codex-auth`, `codex-rate-limit-429`, `codex-overloaded-500`, `codex-overloaded-503` and
`codex-unknown-model` hold what codex-cli 0.180.0 prints when the local fake API answers with HTTP
401, 429, 500, 503 (error code `server_is_overloaded`) and 404 (#900).
`codex-rate-limit-429-0-157-1` and `codex-unknown-model-0-157-1` are the same two cases on 0.157.1,
whose text differs; `--refresh` never rewrites these two. The other three messages are the same on
0.157.1. All seven exited 1.

`codex-usage-limit` and `codex-quota-exceeded` hold what codex-cli 0.180.0 prints for an HTTP 429 of
the type `usage_limit_reached` (a closed plan window) and `insufficient_quota` (#906). The start of
both messages is the same on 0.157.1 and 0.160.0.

`codex-context-window` holds what codex-cli 0.180.0 prints when the API says that the conversation
is too long for the model (`context_length_exceeded`, #23). The message is the same on 0.157.1.

`claude-structured-retries` holds what Claude Code 2.1.358 prints when the local fake API answers
with an invalid structured answer every time and the turn limit leaves room (#23): after the fifth
wrong answer it gives up with `error_max_structured_output_retries`, and exits 1. `harness-stream/`
has the same case as a stream.

`codex-login-expired` holds what codex-cli 0.180.0 prints when a ChatGPT login cannot be renewed
(#791): the fake API answers 401, and the fake login server refuses the refresh token as expired.
The login is made up. The message is the same on 0.157.1 and 0.160.0. `codex-not-logged-in` holds
what 0.180.0 prints without any login: one line on stderr and no event. It was captured with the
adapter's own arguments, a fresh `HOME` and `CODEX_HOME`, and no network. `--refresh` never rewrites
it, because an older version would call the real API there.

`claude-connection-lost` and `codex-connection-lost` hold what Claude Code 2.1.357 and codex-cli
0.180.0 print when the local fake API cuts the connection inside every answer (#950). The contract
job checks both, and other versions print the same or, for Claude Code 2.1.283, the same sentence
without the field `api_error`.

`claude-request-timeout` and `claude-stream-idle` hold what Claude Code 2.1.358 prints when the
local fake API never answers, and when it says nothing more after it began to answer (#962). The
contract job shortens the two limits to 3 s and 10 s. Only the first one has the field `api_error`.

`claude-no-network` and `claude-no-network-2-1-283` hold what Claude Code 2.1.357 and 2.1.283 print
in a network namespace without a route (`unshare -n`), with a fresh `HOME`, a dummy key and the real
API address, which they cannot reach. Each took about three minutes. `--refresh` never rewrites
them. Codex has no such capture, because without a network it never ends.

`claude-overloaded-500.json` and `claude-overloaded-529.json` are synthetic, not CLI captures: each
copies the `claude-api-error` envelope below and changes only `api_error_status` (500 or 529) and
the result text, which ends in `(synthetic)` so the files stay recognizable. They supply the
`overloaded` kind, which the local fake API has no case for. Both replay with exit 1, and
`--refresh` never rewrites them.

Every failure capture records `expected.kind`, the `HarnessError.kind` its envelope produces.
`npm run test:contract -- --refresh` computes it with the built `HarnessError`.

`codex-reconnect-success.json` is another real 0.157.1 capture from the same local fake Responses
API. The first SSE stream dropped; the CLI reconnected and exited 0 after completing the turn.
`codex-rate-limit.json` above supplies the contrasting reconnect-then-fail capture.

`claude-rate-limit-success.json` is a live capture from a Claude subscription (OAuth) login: one
Haiku call with no tools, `--output-format stream-json --verbose`, on 2026-10-03 (UTC) with Claude
Code 2.1.286 (#156). The reported cost is real but tiny. It is the only fixture with a
`rate_limit_event`: the local fake API cannot produce one, because under API-key auth Claude emits
no such event even when the unified rate-limit response headers are present (verified on 2.1.286).
Every session ID and UUID became the fixed UUID, the working directory and the socket and memory
paths became `/fixture`, the init line's slash commands, skills, agents and plugins were emptied,
the message and request IDs became `msg_fixture` and `req_fixture`, and the thinking signature
became `fixture-signature`. The `rate_limit_event` line is byte for byte as captured apart from its
`uuid` and `session_id`, and the result line keeps its protocol fields. `--refresh` never rewrites
it, and its `-success` suffix keeps it out of the failure enumeration.

`legacy-agent-checkpoint.json` was generated by quiet-choir commit `9400223` before warning support.
It contains a completed Codex step followed by a workflow-body failure, uses the synthetic cwd
`/fixture`, and originally proved warning support preserved fingerprints. Since checkpoint format 2,
it verifies version 1 inspection and explicit resume refusal without mutating the original bytes.

## Rehearsal corpus refresh

`npm run test:contract -- --refresh` refreshed the text/structured success captures for both
providers, `claude-turn-limit`, `claude-api-error`, `codex-invalid-schema`, and
`codex-reconnect-success` with Claude 2.1.283 and Codex 0.157.1. Each call used isolated native
configuration, fake keys, and the repository's local fake Messages/Responses server. The Codex
invalid-schema case exercises a real CLI receiving an API rejection; a fake server does not prove
provider schema acceptance. The Claude turn-limit case loops on invalid StructuredOutput tool data
without exposing filesystem tools. Earlier historical failure captures above remain intact except
for the explicitly refreshed turn-limit/reconnect files.

`test/bin/fake-claude.mjs` and `test/bin/fake-codex.mjs` replay these files with their recorded exit
codes. They are repository tooling rather than an installed package subpath. Scenario routing and
argv logging are described in [workflow rehearsal](../../../docs/rehearsal.md).

`pre-rehearsal-checkpoint.json` was generated using parent commit
`ab4f6831033c487498a2ca282c906a18cc58906b`, before `HarnessRequest.call` or harness-kind provenance.
It has canonical cwd `/`, opaque fingerprint `rehearsal-compatibility`, a completed Claude text step
and a failed Codex text step. It independently verifies format-6 semantic replay compatibility and
cumulative attempt metadata. Local stack paths are sanitized to `/fixture`; it contains only
synthetic fixture data and is not an envelope.
