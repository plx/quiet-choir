# Review instructions: CLI launchers

`run.js` (built CLI) and `dev.js` (sources through tsx) call `requireSupportedNode()` from
`supported-node.js` before anything else loads. npm checks `engines.node` only at install, and
another `node` on `PATH` can start an installed CLI, so this gate is the only thing that stops
quiet-choir on an unsupported Node.js.

## Important here

- A static import of CLI or runtime modules in a launcher. Static imports are evaluated before the
  launcher's body runs, so they would load, and possibly fail obscurely, before the gate can refuse.
  The CLI is loaded with a dynamic `import()` after the check.
- `supported-node.js` importing anything but a Node built-in, or using syntax an older Node.js
  cannot parse. It must run on exactly the versions it refuses.
- A refusal that does not exit 78 with its reason on stderr and nothing on stdout, even with
  `--json`, as `docs/cli-contract.md` documents.
- A change to `inCaretRange` that no longer matches npm's caret semantics for the forms
  `engines.node` uses (a `^x.y.z` range, or several joined by `||`), without a matching case in
  `test/supported-node.test.ts`.
