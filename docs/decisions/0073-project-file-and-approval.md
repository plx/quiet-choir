# 0073: Read a committed project file, and run its command only after an approval

- Status: accepted
- Issue: #773
- Amends: [0022](0022-runtime-owned-worktree-isolation.md) (the project layer is used now) and
  [0035](0035-sticky-launch-policy.md) (`--skip-config`)

## Context

What makes a new checkout usable, such as `npm ci`, is a property of the repository. Before this
decision it came from a flag that had to be repeated for every run, or from the workflow file, which
a general package cannot use because it does not know the repository.

A committed file solves that, and creates a new problem: whoever clones a repository and starts a
run would execute a command that a stranger wrote. An agent that runs the CLI must not wave it
through for its user either. The maintainer also expects more layers later: a project's
requirements, and a user's own file for auditing and tracing.

## Decision

The CLI reads `quiet-choir.json` at the root of the checkout in which a run works. It can name the
command for new checkouts and switch off the copying of ignored files, and nothing else.

### Layers

- **One rule.** The order is default, project file, workflow file, `RunOptions`, flag. For every
  setting the last layer that sets it wins, and "nothing" is a value. There is no exception, so
  there is always at most one setup command. `configuration-layers.ts` is the only place that knows
  this.
- **A user file is one more layer.** Its place is between the default and the project file, and it
  can give a personal default for the setup command. Auditing is another question than "how is this
  checkout made ready?", so it gets settings with other names, which only the user file may have.
  Then no project file, workflow or flag can replace an audit. The layers are named in the record,
  in `inspect` and in `--skip-config`, so nothing has to be renamed for it.
- **`runWorkflow` never looks for the file.** An embedded caller would otherwise run commands that
  it did not write.
- **With a fixture harness the file is not read**, as the workflow's own hook does not run then.
  Only what is given for the run counts.

### The file

- **The checkout where the run works, on disk.** It is the file that the user sees. The commit of
  the new checkout can come from anyone, for example in the review of a stranger's pull request.
- **Strict.** An unknown key is an error at the start (`usage.project_config`, exit 2). A typing
  mistake would otherwise pay for agents without dependencies.
- **A command is one line of printable ASCII, at most 500 characters.** One short rule excludes line
  breaks, terminal codes, invisible characters, look-alike letters and right-to-left scripts. There
  is one form, so one text to show and to compare: no argument list and no time limit.
- **No text of the repository is printed as it is.** Nobody has approved anything when these
  messages appear. Keys and directory names are JSON strings with everything outside printable ASCII
  escaped and cut after 80 characters; a refused command is not printed; Node's own JSON message is
  not used, because it quotes the file.
- **Git is asked without `GIT_*` variables.** A run that starts in a Git hook could otherwise read
  the file of one repository and the approvals of another. The runtime also compares the Git
  directory of its checkouts with the one that the file belongs to.

### Approval

- **What.** The exact text, the setting's name, and the repository. The repository is the real path
  of its Git directory and a random ID that the approval writes there. Both must match. The path
  alone would pass a fork that is cloned to the same place. A commit instead of the ID would do the
  same, because a fork has the history, and `git gc` can lose it. The remote URL is not used:
  everybody can write any URL into `.git/config`.
- **One per repository and setting.** A new approval replaces the older one, so a command that was
  given up does not run again with an old branch.
- **Where.** One `approval-<hash>.json` for each repository and setting in the user's state
  directory, whatever `--state-dir` says. In one shared list, an approval for one repository could
  bring back what a revoke for another one had just removed, unless both took a lock. The text is
  saved and not a hash, so that a list can show it. The files have no check of their owner: whoever
  can write there can change run records, which already start code.
- **When.** The one function that starts a hook first checks the approval of exactly the text that
  it is about to start. So a revoke works at once, and a checkout that is half prepared is checked
  again. The same check before `git worktree add` only saves work. There is no check at launch: many
  runs never make a checkout, and an approval that comes while the first steps work is in time. The
  run says at its start what is missing.
- **A refusal is a configuration failure**: never retried, never settled.
- **Who.** `configuration approve` needs a terminal, and refuses where a variable shows an agent
  session. The approval is not in `next`, the list of commands that agents run, and every message
  speaks to agents. This stops accidents and helpful agents. It does not stop an agent that wants to
  get around it, because that agent has the user's account.
- **No `--yes`.** CI and cloud sessions pass the command with `--hook`. A flag is the operator's own
  command. If its text is the one that nobody approved, the run and `inspect` say so.

### Resume and tick

Flags are saved, the file is read again. A changed value is a warning. A missing file that the last
execution used is an error, as for a fixture in 0035, because the agents would work without what it
asked for. No execution takes a command from the record.

`tick` leaves failed runs alone, so it must not fail a run that waits. Before the resume it reads
the file, takes the workflow's own values from the record, and skips the run (`configuration`) if
the file would be refused, or if the run already has checkouts and the command is not approved. A
run without checkouts is resumed: holding it back would also stop runs that never need one.

## Consequences

- A repository writes its setup once, and every workflow and package uses it. A package that only
  reads its checkouts sets the hook to `null`.
- Every user approves each command once per clone, and again after a change.
- A run can stop after some paid steps if nobody reads the notice. Their results are saved.
- Two branches with different commands ask again at each change.
- The approval is for the text, not for what it starts: `npm ci` runs the install scripts of the
  checkout, which a stranger or an agent can have written. The guide says this next to each way to
  set a hook.
- The record's schema revision is 33, for `skipConfig` in the launch policy.
