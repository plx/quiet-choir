# Review instructions: Workflow Lab comparisons

Batch 02 (`batches/02-idiomatic-ports/`) is the active primitive regression suite; Batch 01
(`batches/01-direct-ports/`) is the historical baseline. `comparisons:check` already enforces the
source hashes, the `apiSnapshot` keys and hash, compilation of both batches, durability lint of the
ports, and `--check` equality of the generated reports. Do not report anything it would catch.

## Important here

- Any edit to `batches/*/originals/` or a batch `LICENSE`. They are byte-exact upstream copies; the
  original snapshots are never edited to manufacture equality with a port.
- A commit or `revision` key recorded in `apiSnapshot`. The repository squash-merges, so a recorded
  commit is orphaned once the PR lands.
- An existing batch changed to compare a deliberately different API or idiom. That belongs in a new
  numbered batch, with the existing batch IDs left intact.
- A port changed so that a fixture passes, where the change hides a behavior difference from the
  original instead of disclosing it in the port's notes.
- Credentials, the generated site output, or a new site identity committed.

## Also check

- A port change regenerates and reviews `verification.json` and `metrics.json` in the same PR, even
  for a formatting-only edit (Batch 02 metrics count Prettier-formatted lines).
- `notes.json` prose (`summary`, `preserved`, `changes`, `evaluation`) still describes the port as
  changed. Call counts are fixture-path observations, never measured cost or quality; flag prose
  that presents them otherwise.
- Counts and claims in `README.md` still match the batches after the change.

## Do not report

- Style, formatting or code quality in `originals/`. They keep the upstream harness dialect.
- `site/.openai/hosting.json`, which holds only the site identity.
- Defensive guards in Batch 01 ports that the notes already disclose.
