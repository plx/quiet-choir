# Review instructions: process ownership

Process identity and ownership rules are in ADR 0013 and `docs/process-lifecycle.md`. Mistakes here
kill unrelated processes or leak live children after the runner dies.

## Important here

- Task input or stdin EOF written before the child's durable registration.
- An exit path (error, timeout, abort, output limit) that does not reap the process group.
- A signal sent to a process whose birth identity is unknown or does not match the recorded one; a
  reused PID must never be signalled.
- Ownership records dropped while reaping is uncertain, or a cleanup warning that discards a valid
  result.
- A registry write failure that becomes retry or settled data instead of a checkpoint failure.
- A deadline armed before stdin has finished draining, or escalation timers that can fire out of
  order (the backstop before the escalation it backs up).
- `shell: true` on a spawn. `runProcess` spawns an argv array with `shell: false`; a command that
  needs a shell says so explicitly in its request.
- Global signal handlers installed from this layer. Signal handling belongs to the CLI or the
  embedder.
