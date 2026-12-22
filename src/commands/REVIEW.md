# Review instructions: oclif commands

Commands are thin, filesystem-discovered adapters (ADR 0001). Each one parses arguments into a
plain-data plan, hands it to an executor, and renders the plain-data result.

## Important here

- Decision logic, filesystem work or run-state handling written in a command instead of the
  executor, where an embedded caller or another command would not get it.
- A plan or result type that carries a live object (error, compiler object, handle, logger,
  callback, class instance).
- A new or changed flag, exit path or JSON field without the matching update to
  `docs/cli-contract.md` and the skill's CLI reference.

## Do not report

- oclif boilerplate repeated across commands (static `flags`, `args`, `description`, `examples`).
