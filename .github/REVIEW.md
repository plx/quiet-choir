# Review instructions: CI and repository automation

## Important here

- A third-party action referenced by tag or branch instead of a full commit SHA. Every `uses:` pins
  a SHA with the version in a trailing comment, as the existing workflows do.
- Wider token permissions than the job needs. Workflows default to `permissions: contents: read` (or
  `{}`), and only the job that needs more asks for it (`pages: write` and `id-token: write` for the
  Pages deploy, `security-events: write` for CodeQL). A workflow-level write permission, or a new
  `pull_request_target` or `workflow_run` trigger that runs code from a pull request with secrets or
  write access, is Important.
- `actions/checkout` without `persist-credentials: false`.
- A required gate removed or made non-blocking (`continue-on-error`, `|| true`), or a coverage
  threshold enforced nowhere. Coverage thresholds apply only in the `coverage-gate` job; the shard
  jobs turn them off on purpose.
- quiet-choir supports one Node.js line. The test suite runs once, on Node 26 under coverage, and
  the CLI smokes run on both the `engines.node` floor (`26.2.0`) and the newest 26.x, because
  loading a workflow's own modules has broken on point releases in both directions. Dropping either
  smoke leg, or a smoke floor that no longer equals the `engines.node` floor, is Important; no test
  compares them.
- A removed "left no real quiet-choir state" step after a job that runs tests or smokes.

## Also check

- Raising a job's `timeout-minutes` adds or updates its `# measured:` comment with the new evidence,
  as the test, smoke, coverage and package jobs do. A raise without a measurement, or a comment
  whose numbers the change made stale, is a finding.
- `merge-dependabot.yml` runs main's own script and never a pull request's code. A change that
  checks out a pull request there, merges without the head SHA whose checks were read, or drops a
  name from the script's required checks is Important.
- `dependabot.yml` keeps the pin policy in `CONTRIBUTING.md`: `@types/node` major and minor updates
  ignored, `vitest` and `@vitest/*` grouped together and listed before the broader groups (the first
  matching group wins).

## Do not report

- Repetition of the checkout, setup-node and `npm ci` steps across jobs. Each job is deliberately
  self-contained.
- Routine Dependabot bumps of a pinned action SHA together with its version comment.
