# Codex tool item captures

- `codex-mcp-tool-success.json`, `codex-tool-call-success.json` and `codex-web-search-success.json`
  were captured on December 24, 2026 with codex-cli 0.180.0 (the `version` field in each file), the
  newest version in `testedHarnessVersions.codex`. The same check, run with
  `npm exec --package @openai/codex@0.157.1 -- node test/harness-contract.mjs --tools`, also passes
  on 0.157.1 and 0.160.0. Those versions differ in one point: they show no `tool_call` item, so the
  comparison leaves that type out and each case checks the ones that are there.
- They are streaming captures (`codex exec --json`) of the repository's loopback-only fake Responses
  API with a fresh `HOME` and `CODEX_HOME`, a dummy key and `request_max_retries = 0`. No upstream
  request is made and nothing is billed.
- `codex-mcp-tool-success.json` proves the `mcp_tool_call` item. The scenario's `config.toml`
  registers `[mcp_servers.fixture]`, a dependency-free stdio server
  (`test/contracts/mcp-server.mjs`) with one read-only `echo` tool. Codex 0.160 defers MCP tools
  behind `tool_search`, so the fake API answers the first request with a `tool_search_call`, then
  calls `echo` by the namespace and name that Codex offered, then answers with
  `hello from captured codex`. The capture holds an `item.started` (`in_progress`) and an
  `item.completed` (`completed`) for the same item id with `server: "fixture"` and `tool: "echo"`.
  On 0.180.0 the search shows as an `item.completed` with `type: "tool_call"` and
  `tool: "tool_search"`. It does not count as a tool use, because it only finds the tool that
  `mcp_tool_call` then calls.
- `codex-tool-call-success.json` proves the `tool_call` item of a tool that has no item type of its
  own. The fake API calls `view_image` on a small image in the working directory. The item holds
  only its id and `tool: "view_image"`, as an `item.started` and an `item.completed`, and counts as
  one tool use. Some tools, such as `list_agent_models`, show only the `item.completed`.
- `codex-web-search-success.json` proves the `web_search` item. `web_search = "live"` in
  `config.toml` makes Codex offer the hosted tool with `external_web_access: true`, which the
  capture asserts on the request. The fake API streams a `web_search_call` (added, then done with a
  `search` action). Codex emitted an `item.started` with an empty query and an `item.completed` with
  the query `quiet-choir contract fixture`. Both carry the item id `item_0`, and the id `ws_fixture`
  of the API item in `call_id`. Up to 0.172.0 Codex wrote both ids under the key `id`, so a JSON
  parser saw only `ws_fixture`.
- Sanitization: the temporary directory, the repository root and the Node executable path are
  replaced with `/fixture`, `/repo` and `/fixture/node`, UUIDs with a fixed value, loopback ports
  and fake keys with fixed values. The captures hold none of these paths, and every byte was
  reviewed.

The `--tools` job asserts the pairing and item fields above, that the built `HarnessStream` counts
exactly one tool use, that a tool search has no other item shape, and, without `--refresh`, that the
event and item types match the checked-in capture. A change in Codex's item shapes therefore fails
the run.

The job's `codex-web-search-modes` case has no capture. It sends one restricted call per `webSearch`
mode and reads the tools of the request. On 0.157.1, 0.160.0 and 0.180.0 (December 24, 2026),
`disabled` offers no `web_search` tool, `cached` offers it with `external_web_access: false`, `live`
with `external_web_access: true`, and a call that sets no mode gets what `cached` gets.

Refresh with `npm run build && npm run test:contract -- --tools --refresh`, review the files, and
run `npm run test:contract -- --tools` once more. `test/harness.test.ts` replays these files through
`HarnessStream` and `CodexProtocol` without the CLI.
