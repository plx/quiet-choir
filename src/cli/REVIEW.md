# Review instructions: CLI presentation and launch

`docs/cli-contract.md` is a contract that scripts and agents depend on. A change here that alters an
exit code, a JSON shape, the stdout/stderr split or the `next` commands without updating that
document and adding a `CHANGELOG.md` entry marked as a contract break is Important.

## Important here

- An exit code outside the `workflowExitCodes` table in `workflow-errors.ts` (the one documented
  exception is the launcher's 78 for an unsupported Node.js, raised before the CLI loads), exit 1
  without a saved failed run, a storage failure that does not exit 74, or a failure checkpoint
  fabricated by the CLI.
- In JSON mode, stdout carrying anything but one single-line JSON document, or a document truncated
  before exit. Logs, warnings and workflow output go to stderr.
- A run document that re-adds the full `run` record to the compact form (ADR 0034) without `--full`.
- A `next` entry that is not a runnable `{why, argv}` argv array, or an emitted command that carries
  `--harness-config`.
- A printed command (a `next` entry or a hint in a message) that does not use the invocation's
  launcher from `launcher.ts`. Bare `quiet-choir` is right only when a `PATH` lookup resolves to the
  same file and the first `node` on `PATH` is the running one; otherwise the command must be
  `[execPath, realpath(bin/run.js)]`. A bare command can land on another Node.js that the launcher's
  version gate refuses.
- A signal path that aborts the run with anything but a `RunInterruptedError` (`signals.ts`). Only
  that reason makes the runtime save a resumable suspension after the drain (ADR 0029). Signal
  handling stays here, never in the core, and live supervision stays out of plain-data plans.

## Also check

- New or changed behavior has a CLI smoke (`test/*smoke.mjs`, discovered automatically) or a test
  through the `cli` fixture, not only an executor unit test.
