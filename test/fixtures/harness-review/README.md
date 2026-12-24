# Review captures

The code reviews of Codex and Claude Code against the repository's loopback fake APIs, which play a
scripted model. No upstream request is made and nothing is billed.
`npm run test:contract -- --review` repeats the runs and checks them; with `--refresh` it rewrites
the captures. The findings are made up by the scripted model. What a real model replies is not shown
here; `npm run experiment:review` writes captures of the same form from paid reviews.
`test/bin/fake-codex.mjs` and `test/bin/fake-claude.mjs` replay these files when they are asked for
a review.

## Codex: `codex exec review`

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

## Claude Code: `/code-review` through the `Skill` tool

Claude Code 2.1.358, unless the name says otherwise. The agent that starts the review and the
reviewer each have replies of their own.

- `claude-review-findings`: one finding of each severity. The reviewer runs `git diff`, tries to
  write a file, which Claude Code refuses, and passes on the line that `REVIEW.md` was not followed.
- `claude-review-findings-2-1-339`: the same on 2.1.339, the oldest version that can review. That
  version does not look twice. `--refresh` never rewrites it.
- `claude-review-clean`: an empty list without a fence, for one commit.
- `claude-review-low`: effort `low`, whose findings are lines of text.
- `claude-review-prose`: the reviewer answers in prose. Exits 0.
- `claude-review-api-error`: HTTP 529 for each request of the reviewer. Exits 0 with "success".
- `claude-review-usage-window`: HTTP 429 with the headers of a used-up five-hour window, for a
  subscription login (a fake one). Exits 0 with "success", and the text names no status.
- `claude-review-extra-usage`: the same window for an account that pays for extra usage. The
  requests are served, and the reviewer answers in prose. Exits 0.
- `claude-review-second-look`: the second look fails, and the first list is printed.
- `claude-review-closing-failed`: the list is there, and the closing reply gets HTTP 429. Exits 1.
- `claude-review-budget`: the dollar limit is reached before the review ends. Exits 1.

`stdout` has the lines that the adapter reads. The capture leaves out the other `system` lines, most
of the `init` line, which describes the installation, and the text of the review command itself. The
two commits are `111…` and `222…`; a replay puts in the arguments that it was asked for.
