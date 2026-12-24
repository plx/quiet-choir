# The project file `quiet-choir.json`

A repository can commit one file, `quiet-choir.json`, at its root. It says how a new checkout of
this repository becomes ready to work in, so nobody has to repeat a flag for every run:

```json
{
  "version": 1,
  "hooks": { "worktree.created": "npm ci" }
}
```

A run starts the command only after a person approved its exact text on this machine:

```sh
quiet-choir configuration approve
```

The CLI reads the file for `workflow execute`, `start` and `resume`, for `answer --resume` and for
`tick`. A program that calls `runWorkflow` gets nothing from it: use `RunOptions.hooks` and
`RunOptions.worktrees` there. What a hook is, and which checkouts it prepares, is in
[new checkouts](worktrees.md#prepare-new-checkouts).

## What may stand in it

| Key                      | Value                                                            |
| ------------------------ | ---------------------------------------------------------------- |
| `version`                | `1`. Required                                                    |
| `hooks.worktree.created` | A shell command: one line of 1 to 500 printable ASCII characters |
| `worktrees.files`        | Only `"off"`: do not copy ignored files                          |

- **The command is short on purpose.** A person has to read all of it before the approval, so it
  cannot hold a line break, an invisible character or a letter that looks like another one. Put
  longer work into a script in the repository.
- The command runs with `sh`, and with `cmd.exe` on Windows. A mixed team needs one that works in
  both, such as `npm ci`.
- `"files": "off"` helps when the repository has a `.worktreeinclude` for another tool and its
  developers do not have waft. The file cannot switch the copying on.
- **A wrong file stops the run at its start** (`usage.project_config`, exit 2): an unknown key, a
  wrong value, a missing `version`, broken JSON, a link, or more than 64 KiB. A typing mistake would
  otherwise mean agents that work without dependencies. Nothing is saved then, and a run that you
  resume stays as it was.
- There is no key for grants, tools, sandbox settings, models, limits, paths of agent programs,
  `--notify-command`, or a switch for another layer. The file may ask for work in a new checkout. It
  may not give an agent more rights or spend more money.
- The command is committed, and saved with every run. Keep secrets out of it.

## Which file counts

The one at the root of the checkout in which the run works, as it is on disk, also with changes that
are not committed. So you can try a change in a branch or in a linked worktree. A resume and `tick`
use the directory of the run, not the one where you type the command.

- A file in a sub directory is not read. If the run works there and the root has no file, that is an
  error, with the place to move it to. If the root has one too, the run only warns.
- The file is read once, at the start. If an agent edits it, the running run does not change, and
  the next execution sees the edit.
- Without a file of that name in the directory or one of its parents, no Git process starts for it.
- If a step starts from an old commit that has no lockfile yet, `npm ci` fails there. Write
  `[ ! -f package-lock.json ] || npm ci`.

## Which layer counts

For each setting, the last layer that sets it wins. "Nothing" is a value too.

| Order | Layer    | Where                                       | What it is for                                    |
| ----- | -------- | ------------------------------------------- | ------------------------------------------------- |
| 1     | default  | built in                                    | copy ignored files if there is a list; no command |
| 2     | project  | `quiet-choir.json`                          | what every checkout of this repository needs      |
| 3     | workflow | `worktrees` and `hooks` in `defineWorkflow` | what this workflow needs instead                  |
| 4     | options  | `RunOptions`                                | the same, from a program                          |
| 5     | flag     | `--worktree-files` and `--hook`             | what you want for this run                        |

So at most one setup command runs. `npm ci` in the file and in the workflow runs once, and
`--hook 'worktree.created=pnpm install'` replaces both. When a command of the file is replaced, the
run says so at its start:

```
npm ci from /home/me/app/quiet-choir.json does not run: --hook replaces it.
```

- `--hook worktree.created=` goes on without the command, and keeps the rest of the file.
- `--skip-config project` leaves out the whole file, which is then not opened. It helps against a
  broken file, or one with a higher version. It also drops the file's `"files": "off"`. The flag is
  saved with the run and repeated in printed resume commands; `--skip-config none` takes it back.
- With a fixture harness only `RunOptions` and the flags count. The file is not read, so tests need
  no approval.

`workflow inspect` shows the value that counts, its source and the approval:

```
Worktree files: off (/home/me/app/quiet-choir.json)
Hook worktree.created: npm ci (/home/me/app/quiet-choir.json, approved 2026-12-24)
```

## Approval

Someone who clones a repository and starts a run would otherwise execute a stranger's command. So
the command needs an approval, which is for three things together: the repository, the setting
`hooks.worktree.created`, and the exact text.

- One changed character in the command asks again. A new layout of the file does not.
- All linked worktrees of a repository share the approval. A second clone, a copy and a moved
  directory ask again. So does a fork that you clone to the same path: the approval writes a random
  ID into the Git directory (`.git/quiet-choir/repository-id`), and a clone never brings it along.
- There is one approval per repository. A new one replaces the older one, so a command that you gave
  up does not come back with an old branch. If two branches have different commands, you approve
  again when you change between them, or start one with `--hook`.
- A command from `--hook`, `RunOptions` or a workflow file needs no approval. It is your own.

### Without an approval

The command never runs. The run says so at its start, and goes on. It stops when it needs its first
new checkout, before that checkout is made and before the agent starts. Earlier steps are saved. If
you approve while they work, the run does not stop at all. Afterwards, `workflow resume` continues
it. A dry run never stops, but its report warns when the real run would.

A run never asks a question. `workflow start` prints the notice too, and its JSON has it in
`notices`. `tick` leaves a run that already has checkouts waiting (`configuration` in its `skipped`
list), and the first tick after the approval continues it. It resumes a run without checkouts,
because many never make one. If that run then needs one, it fails, and you resume it yourself after
the approval.

### What an approval does not cover

**It is for the text, not for what the text starts.** The files in the checkout can decide that:

- `npm ci` runs the install scripts of the commit in the checkout, for example of a stranger's pull
  request.
- A sandboxed agent can add an install script to `package.json`. A later step that starts from its
  snapshot runs that script with your rights, outside the sandbox.

[The hook](worktrees.md#the-hook-worktreecreated) lists what helps: `npm ci --ignore-scripts`, an
install only for commits of the main branch, or a container.

### The commands

| Command                                        | What it does                                                                                                                              |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `quiet-choir configuration approve [PATH]`     | Shows the command of the repository at `PATH` (default: here) and asks. Exit 0 if it is approved in the end or there is none, otherwise 1 |
| `quiet-choir configuration approvals [--json]` | Names the file with the approvals and lists them: repository, command, date, and whether each still counts                                |
| `quiet-choir configuration revoke [PATH]`      | Removes the approval, also of a repository that is gone. `--all` removes every one. Exit 1 if Git cannot name the repository of `PATH`    |

- `approve` needs a terminal that was not opened from an agent session. Only the answer `yes`
  approves, and exactly the text that it showed is saved.
- An approval is listed under its repository, not under the linked worktree in which you gave it.
  `revoke` takes any directory in the repository. If you deleted the directory, name the repository
  as `configuration approvals` lists it.
- A revoke works at once: a run that is working stops at its next new checkout. A command that is
  already running goes on; stop it with `workflow cancel`. A checkout that is already prepared stays
  in use.
- Each approval is one `approval-<hash>.json` under
  `${XDG_STATE_HOME:-~/.local/state}/quiet-choir/`, whatever `--state-dir` says. An approval whose
  file cannot be read does not count, and the message says why. A new approval replaces the file,
  and a revoke removes it. cron often has another `XDG_STATE_HOME` than your shell, so the message
  of `tick` names the file that it looked for.

### CI and cloud sessions

There nobody has a terminal. Pass the command yourself:

```sh
quiet-choir workflow execute --hook 'worktree.created=npm ci' ticket.workflow.ts
```

There is no `--yes`, and no variable that trusts everything.

### If you are an agent

Do not approve the command, and do not pass it with `--hook`, unless your user has seen it and told
you to. `configuration approve` refuses without a terminal, and where `CLAUDECODE`, `CLAUDE_PID`,
`AI_AGENT`, `CODEX_THREAD_ID`, `CODEX_SESSION_ID`, `CODEX_TURN_ID` or `QUIET_CHOIR_RUN_ID` is set.

This protects against accidents and against a helpful agent. It does not stop an agent that wants to
get around it: that agent has your user account, and could run `npm ci` itself. An agent in a `tmux`
that you opened before it has a terminal and none of these variables. If a flag has the same text as
a command that nobody approved, the run and `workflow inspect` say so. The real limit is a sandbox
or another user account.

## Between two executions

Flags are saved with the run. The file is read again, because its usual reason for a resume is a
command that was wrong.

| What happened to the file                               | `resume`, `execute --resume`, `answer --resume`                                    |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Nothing                                                 | Goes on, without a question                                                        |
| A value that the run uses changed                       | Warns once, with the old and the new value. A new command needs its own approval   |
| It is gone, and the last execution used it              | Refused (`usage.project_config`). `--skip-config project` goes on without the file |
| It is gone, and the last execution used nothing from it | Goes on                                                                            |
| It is broken                                            | Refused                                                                            |

Finished steps replay without a checkout, so none of this touches them. The settings are not part of
a step's identity. `tick` skips a run that a resume would refuse, with the same message. A fork is a
new run and reads the file like one.

## Not there yet

A file of your own, for all repositories, is not read. It is meant for auditing and tracing, and
would get settings of its own, which no project file, workflow or flag can replace. See
[ADR 0073](decisions/0073-project-file-and-approval.md).
