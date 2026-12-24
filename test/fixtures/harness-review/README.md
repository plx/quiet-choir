# Codex review captures

`codex exec review` against the repository's loopback fake Responses API, which plays a scripted
model. No upstream request is made and nothing is billed. `npm run test:contract -- --review`
repeats the runs and checks them; with `--refresh` it rewrites the captures.

- `codex-review-findings`: the reviewer runs `git diff`, tries to write a file, which the read-only
  sandbox denies, and reports two findings. Codex 0.180.0.
- `codex-review-findings-0-157-1`: the same on codex-cli 0.157.1, the oldest tested version.
  `--refresh` never rewrites it.
- `codex-review-clean`: no findings, with `--commit` instead of `--base`.
- `codex-review-prose`: the model answers in prose. Codex prints it like a clean review and exits 0;
  only the empty verdict in the session file tells the two apart.
- `codex-review-usage-limit`: HTTP 429 of the type `usage_limit_reached`. Exits 1.

All of them print zero tokens in `turn.completed`, except the failed one, which prints none.

`sessions` holds what the adapter reads after the program ends: first the file of the thread, then
that of its review subagent. A real file also has Codex's own prompts, the commands and their
output. The capture leaves those lines out and keeps `session_meta` (only the fields that identify
the session), `token_count` and the end of the review. UUIDs are numbered, so the second file still
names the first. The repository is `/fixture` and the private home `/fixture/codex-home`.

The findings are made up by the scripted model. What a real model replies is not shown here;
`npm run experiment:review` writes captures of the same form from paid reviews.
`test/bin/fake-codex.mjs` replays these files, session files included, when it is called with
`review`.
