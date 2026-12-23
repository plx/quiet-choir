# 0070: Prune settled leftover launch directories on request

- Status: accepted
- Issue: #462 (found while implementing #261)
- Amends: [0050](0050-select-runs-for-prune-conservatively.md) (what prune selects) and
  [0055](0055-remove-leftover-launch-directories.md) (which left a bulk removal undecided)

## Context

A `workflow start` that fails before its run record exists leaves `<runId>/launch/` with the
runner's log. `workflow list` reports it once its runner has exited, and `workflow rm ID` removes it
(0055). Prune selects runs by their records (0050), so it never saw one, and a project with many
failed starts needed one `rm` per ID.

Prune already removes something other than a run: it finishes interrupted flat-run removals in every
container it scans, whatever the filters, through the finisher that rm uses and never through
`removeRun` ([0061](0061-finish-interrupted-flat-run-removal.md)). A leftover launch is different,
because its log can be the only evidence of why a start failed. Sweeping it must be asked for.

## Decision

`workflow prune --leftover-launches` also removes the leftover launch directories of the scanned
containers. Without the flag prune behaves as before.

- **It adds to the selection and filters no run.** It satisfies the rule that a prune needs at least
  one filter. Alone it selects no run: the default of all three statuses applies only when
  `--older-than`, `--status` or `--missing-cwd` is given. The plan says so with an empty `statuses`,
  which the executor accepts only with this flag.
- **Only `--older-than` narrows leftovers.** It compares the newest modification time of the launch
  files, the `newest` that `workflow list` reports. `--status` and `--missing-cwd` describe a
  record, which a leftover does not have. `--all` and `--state-dir` choose the containers, as for
  runs. So `--leftover-launches --older-than 7d` removes leftovers older than seven days and also
  the finished runs that `--older-than 7d` selects by itself.
- **The removal is rm's.** Prune calls `removeLaunchLeftover` directly for each leftover it scanned,
  oldest first, one at a time. That judges every launch by the 0055 rule, refuses a held lock, takes
  the legacy guard and checks again under it. It cannot remove a run, so an ID that a run took after
  the scan is refused (`run.exists`), where `removeRun` would judge and remove the new run.
- **What stays is reported.** A leftover whose start may still be running is listed as skipped with
  the reason `active` (`run.active`). `workflow list` omits such a leftover, but an operator who
  asks prune to remove leftovers should see why one remains. A held guard is `locked`, an ID that
  became a run, or whose directory another failed start wrote to after the scan, is `changed`, one
  that is gone is `gone`, and another failure is `storage`. The batch goes on.
- **The result keeps runs and leftovers apart.** `leftoverLaunches` is `{removed, skipped}`, with
  the entries that `workflow list` prints and, for a skipped one, `reason`, `code`, `message` and
  `details`. `bytes` stays the sum of the removed runs. An interruption reports the leftovers
  already removed in `error.details.leftoverLaunches`.
- **It runs before the project roots.** Prune removes leftovers after it finishes interrupted
  removals and before it removes runs. The roots of 0051 are judged last, so with
  `--missing-cwd --all` a stale root whose `runs/` held only a leftover can go too, and the dry run
  predicts it.

## Consequences

- A sweep deletes the logs of failed starts. Read them first, or pass `--older-than`.
- A leftover that rm keeps in flight for good, such as one with a damaged runner record or a runner
  on another host, is skipped by every prune and still needs removal by hand (0055).
- The default selection, the exit codes and the storage format are unchanged.
  `workflow.prune.result` gains `leftoverLaunches` and `filters.leftoverLaunches`.
