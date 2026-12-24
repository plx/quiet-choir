# Review instructions: check scripts

The scripts here are CI gates: `check-skills.mjs` and `skill-markdown.mjs` (skills:check),
`check-durability-lint.mjs` (durability:check), `rehearse-packages.mjs` with
`rehearsal-repository.mjs` (packages:rehearse) and `run-cli-smokes.mjs` (test:cli). A gate that
stops failing is worse than no gate, because the repository then relies on a check that no longer
runs.

## Important here

- A gate that can pass vacuously: a glob, directory listing or filter that silently matches nothing,
  an empty corpus or case list that is not itself an error, a skipped item that is not reported, or
  a caught error that is logged instead of failing the run. Check what happens when the input the
  gate expects is missing.
- A gate that rewrites what it checks. Comparison and rehearsal checks run in check mode and must
  not refresh reports, fixtures or hashes as a side effect.
- A smoke runner change that shares a state directory between smokes, passes the caller's
  `QUIET_CHOIR_*` variables through, or drops the check that the real state directory gained no
  entries.
- A rehearsal or package table (`PACKAGES` in `rehearse-packages.mjs`) that no longer lists a
  package under `packages/`, or that relaxes a fixture rule (unused fixture rules, unexpected
  command failures, step order).

## Also check

- `rehearse-packages.mjs` and `run-cli-smokes.mjs` run at most four CLI processes at once. Starting
  every rehearsal together used about 14 GB and cost the package job its 16 GB runner, so a change
  that raises or removes the bound needs a measurement.
- Markdown handling in `skill-markdown.mjs` is hand-written. Past reviews confirmed regular
  expression bugs in link and fence parsing here. Check changes against fenced and indented code,
  reference-style links, angle-bracket destinations and HTML links.
- Every failure path ends with a non-zero exit. A promise that is never awaited, or a `.catch` that
  only logs, lets the gate exit 0.

## Do not report

- Injection or sanitization findings on these scripts' inputs. They read the repository's own files,
  and their output is not rendered or served.
