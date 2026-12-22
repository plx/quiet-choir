# Review instructions: workflow package declarations

A `*.quiet-choir` package is a directory whose every regular file is fingerprinted (ADR 0065,
`docs/packages.md`).

## Important here

- A fingerprint walk that covers less than every regular file under the root (only `node_modules`
  and `.git` are skipped), follows a directory symlink, or hashes with unbounded concurrency.
- `definePackage` or the manifest touching the disk. The manifest module is pure; the loader does
  the I/O.
- A package root that is not the directory the manifest was imported from, or `.js`/`.mjs` workflow
  modules accepted.
- A resumed package run whose module is not the one recorded as `launch.entrypoint`.
- A core runtime module importing the package area.
