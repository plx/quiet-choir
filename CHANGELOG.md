# Changelog

## Unreleased — 0.0.0 prototype

- Let the agent hand in every typed answer of Claude Code and Codex through the report tool, which
  checks it in the session (#24; amends ADR 0071). `answerBy: 'report'` is now the default. A paid
  test had to show first that real agents use the tool: 10 of 10 calls were accepted, each after one
  refused report that the agent corrected in the same session.
  - **What you may have to change.** `answerBy: 'native'` on a call keeps the program's own
    structured output. Use it for many short Codex calls with a simple schema, because on Codex each
    report costs one more request to the model (on Claude Code none). A role whose `disallowedTools`
    take the tool away, such as `mcp__*`, and a Codex `config` with `hooks` are now refused for a
    typed call before anything starts; the message names both ways out. In a fixture file, `text` is
    no longer the answer of a typed call: use `output`. An adapter of your own in the place of
    Claude Code or Codex, such as a fake in your tests, now gets report calls when its `kind` is
    `'cli'`, `'fixture'` or `'dry-run'`: hand the answer to `invocation.report`, or give it another
    `kind` or none. The Codex option `structuredOutput` now needs `answerBy: 'native'` on the call;
    without it, the option has no effect.
  - No step identity changes. Finished steps replay, and an unfinished step goes on with its last
    session, whichever way that one answered.
  - `CliHarness`, `ClaudeAdapter`, `CodexAdapter`, fixtures and dry runs have the new default. Your
    own adapter in their place still gets `'native'` calls when it has no `kind` or one of its own.
  - Most schemas with an asynchronous refinement are refused before the agent starts. Before, the
    call failed after the agent had done its work.
  - `configuration doctor` offers the report tool in its argv probe, and fails the check when the
    program does not start it.
  - The guide says when native output is the better choice, and the new recipe
    [`agent-question`](examples/patterns/agent-question.workflow.ts) lets an agent ask a person
    instead of guessing, with a union in its own schema and `ctx.ask`.
- Go on with the last session of an agent call with a `worktree`, and of a Codex call with
  `instructions: 'none'` (#23; amends ADR 0074, 0022 and 0031). Both started again before.
  - **A `worktree` call goes on in the checkout that the session left**, with every file as it was.
    Nothing resets or prepares it again, and the snapshot has what all sessions of the step changed.
    An attempt that starts a new session still gets a clean checkout. It does so also when the
    checkout is gone, another step has used the handle since, a resume brings a new hook or files to
    copy, the session moved the working directory of its call, or an `access: 'read'` call changed
    its checkout; `newSession` says which. Set `retry: { maxAttempts, session: 'fresh' }` for a
    clean checkout on every attempt.
  - When the answer was good and Git could not capture the files, such as over a nested repository
    without a commit, the agent gets the error and can correct them. The attempt has the diagnostic
    `captureFailed`.
  - With `--worktree-keep none` a failed attempt's checkout now stays until no retry goes on in it.
    When the execution ends, it is removed with the conversation about it, and a resume starts
    again.
  - A Codex call with `instructions: 'none'` keeps the conversation of an unfinished step in the
    `sessions` folder of your own Codex home, like any other call. The rest of its private
    `CODEX_HOME` stays temporary. When that home is read-only, the call runs as before, with a
    warning, and a later attempt starts again.
  - A saved report counts also when its session had gone on with another one in the same checkout.
  - The new page [how agent work recovers](docs/agent-recovery.md) has the words, a table of
    failures with what recovers from each, and what Claude Code and Codex can do.
- Reset a `ctx.worktree` handle also when Git was killed there and left the lock of its index. Every
  later step on the handle failed with `index.lock: File exists` until someone deleted the file.
- Keep a checkout's own `.git` file (#967; amends ADR 0022). When a hook, a command or an agent
  copied a whole linked worktree into the checkout, its `.git` file came along, and the runtime's
  next Git command there detached the user's branch and replaced their index. The runtime now puts
  the file back first, with a warning.
- Undo what a failed step did inside a submodule before the next step on a handle (#961; amends ADR
  0022). Changed and new files in a submodule stayed, so the next step found half of a failed one.
  The reset of a `ctx.worktree` handle now covers every submodule with a checkout of its own there,
  at any depth. Ignored files stay, and so does what the copied files and the hook left. The reset
  also removes the uncommitted changes of a step that succeeded, because a snapshot holds only the
  commit of a submodule: the run now warns about them, also for a call with `worktree: true`. Let
  the agent commit in the submodule. A tracked file that the hook `worktree.created` changes in a
  submodule is put back with a warning; patch submodules in `worktrees.setup`. A submodule inside a
  submodule keeps its commit, with a warning, when its repository does not have the recorded one. A
  repository without `.gitmodules` runs no further Git command.
- Give a Claude call that ran into a time limit of Claude Code itself the kind `timeout` (#962;
  amends ADR 0007). It was `unknown`, so `retry: { on: ['transient'] }` did not repeat it. The
  adapter reads `request_timeout`, `no_response` and `stream_idle_timeout` in the field `api_error`,
  and `usage_limit_reached` as `rate-limit`. For a stalled answer Claude Code fills in no such
  field, so its sentence `API Error: stream idle: no bytes for ...` is read. Other values stay
  `unknown`. A failure that is already saved keeps its kind.
- Let a Claude call's `effort` win over `CLAUDE_CODE_EFFORT_LEVEL` (#959; amends ADR 0043). Claude
  Code takes that variable first, so on the machine of a person who had it set, a role with
  `effort: 'low'` ran at their level, and the attempt still recorded `low`. The variable is now
  removed from a call that names an `effort`, for itself or for one of its `agents`. Other calls
  still use it as the default. To keep it for a call with an `effort`, set it in the call's
  `env.set`. `CLAUDE_CODE_SUBAGENT_MODEL` stays: Claude Code uses it only for subagents that name no
  model.
- Start another session after a changed refinement (#958; amends ADR 0025). A step that failed twice
  in the same way was refused although the broken Zod refinement had been corrected, because a
  refinement is in no JSON Schema. A session from before the last accepted code change no longer
  counts as one of two equal failures. It still counts toward the limit of 3 sessions. After 3
  sessions, the message says that a changed refinement alone starts no new count.
- Go on with the last session of an agent step instead of starting again (#23; ADR 0074; amends ADR
  0002, 0005, 0007, 0024, 0025, 0027, 0043, 0049 and 0071). This is on by default for Claude Code
  and Codex, for a `retry`, a resume and `workflow tick`. The agent keeps what it read and did, and
  is told in a fixed message why its session ended, which rules its last answer broke, and to do
  only what is missing. How many attempts there are does not change. When a new session starts after
  all, `attemptHistory[].newSession` says why, such as a changed prompt, another version of the
  program or another `CODEX_HOME`. An attempt that ended before it began, such as over an expired
  Codex login, does not lose the session. Reviews still start again.
  - **The programs now keep the conversation of an unfinished step on disk**, in their own folders
    and readable by you only. It is deleted when the step is over and by `workflow rm` and
    `workflow prune`. `transcripts: 'off'` or the new `retry: { maxAttempts, session: 'fresh' }`
    keeps nothing. Set one of them where an attempt must not know the one before it.
  - Codex runs such a call without its memories, also with `isolation: 'inherit'`. Set
    `config: { 'features.memories': true }` if you need them.
  - An attempt records its own usage, not the running total that the programs print. A Codex attempt
    that was stopped now has its token count too.
  - A time or turn limit in a session that went on with another is no equal failure, so all three
    sessions of a step can run. A Codex conversation that is too long for the model now fails with
    kind `invalid-request` instead of `unknown`, and so does one that Codex cannot open.
  - `inspect` and `next` name the steps whose session a resume goes on with (`keptSessions`), and
    `rm` and `prune` report the deleted `conversations`.
  - For adapters: `sessionFiles`, `sessionUsage`, `invocation.keepSession`,
    `invocation.continueFrom`, and the conformance scenario `continue`. An adapter that does not
    declare `sessionResume: true` needs no change.
  - Run records use schema revision 39.
- Finish an agent step with the report that its last session left, without a new session (#23;
  amends ADR 0071, 0005, 0006, 0007, 0022, 0024 and 0025). This is for calls with
  `answerBy: 'report'`. A resume uses an accepted report when quiet-choir died, or could not write
  its own files, before the step was saved. After `--accept-code-change` it also uses a refused
  report that the current schema accepts, so a rule that was too strict costs nothing. Nothing else
  in the definition of the step may have changed. The files of a `worktree` call are captured from
  the checkout that the session left. The old attempt is completed, no session limit or cost cap
  applies, and a step warning says what happened. When an accepted report cannot be used, a run
  warning says why. `inspect`, `check-resume` and `next` name the steps with a saved report
  (`savedReports`). An attempt whose last report was refused now keeps that report as its `response`
  however the session ended; before, a session that ended at a limit kept its last message. A fork
  never uses such a report. Run records use schema revision 37.
- Name what really repeats an agent call after a saved limit failure (#944). The message of a
  `turn-limit`, `budget-limit` or `idle-timeout` failure always advised
  `--resume --profile <Role>.<limit>=<value>`. When `onError: 'return'` saves the failure, on the
  call itself or on a settled map or child around it, a resume replays it and never repeats the
  call. The message now says so and names a new run, or a fork with `--invalidate <step>`, with the
  higher limit. A call that fails the run keeps the old advice. Messages that are already saved stay
  as they are.
- Give a call that lost its connection the kind `network` (#950; amends ADR 0007, 0008, 0021, 0025
  and 0068). It was `unknown`, so `retry: { on: ['transient'] }` did not repeat it, and a settled
  map saved it as a final failure. `network` is one of the transient kinds and is in
  `std.patterns.throwOn`, so the patterns and packages fail the run instead of losing the answer,
  and a resume makes the call again. `guardFile` runs its body again after it. A session that lost
  its connection before any work does not count toward the sessions of its step. Claude Code names
  the reason in a field, or in a fixed sentence up to 2.1.290. Codex has fixed sentences for a
  connection that was cut. Without a network it waits forever, so a time limit that stops it there
  is `network` and not `timeout`. The decision provider `jevCompatible` reports it too. A workflow
  with its own list of kinds should add `network`. A failure that is already saved as `unknown`
  keeps that kind (record schema revision 38).
- Keep the result's own fields out of the record check of a dry run (#949). A `--dry-run` that
  stopped at a question or an unresolved wait said in `rehearsal.summary.warnings` that its record
  has fields that this build does not know: `pending` and `resumeCommand`. A completed dry run with
  a warning of its own said the same about `warnings`. The records were fine. Nothing else in the
  report changes.
- Never move a branch that a step checked out on a `ctx.worktree` handle (#948; amends ADR 0022).
  The reset before the next step was a plain `git reset --hard`. When a command or an agent had
  checked out a branch, the reset moved that branch in the user's repository, and its commits were
  then only in the reflog. HEAD is now detached first. The reset also puts a submodule back to the
  commit that the handle's snapshot records, so a failed step no longer leaves another one for the
  next step's snapshot. When the submodule does not have that commit, the run stops with a
  configuration error that says what to delete. No reset goes through a link into a submodule of the
  main checkout. The one after the hook `worktree.created` did, and it deleted open edits there.
  Such a link is now removed, with any version of Git; newer ones refused to reset the checkout. In
  a repository with submodules, the setting `submodule.recurse` no longer makes the steps on a
  handle fail.
- Give a `ctx.step` callback a time limit with `timeoutMs` (#955; amends ADR 0029). When it passes,
  the callback's signal aborts, its commands stop, and the attempt fails with kind `timeout`.
  `workflow tick` lets a callback with a limit finish after its `--timeout`, as it does an agent
  call or a command; one without a limit is still stopped and started again by the next tick. The
  check suites of `merge-down` and `execute-epic-ticket` now have a limit of 70 minutes, so a suite
  longer than tick's `--timeout` no longer starts again on every tick. The limit is not part of the
  step's identity. A running callback can now also start commands and report usage after another
  branch of the run has failed; both were refused before.
- Keep a run resumable after Ctrl-C or SIGTERM when its body replaces the interruption by an error
  of its own (#956; amends ADR 0029). Such a run was saved `failed`, and tick never resumed it. It
  is now `suspended` and due at once, and `cancelled` after `workflow cancel` or another abort of
  `RunOptions.signal`. This is the rule of tick's deadline. A step that had failed by itself still
  fails the run. A body that listens to `ctx.signal` and throws its own error on the abort no longer
  ends `failed` either. A child with `onError: 'return'` whose body did the same is saved
  `cancelled`, and no longer `failed`.
- Let the running sessions and commands of a `cancelSiblings` map finish when an item was only
  refused more work, because another branch had already failed the run (#964; amends ADR 0008). The
  refusal counted as the item's failure, so the map stopped its other items, and a resume started
  their agent sessions again. An item whose own step fails still stops them.
- Run a map item or a child again when it was refused more work because the run had already failed
  (#954; amends ADR 0008 and 0029). An item of an `onError: 'return'` map that caught
  `Workflow is closed` and returned a fallback was saved with the fallback, and a resume never ran
  the refused step. Such an item now stays unfinished, and so does a child. An item whose own step
  failed is still saved with that failure. The same now holds for an item that only waits for a step
  of another item or of the body when tick's deadline or a failure refuses or stops that step. Items
  that share the promise of an async helper of your own are not covered: run shared work before the
  map.
- Claim all completed work of an item that a `cancelSiblings` map with `onError: 'return'` cancels
  on a resume (#939; amends ADR 0008). Two kinds were still missed, and every resume of such a run
  failed with `Replay skipped`: work that the item ran through a `ctx.within` view bound outside the
  map, and a child frame with a long ID that ran no step. Steps, settled maps and child frames now
  record which items launched them (`launchItems`, record schema revision 35). Older records resume
  as before. A run that was interrupted with such work before this change still needs a fork. A step
  that several items share through such a view belongs to the item that launched it, now also when
  that item is cancelled: a resume refuses a later call of it with `Duplicate step ID`, so run a
  shared step before the map.
- Send the original request again when a decision transport changed its own (#937). Every attempt of
  `ctx.decide` got the same `state`, `questions` and `body.state` objects, so what a custom provider
  changed in them reached the next attempt, and a change of the questions reached the check of the
  answer. Each attempt now gets its own copy. `jevCompatible` does not change its request.
- Repeat a GitHub write under the recommended retry when a retry helps (#935; amends ADR 0046). With
  `retry: { maxAttempts: 3, on: ['process', 'timeout'] }`, `pr.merge` and `pr.close` failed at once
  on errors that say "a retry finds the merge" or "a retry reads it again", because these had kind
  `unknown`. A merge or close that GitHub does not report yet is now kind `timeout`. An HTTP error
  that `pr.merge`, `label.ensure` or `issue.removeLabels` reads itself is kind `process`. A 4xx
  other than 408, 409 and 429 stays `unknown`, so the filter does not repeat it. The guide now
  recommends the same retry as the API comment. A retry without `on` works as before.
  `workflow inspect` no longer prints `Command exit: unknown` for an error that a step raised
  without a process.
- Leave sibling map items out of the healed-step warning (#922; amends ADR 0006 and 0007). When a
  resume repaired a failed step in a map item, it listed the later steps of the other items as
  possible dependents, and `--strict-replay` stopped there. The items of one map are independent, so
  these steps are no longer listed. For a default map this needs both steps to come from the same
  execution of the run. Steps of other `Promise.all` branches are still listed, because the record
  cannot tell them apart from a fallback.
- Run the body of `guardFile` again on a resume after a used-up usage window or an overloaded
  provider (#921; amends ADR 0007 and 0021). The failure was saved as the body's final outcome, so
  every resume failed in the same way. The guard still restores the file and fails the run, but a
  resume now saves the file as it is then, runs the whole body again and restores the file after it.
  The new steps are under `<id>/round-2/`. Steps that the body had completed run again too, because
  the restore undid what they did to the file. This also repairs a run that failed this way before.
  Any other failure of the body stays final. A workflow that catches such a failure and goes on must
  change: the caught failure no longer replays, so each resume runs the body again. Call the guard
  in a one-item `ctx.map` with `onError: 'return'` instead, and branch on its result.
- Resume an interrupted `cancelSiblings` map with `onError: 'return'` when a cancelled item had
  completed a step (#919; amends ADR 0008). The resume saved the item as cancelled without its
  completed steps, so every resume failed with `Replay skipped recorded steps`. The saved outcome
  now claims the steps, settled maps and child frames that the item had completed, and has
  `attempts: 1`. The mapper does not run again. A run that already failed this way must be forked.
  ADR 0008 names two rare kinds of work that are still not claimed.
- Give the output of a local step in the fixture file (#917; amends ADR 0016). A step whose schema
  has a pattern, such as `std.types.Sha256`, could not be stubbed, so a dry run of
  `std.exec.committedArtifact` with `ifMatch` always failed, and the error told you to add a fixture
  that did not exist. `"steps": { "write": { "output": ... } }` now holds such outputs, by exact
  step ID. An entry stubs its step without `--stub-steps`, and also works for a file effect or a
  poll. It needs `--dry-run`; a real run refuses the file. The report lists unused entries as
  `staleStepFixtures`. The error of a failed synthesis now names the section of the fixture file
  that can hold the output, and `synthesizeOutput` takes that section as an optional third argument.
- Check the real working tree with `std.exec.assertClean` in a dry run (#929; amends ADR 0016). The
  check passed on a changed checkout there, because its `git status` got empty output, and only the
  real run stopped. A dry run now fails at the step and names the paths. The check runs without
  rename detection, which can fetch file contents in a partial clone, so it lists a staged rename as
  a deletion and an addition. An exec fixture for the step no longer answers it in a dry run. To
  rehearse from a changed checkout, pass `live: false` or add `--stub-steps clean`. The
  `context.exec` of a step callback takes `live: true` too, as a poll observer's does, except in a
  step with a `worktree`. `PollExecOptions` is gone: use `StepExecOptions`, which now has the same
  fields.
- Keep a file that matches `worktrees.captureExclude` out of the snapshot also when the agent staged
  or committed it (#925; amends ADR 0022). The patterns applied only to what the runtime staged, so
  an agent that ran `git add -A && git commit` put its `debug.log` into the change. Such a file now
  goes back to its state before the call, without a warning, and an `access: 'read'` call no longer
  fails over it. A file or link that the agent puts in the place of a directory is still captured,
  also when the directory held a match.
- Keep an isolated step's work when the agent ignores what `worktrees.setup` created (#924; amends
  ADR 0022). If setup linked `node_modules` and the agent added that name to `.gitignore`, the
  capture failed with Git's `The following paths are ignored`, and the step failed after the agent
  had done its work. The same happened with a `worktrees.captureExclude` pattern that starts with an
  ignored name, such as `tmp/**` in a repository that ignores `tmp/`, and when the agent replaced a
  directory that holds a file from setup with a symbolic link. Such a step now succeeds, and its
  snapshot holds the agent's change without the files that setup created.
- Let an agent hand in its typed answer through a tool that checks it in the same session (#24,
  #757; [ADR 0071](docs/decisions/0071-answer-through-a-report-tool.md)). A call with a schema takes
  `answerBy: 'report'`. The agent gets two tools, `report` and `decline`, on Claude Code and on
  Codex. The original Zod schema checks a report at once, refinements included, and a refusal lists
  the broken rules, so a wrong answer costs one more request and not another session. The verdict is
  saved before the agent hears it, and an accepted answer counts even when the program then hangs or
  fails. Under `onPermissionDenied: 'fail'` it then counts only if the program had said how many
  tools it refused. New error kinds: `no-report` for a session that ends without a report, and
  `declined`, with the agent's reason, which `retry` never repeats. A subagent's report is refused.
  The default stays `answerBy: 'native'` for now, so nothing changes for a call that does not ask.
  Fixtures can list `reports` and use kind `declined`. The harness kit has `serveReport`, the
  capability `structuredOutput: 'tool'` and conformance scenarios for other adapters. Code that
  switches over every `ErrorKind` needs the two new kinds. Run records use schema revision 32.
- Print a schema failure as one `path: message` line per broken rule (#757). The message of a failed
  or settled step, of the run and of its root cause was Zod's JSON dump over many lines. It now
  reads `items.0.id: T9 should be numbered T1`, with the nested causes of record keys and unions. A
  message that is already saved replays as it was. Code that parsed the JSON out of `error.message`
  has to change. An agent attempt and a decision keep the raw issues in `validationIssues`. A local
  step, `ctx.exec.json` and the input or output of a child keep only the lines.
- Refuse at typecheck a `bind` variable that holds only unknown keys (#926).
  `const extra = { model: 'x' }; agent.bind(extra)` typechecked and threw a `TypeError` at run time,
  although one with a known key beside it was refused. This applies to `ctx.claude`, `ctx.codex`,
  `ctx.agent(name)`, bound agents and roster agents. To give a generic helper over `bind` the same
  check, constrain its parameter by `BindOptions<O> & object`; other helpers still compile.
- Report a captured command stream that is put straight into text (#932; amends ADR 0041).
  `` `Diff:\n${result.stdout}` `` compiles, but a stream longer than its cap is an object, so the
  prompt said `[object Object]`. The new durability rule QC007 reports a template literal, `+` or
  `+=` with such an operand. `workflow validate` fails on it, and the running commands warn. Pass
  `overflow: 'fail'` to the command, or render the stream with `std.text.excerpt`. A stream narrowed
  with `typeof` is not reported.
- Fail `workflow validate` on a prompt template that uses a filter or test that does not exist
  (#915; amends ADR 0064). `{{ commit | or_nome }}` or `{% if n is evne %}` in a branch that a
  rehearsal did not take failed only in a real run, after paid calls. Every load-time check now
  reports the name with the file and line, in included fragments too. A name given as a string, as
  in `map("uper")`, still fails only at render. A run whose template has such a name stops before
  its next effect: fix the template and resume with `--accept-code-change`.
- Say why an included prompt fragment failed (#914). A misspelled variable in a fragment gave only
  `could not render include: error in "_fragments/f.md" (in Review.md:2)`, because the engine does
  not pass the reason on. The message now ends with the fragment's own error and line, such as
  `undefined value (in _fragments/f.md:2)`, also for a nested include. The reason comes from
  repeating the render with the fragment's text in place of the `include`, only after a failure.
  When that does not show it, as for a fragment with a `block` of its own, the message says so and
  gives the most likely reason. `kind`, `file` and `line` of the `PromptError` do not change, and
  neither does any rendered text.
- Limit an agent step to three sessions, and stop it after two equal failures in a row (#23; amends
  ADR 0006, 0007, 0025 and 0053). Nothing counted how often one step had failed: every resume paid
  for a full session again, and the advice after each was to resume. An unchanged step now starts at
  most three sessions over all retries, resumes, ticks and crashes of a run, and only two when both
  fail in the same way. Then the run fails before another session starts, and the message says what
  the sessions cost, how they ended and what to change. Running agents finish first, and calls that
  wait for an agent slot do not start. A changed prompt, schema, model or effort starts a new count,
  and so does raising the limit that ended the last session. `--max-step-agent-attempts N` or `off`
  (`RunOptions.maxStepAgentAttempts`) changes the limit and is saved with the run; above 3, equal
  failures no longer stop a step. `retry.maxAttempts` above the limit wins, but equal failures end
  the retries. A session that another step's failure or `workflow cancel` stopped does not count,
  and `attemptHistory[].endedBy` says why it ended. **To get past the limit in a run that already
  has three failed sessions of a step, change the step or pass the flag.**
- End `std.patterns.hunt` after a round in which every finder failed, and give `maxCalls` the
  default 80 (#23; amends ADR 0068). A hunt whose finders all failed for one reason ran all its
  rounds, and a hunt without `maxCalls` had no limit at all. `ended` has the new value
  `'finders-failed'`. **Pass a larger `maxCalls` for a longer hunt.** A workflow whose `output` is
  `HuntResult` has a changed output schema, so an unfinished run of it needs `--accept-code-change`
  to resume.
- Tell the second implementer session of `merge-down` and `execute-epic-ticket` why the first one
  failed, and start none after a used-up turn or budget limit (#23). The second session knew only
  that an earlier one ended without a report. Its prompt now has the kind and the text of the
  failure, and so has the reason of a `blocked` run. After a used-up limit, `merge-down` ends
  `blocked`, and `execute-epic-ticket` hands the ticket to the surgeon at once, for at most $40
  instead of $55. The prompt of a first session is unchanged, so an unfinished run of an older
  package resumes with `--accept-code-change`. If its second session is already finished, fork the
  run instead.
- Say what to change first after an agent step failed in a way that a new session would repeat
  (#23). `recoveryHint` and `next` offered a plain `resume`. They now name the prompt, the schema or
  the limit, and `next` adds `--accept-code-change` when the fix is in the workflow. When a plain
  resume would be refused, they give the flag, also for a suspended or stale run. `error.details` of
  a failure that a run cap caused also has `metric`, `stepId`, `observed` and `limit`.
- Do not retry an agent call by default when a new session would most likely fail the same way
  (#23). `retry` without `on` no longer repeats `schema`, `no-report`, `turn-limit`, `budget-limit`,
  `output-limit`, `permission` and `authentication` for agent calls. **Name a kind in `retry.on` to
  keep retrying it.** Commands, steps and decisions keep their default.
- Class Claude's own give-up on structured output as `schema` instead of `unknown` (#23), and save
  the last answer that it refused on the attempt. `retry.on: ['schema']` now covers it.
- Count a session without a reported cost toward `--max-run-cost-usd` as its own `maxBudgetUsd`
  (#23). A session that hit its time limit or was interrupted counted as free. Reports keep saying
  that the cost is unknown, and `budgetStop.assumedCostUsd` says how much was assumed. A call that a
  fixture or a dry run answered counts only what the fixture reports. Codex has no price, so a run
  with a cost cap warns that its Codex sessions are not counted.
- Suspend at once when an agent call hits a used-up usage window, `--max-window-utilization` is set
  and the reset is known (#23). If it was the run's only attempt, the run ended `failed`, and tick
  never resumes such a run. The call is made again after the reset, also with `onError: 'return'`.
  These runs use record schema revision 33.
- Read a committed project file, `quiet-choir.json`, and run its command only after a person
  approved it (#773; new ADR 0073; amends ADR 0022 and ADR 0035). The file stands at the root of a
  repository and names the command for new checkouts, such as
  `"hooks": { "worktree.created": "npm ci" }`, so nobody has to repeat `--hook` for every run. It
  can also switch off the copying of ignored files. The new command
  `quiet-choir configuration approve` shows the command in a terminal and asks. The approval is for
  this exact text, this repository and this machine; a changed text, a second clone or a fork at the
  same path asks again. Without it the run says so at its start and stops at its first new checkout,
  before the agent starts, and a resume continues after the approval. `configuration approvals`
  lists the approvals, and `configuration revoke` removes one, also while a run works. In CI and
  cloud sessions pass the command with `--hook`. A workflow file, `RunOptions` and a flag replace
  the file's values, and the run says when that happens. `--skip-config project` leaves the file
  out, for the run and its resumes. A wrong file, or a missing one that the run used, is the new
  error `usage.project_config` (exit 2). `tick` leaves a run waiting whose file is wrong, and one
  that already has checkouts and whose command is not approved (`configuration` in `skipped`).
  `workflow start --json` has a new list `notices`. `runWorkflow` never reads the file, and neither
  does a run with a fixture harness. **If your repository already has a file of this name, a run now
  reads it.** The new field is record schema revision 36.
- Prepare every new checkout once, before its agent or command starts (#773; amends ADR 0022 and ADR
  0035). First, ignored files are copied: if the repository's main worktree has a
  `.worktreeinclude`, quiet-choir now runs [waft](https://github.com/plx/waft) without being asked.
  Agents in the checkout can then read these files, such as `.env`. The CLI prints the names, and
  the run saves only the names. Then a hook runs: `--hook 'worktree.created=npm ci'`, or `hooks` in
  `defineWorkflow` and `RunOptions`. **If your repository has a `.worktreeinclude`, install waft or
  pass `--worktree-files off`**; without waft a run now stops at its first new checkout, before the
  agent starts. `--worktree-files` also takes a command that replaces waft. A command that fails is
  a configuration error: it is never retried or settled, and a resume runs it again in a new
  checkout. If a command changes tracked files or a submodule, or checks out a branch, the runtime
  goes back to the starting commit and warns; your branches do not move. Snapshots never contain
  what either step made. A resume, `answer --resume` and `tick` use both flags again, and
  `--hook worktree.created=` switches a hook off. A dry run only says what would run.
  `workflow inspect` shows each value and its source. With a fixture harness only flags and
  `RunOptions` count. The merge-down, execute-epic-ticket and epic-burndown packages ask for neither
  step. The new fields are record schema revision 34.
- Answer `no-go` from `std.patterns.gate` when a check did not run (#791; amends ADR 0068). A failed
  assessor call made the decision `conditional-go`, also when no check ran at all. The dimension is
  still listed in `failed`, and a dimension the assessor answered with `cannot-check` still gives
  `conditional-go`. The steps do not change, so a run that resumes after its gate decides again from
  the saved answers. To ask the failed assessors again, fork the run with `--reuse matching`.
- Fail the run, resumably, on an expired or missing login instead of saving it as the final failure
  (#791; amends ADR 0007 and 0068). `authentication` joins `rate-limit` and `overloaded` in the
  `throwOn` list of every pattern of `quiet-choir/std`, of `std.flow.waves` and `std.flow.each`, and
  of the merge-down and execute-epic-ticket packages. When the login expired in the middle of a
  panel, the missing answers were saved, and the run completed without them. Now sign in again and
  resume the run. This also stops a run when only one of two providers is logged out. The list is
  public as `std.patterns.throwOn`. Use it in your own workflows, or add `'authentication'` to the
  lists you wrote. `guardFile` runs its body again on a resume after such a failure too, and a call
  that the login refused does not count toward the sessions of its step.
- Classify an expired or missing Codex login as `authentication` (#791; amends ADR 0007). When Codex
  cannot renew a ChatGPT login, it prints `Your access token could not be refreshed ...` or
  `Your authentication session could not be refreshed automatically. ...` without an HTTP status,
  and the call had the kind `unknown`. Without any login, Codex 0.180.0 prints only
  `Error: Not logged in. ...` on stderr, and the call had the kind `protocol`. A retry policy or
  workflow that names `authentication` now sees all of them, as it already did for an HTTP 401. A
  failure of the login server itself (`Failed to refresh token: 500 ...`) stays `unknown`.
- Run Claude Code's own code review as an agent step (#670; amends ADR 0010 and 0072).
  `ctx.claude.review(id, { target, focus? })` runs the built-in `/code-review` on commits and
  returns the same `Review` as `ctx.codex.review`. It needs Claude Code 2.1.339 or newer; an older
  one is refused before anything is spent. The role's `effort` is the level of the review. The step
  counts as `read` and needs no grant, although the reviewer has a shell, because Claude Code
  refuses every command there that does more than read. `timeoutMs`, `idleTimeoutMs` and
  `maxBudgetUsd` hold, and `maxTurns` does not limit a review. An agent that does not start the
  review exactly as asked is stopped at once, a used-up usage window is `rate-limit`, and a finished
  review is kept when the program fails after it. By default the reviewer does not follow
  `REVIEW.md`, and a warning says so. A role with `isolation: 'inherit'` follows the files of the
  default branch and counts as `exec`. A review refuses a role with a persona or with
  `onPermissionDenied: 'fail'`, among others; use the new role `std.roles.NativeReviewer`, which is
  also in `std.rosters.readers` and `standard`. `npm run experiment:review` now also makes four paid
  Claude calls, each stopped at $3, and `-- --only=claude` makes only those. In the first paid run,
  all seven reviews by both programs came out as expected. A harness adapter gets the installed
  version as `HarnessInvocation.cliVersion`. No existing step identity or record changes. Code that
  builds a `WorkflowContext` of its own has to pass `claude.review` on. See
  [code review](docs/code-review.md).
- Run Codex's own code review as an agent step (part of #670; new ADR 0072, amends ADR 0031, 0041
  and 0063). `ctx.codex.review(id, { target, focus? })` reviews commits and returns a typed
  `Review`: a verdict, a summary and findings with severity, file and line. The step has a role,
  limits, retries, a worktree and a token count, which a `codex review` command did not have. The
  target is `{ base }` or `{ commit }`. An unknown name, an empty range, a merge as `commit` or, for
  `base`, a changed tracked file stops the run before anything is spent. A dry run refuses only the
  unknown name and warns about the others, because it does not make the commits of earlier steps. A
  reply that cannot be read as a review fails with kind `schema` and never looks clean, and a
  used-up usage window is `rate-limit`. The verdict and the tokens come from Codex's session files,
  so a review runs in a private `CODEX_HOME`; when they cannot be read, the findings come from the
  printed text, with a warning. `std.roles` and `std.rosters.readers` have the new role
  `CodexNativeReviewer`. A harness package can declare `review: 'native'` in its capabilities;
  `quiet-choir/harness-kit` exports `reviewAnswerSchema` and `reviewVerdict`, and
  `assertHarnessConformance` has four scenarios behind its new option `review`. `workflow validate`
  checks `review` calls for replay hazards (QC001, QC003 to QC005) as it does other agent calls. No
  existing step identity or record changes. Code that builds a `WorkflowContext` of its own, for
  example to prefix step IDs, has to pass `codex.review` on; its client type is
  `ReviewingAgentClient`. Claude has no `review` yet. See [code review](docs/code-review.md).
- Run merge-down's local Codex review as an agent step (#920, #933; part of #670). A used-up Codex
  usage window, an overloaded provider or an expired login now stops the run, and a resume reviews
  the head again. It used to go on, and could merge, without the review. A review that cannot be
  read, or that is not complete and lists nothing, is noted as failed; it used to count as clean
  when no priority tag was left in the text. The triage gets the numbered findings and must decide
  each of them; when it leaves one out twice, the run blocks at `review`. It used to go on with a
  note. The review is read-only: it runs no tests, and nothing is installed for it. A PR that
  changes nothing against the default branch, for example because its commits are there already, is
  now `blocked` at `rebase` before any review starts; a dependency PR still gets its own review.
  What to change: the input `codexEffort` takes only `none`, `minimal`, `low`, `medium`, `high`,
  `xhigh` or `max`, an entry of `localReviews` has `verdict` and `severities` in place of
  `priorities`, `elapsedSeconds`, `file` and `deps`, and there is no `codex-review-<sha>.md` file. A
  dry run from fixtures looks up the head of the review with Git, so start it in a repository that
  has that commit, or outside any repository. A run started before this change starts its local
  review again when it resumes. The review reads `AGENTS.md` and not the Codex configuration of the
  user.
- Let running agent calls and commands finish at the deadline of `workflow tick` (#23; amends ADR
  0020 and ADR 0029). Tick stopped a session that ran at its `--timeout`, and the next tick started
  it again from the beginning, so a session longer than `--timeout` was paid for without end. After
  `--timeout` tick now starts nothing new, waits for running agent calls and `ctx.exec` commands
  within their own time limits, and saves the run, so that the next tick goes on with the following
  step. A run whose last step finished completes. `ctx.step` callbacks have no time limit and are
  still interrupted. What to change: the command can now take longer than `--timeout`, up to the
  longest limit of a call, which is 2 hours in the packages here. A cron line needs no change,
  because overlapping ticks skip the busy run. An agent that ran tick in its shell should use
  `workflow start --resume` instead. Tick says so on stderr at the deadline, and its `resumed` entry
  has `pastDeadline: { durationMs, steps }`. SIGTERM, Ctrl-C and `workflow cancel` still stop
  running work, also after the deadline. An embedder gets the same behaviour with the new
  `RunOptions.drainSignal`. A child workflow with `onError: 'return'` whose body caught the
  interruption no longer has the value it then returned saved as its result.
- Fail a prompt template that prints a null (#777; amends ADR 0064). It printed the word `None` in
  the agent's prompt, and nothing reported it. The render now throws a `PromptError` of kind
  `PrintedNull` before the agent call, with the template, the line and the ways out. A template that
  prints a null needs one change: `{{ x | or_none }}` prints `None` as before,
  `{{ x | or_none("unknown") }}` prints a fallback for null only, and `{% if x %}` leaves the value
  out. A run whose finished call printed `None` stops at that render when it resumes. Change the
  template to `{{ x | or_none }}`, which renders the same text, and resume with
  `--accept-code-change`. A null inside a printed list, `join` or `~` still shows as `None`.
- Rehearse a workflow that uses `ctx.worktree` (#681; amends ADR 0016 and ADR 0022). A dry run
  refused `ctx.worktree` and every effect on its handle. It now returns a placeholder handle at the
  real base, plans the effects in a directory that is never created, and still writes nothing to the
  repository. The handle's tree never changes, so a merge of it integrates nothing, and a workflow
  that publishes only a captured change takes the path without one. A handle that a dry-run resume
  replays keeps its recorded snapshot. A local step on a handle needs `--stub-steps`.
  `RunOptions.rehearsal.onWorktree` also reports `ctx.worktree` and effects on a handle, as
  `kind: 'isolation'`. There is no mode that adopts a named branch across runs.
- Run a command or a local step in a fresh checkout (#772, #795; amends ADR 0016 and ADR 0022).
  `ctx.exec`, `ctx.exec.json` and `ctx.step` now take `worktree: true` and `worktree: { base }`, as
  agent calls do: the base is saved before the first attempt, `worktrees.setup` runs, and a retry
  starts from a clean checkout. What the command or the callback writes there is thrown away, so a
  formatter run this way loses its work; pass a `ctx.worktree` handle when the files matter. The
  checkout of a completed one is removed as soon as its result is saved, so a workflow needs no
  handle for each probe. A dry run plans these commands without a checkout. It refuses a local step
  with a `worktree` unless `--stub-steps` matches it, because the callback would have no directory.
  An embedder's rehearsal refuses a command with a `worktree` when no `RunOptions.execRunner` is
  given. The new type is `CommandWorktree`.
- Fail the run, resumably, on a used-up usage window or an overloaded provider instead of saving it
  as the final failure (#799; amends ADR 0007, 0008, 0063 and 0068). With `onError: 'return'` such a
  failure was saved, so the workflow took its fallback, the run completed as `blocked` or
  `degraded`, and no resume could repair it. The new option `throwOn: ['rate-limit', 'overloaded']`
  beside `onError: 'return'` throws these kinds after the retries; every other failure is still
  saved. Agent calls, `ctx.step`, `ctx.decide`, `ctx.map` and `ctx.workflow` take it, with the
  entries of `retry.on`. A map then starts no more items, saves the outcomes of the started ones and
  rejects, and a resume runs only the rest. Every pattern of `quiet-choir/std`, `std.flow.waves` and
  `std.flow.each` included, and the merge-down and execute-epic-ticket packages set it. So a pattern
  no longer reports such a failure as a missing vote, and `route` no longer takes its `fallback` for
  it: resume the failed run once the provider answers again. Your own workflows must add the option.
  It is policy, so adding it keeps every saved step and map item, but a failure that is already
  saved still replays. `guardFile` runs its body again instead (#921). After such a failure the
  resume can warn that a healed step has possible dependents, and the warning now says that this
  matters only for a fallback. No record shape or identity changes.
- Classify a used-up Codex plan window as `rate-limit`, as for Claude (#906; amends ADR 0007). A
  Codex call that failed with `You’ve hit your usage limit. ...` had the kind `unknown`, so
  `retry: { on: ['transient'] }` did not retry it, and a workflow could not tell it from other
  failures. A spent API quota (`Quota exceeded. ...`) and a workspace without credits or at its
  spend cap stay `unknown`, because waiting does not fix them.
- Never capture a file that `worktrees.setup` put in an isolated checkout (#913; amends ADR 0022). A
  snapshot contained a linked `node_modules` when the agent committed everything, and an ignored
  `.env` when the agent forced it in, committed it or removed its ignore rule. `ctx.merge` then
  published it. The snapshot now leaves these files out, for per-call checkouts and `ctx.worktree`
  handles, also after a resume, and the run warns with their names. An `access: 'read'` call no
  longer fails when the agent only commits such a file. This does not stop an agent that pushes a
  commit itself. If setup generates a file that a step should start to track, generate it in a step
  instead. The saved names of a handle are record schema revision 29.
- Add shell rules to a named role for one run (#745; amends ADR 0063).
  `ctx.roster.Name.bind({ allowedTools: [...] })` appends rules to a Claude entry's. The agent keeps
  the entry's name, limits, `--profile` overrides and deny rules, and a rule cannot give it a new
  tool. The step's request summary lists all its rules as `allowedTools`; `workflow validate` lists
  the entry as declared. Under `requireGrants` such a call needs a run-wide grant, and
  `strictProfiles` refuses it. `ctx.roster.Name` is now a `RosterClaudeAgent` for a Claude entry,
  which is still an `Agent`. The merge-down and execute-epic-ticket packages use it: a run with a
  `toolchain` shows its roles by name and takes `--profile Surgeon.maxTurns=…`. Their entries no
  longer list the npm rules, which a run without a `toolchain` adds. This reorders the rules of
  `Mechanic` and `Surgeon`, so an unfinished run of either package with a completed call of theirs
  must finish on the older build, or be forked.
- Give network access its own access class (#779; amends ADRs 0010, 0011 and 0068). A role that can
  contact any host now has `read+network` or `write+network` access: Claude's WebFetch, which was
  `read` and needed no grant, and Codex `networkAccess: true` and `webSearch: 'live'`, which were
  `exec`. Web search otherwise stays `read`, and `exec` includes the network. `--grant network` is a
  new run-wide grant, so `network` is no longer a valid roster entry name. Under `requireGrants`, a
  role with WebFetch now needs `--grant Name`, `network`, `exec` or `all`, also when an older run
  resumes. A Codex role with network access needs its named grant, `write` together with `network`,
  or `exec`. `std.roles.Researcher` left `std.rosters.readers`, so take it from `std.roles`.
  `workflow validate` prints the roles that can contact any host, the `exec` ones included. A
  registered harness's `access` may return the new classes, and code that compares access classes
  has to handle them. Record schema revision 30.
- Pass run-wide grants on to child workflows (#873; amends ADRs 0010, 0026 and 0063). Under
  `requireGrants`, `--grant write`, `--grant exec` and `--grant all` now hold in every child. A
  child role or call that such a grant covers needs no parent roster entry and may exceed one of the
  same name. It was refused before, with advice to give the grant that the run already had. So
  `execute-epic-ticket` lands a ticket, and `epic-burndown` runs one, under
  `--require-grants --grant exec`. A named grant stays limited to its roster entry. To hold a child
  role to a limit whatever the run grants, map it in `options.profiles`. The refusal of an elevated
  child role now names the grant that would admit it. The run's `--profile` rules reach every depth,
  also past a child without the role.
- Pin the start of isolated calls once per commit instead of once per call (#771; amends ADR 0022).
  Twenty readers of one commit left twenty equal refs under `refs/quiet-choir/`, and each ran three
  Git commands to make one. They now share one. Every call still has a checkout of its own. Pins of
  earlier runs stay as they are, and `workflow clean --refs` still removes them.
- Publish to a checkout that has untracked files, and check a working tree again on resume (#759;
  amends ADR 0016 and ADR 0022).
  - `ctx.merge` with `target: 'checkout'` refused any untracked file, so a run that wrote a new file
    with `ctx.writeFile` could never publish. It now refuses only uncommitted changes to tracked
    files, and names the first ten. If the merge would overwrite an untracked or ignored file, Git
    refuses it, the file stays, and the reason is `publish-refused`. A dry run that previews such a
    merge fails for the same reason.
  - `std.exec.assertClean` saved a dirty status, so cleaning up and resuming failed again with the
    old paths. It is now a local step that fails, and a resume checks again. The new option
    `allowUntracked: true` accepts untracked files, as `ctx.merge` does. `okExitCodes` is no longer
    an option.
  - A run whose `assertClean` step an earlier build completed does not resume: fork it, or start a
    new run.
- Add a recipe for per-stage limits, and stop calling a pipeline primitive or separate-run child
  workflows pending (#18; amends ADR 0026). Neither is planned. `examples/patterns/` and the skills'
  `patterns.md` show a named map with a small permit pool that runs fewer calls of one stage.
- Warn when `--accept-code-change` accepts an edited prompt template that finished settled work
  rendered (#758; amends ADR 0008 and ADR 0064). A finished item of an `onError: 'return'` map and a
  settled child frame keep the answers to the old prompt, and nothing said so. The resume and its
  `--dry-run` preview now add a warning for each such map or frame to the run's `warnings`, with the
  edited or removed files and the fork that runs the calls again, also when the edit renames the
  prompt or moves its folder. An unrelated template edit can warn too. A call whose `prompt` was a
  string, and a template used only as a system prompt, are not covered; `docs/prompts.md` has the
  full list.
- Refuse a `ctx.workflow` call to an undeclared child that has prompt templates (#636; amends ADR
  0064 and ADR 0026). The run's source fingerprint covers the templates of declared workflows only,
  so a resume could miss an edit to the child's templates. Add the child to its parent's `children`.
  A run that already called such a child is refused at that call on its next resume. Declaring the
  child is a source edit, so that resume also needs `--accept-code-change`. An undeclared child
  without templates still runs.
- Make `identity: 'version'` on `ctx.step` public (#672; amends ADR 0005). It identifies a step by
  its `version` instead of its callback's source text, so a package can refactor a helper in `lib/`
  without stranding saved runs. The bundled packages already used it, but the published types left
  it out, so a package outside this repository that copied them did not compile. The risk is yours:
  change `version` whenever the callback does something else. If you forget, `--accept-code-change`
  and `--fork-from` reuse the old result without a warning. Nothing changes for other steps.
- Give a file that `ctx.writeFile` creates in the workspace the usual permissions (#798; amends ADR
  0021). A new file had mode 0600 and each new parent directory 0700, whatever your umask. Inside
  the workflow's directory they now follow the umask, usually 0644 and 0755, as from Git and
  `std.exec.committedArtifact`. Outside it, with `allowOutsideCwd`, they stay private. An existing
  file keeps its mode. If a workflow writes something sensitive into the checkout, write it outside,
  or set the umask to 077. No step identity changes.
- Let a dry run read the real repository (#793; amends ADR 0016). `ctx.exec` and `ctx.exec.json`
  take `live: true`, as poll observers and command polls already did, and so do the `std.exec`
  helpers, as in `std.exec.head(ctx, 'base', { live: true })`. Such a command runs for real under
  `--dry-run`, so a workflow that pins `HEAD` or fans out over a Git listing can be rehearsed.
  Declare it only for commands that change nothing: quiet-choir does not check. The report lists it
  with `outputSource: 'live'`, and the summary line now says `live commands` instead of
  `live observer commands`. Outside a dry run it has no effect, and no step identity changes. A step
  callback still refuses it.
- Keep the two ends of a cut command stream apart (#764; amends ADR 0021). A stream longer than
  `maxOutputBytes` was one string, its start joined to its end without a mark. `stdout` and `stderr`
  of an `ExecResult` are now a string when complete, and `{ head, tail, omittedBytes }` when cut.
  The new `ctx.exec` options `overflow: 'head'` and `overflow: 'tail'` keep only one end. The new
  `std.text.excerpt(result.stdout)` renders a stream with the gap marked, or hands the two ends to
  your own template. Failures and `ExecStepError` gain `stdoutOmittedBytes` and
  `stderrOmittedBytes`, and exec fixture rules take the same shape. What to change: code that reads
  `result.stdout` as text no longer compiles. Pass `overflow: 'fail'` when you need all of it, which
  makes both streams plain strings, or use `std.text.excerpt`. Look for streams in template literals
  too: they still compile, and a cut one prints `[object Object]`. `overflow: 'fail'` now also
  refuses a step that completed earlier with incomplete output, as `std.exec.git` did.
  `std.exec.check` saves the end of a long stream, not both ends. A custom `ProcessRunner` gets the
  new `capture` values `head` and `tail`. For adapters, `runProcess` in `quiet-choir/harness-kit`
  still returns text for a `ProcessRequest`. The capture `truncate`, with the new `head` and `tail`,
  moved to the new type `CommandProcessRequest`, whose result has excerpts. When a call passes its
  cap under the default capture, the error's `processResult` now keeps only the end of a stream, and
  under `capture: 'error'` it has an excerpt. Completed steps replay unchanged. The record schema
  revision is 29.
- Let `pr.merge` of `quiet-choir/github` check that a pull request is ready right before it merges
  (#679; amends ADR 0047). Pass `guards: { checks: true, threads: true, alerts: true }`, any of
  them, or `checks: { required: ['NAME'] }`. Every attempt reads them again, so a retry or a resume
  never merges on what an earlier attempt read. A failed, pending or missing check, an unanswered
  review thread or an open code-scanning alert comes back as `merged: false`, with `checks`,
  `threads` or `alerts` as the `reason` and what was found. A merge without `guards` does not
  change. The merge-down package now lands with them instead of its own copy of the merge. Its land
  step has another identity, so an unfinished run must finish on the older build. Two outcomes there
  no longer end the run as `blocked`. An answer from GitHub that is no refusal, such as a 403 or a
  502, fails the run, and a resume tries again. A PR merged at another head fails the run for good,
  so start a new one if you still need it.
- Type-check the workflows of one command faster (#393). `workflow list-defs`, execution by name and
  `workflow tick` checked quiet-choir's own types again for every workflow. They now share one
  compiler cache per command, which is never kept for the next command. Results and diagnostics are
  the same.
- Add `ctx.budget(id)`, so a workflow can read what it has spent (#17; amends ADR 0025). The step
  saves the attempts, cost and tokens of the run and of the current ID scope, with the run's caps,
  and a replay returns the same numbers. Read again under a new ID. `costUsd` adds up reported costs
  only and is null when there is none; `unknownCostAttempts` counts the attempts it leaves out, such
  as every Codex call. There is no price list. A rehearsal reports no usage, so a loop that stops on
  spend also needs a round limit. An object that you type as `WorkflowContext` yourself, such as a
  test double, needs the new method.
- Add `std.flow.untilApproved`, a review and revise loop for a draft of any type (#766; amends ADR
  0068). Your `review` and `revise` callbacks make the calls, so the verdict has your own type, its
  schema can depend on the draft, and a revision can apply a patch in code. The callbacks return
  `Settled` results: a failed call ends the loop, comes back in `failure`, and is replayed on resume
  without a retry. The `typed-revise` recipe shows it. `std.patterns.critiqueRevise` now runs on
  this loop, with the same step IDs and identities.
- Breaking: remove the deprecated `decision(ctx, transport).choose` helper and give its type names
  to the current decision types (#649; amends ADR 0066). Use `ctx.decide` with a decision provider.
  In `quiet-choir/decision`, `ProtocolQuestion` is now `DecisionQuestion`, `AnswerOf` is
  `DecisionAnswer`, and `ProviderTransport` with its `Request`, `Response`, `Context` and `Factory`
  types is `DecisionTransport` with the same endings. There are no aliases. An unfinished run that
  completed a `decision/1` step cannot resume; start it again. `inspect` and the event lines show
  such a step as an ordinary step, so `op` in a step's `decision` object is always `decide`. The
  identity of `ctx.decide` does not change.
- Resume a run at once after its cancelled `git worktree add` left a `.git` file without its
  registration (#899; amends ADR 0022). The resume stopped with
  `Interrupted worktree metadata is missing.` until someone ran `workflow clean`. The unfinished
  checkout is now deleted, and a handle's checkout is created again. A `.git` file that names a
  missing registration outside the recorded repository is still refused.
- Record the `AGENTS.md` files that an `inherit` Claude call loads (#901). By default, Claude reads
  `AGENTS.md` and `.claude/AGENTS.md` from `cwd` and every directory above it, unless a `CLAUDE.md`
  or `CLAUDE.local.md` there holds text. An empty one, or one with only comments, does not stop
  them. `projectInstructions` now lists them with the kind `agents`, together with their `@`
  imports, and `configuration doctor` names them. Detection does not read Claude's settings, so it
  misses the ones that load beside a `CLAUDE.md` because the user changed "Project instructions" in
  `/config`. No record shape or identity changes.
- Classify the HTTP failures of a Codex call (#900; amends ADR 0007). A 429, 401 or 5xx had the kind
  `unknown`, so `retry: { on: ['transient'] }` did not retry a 429 or 500. The adapter now reads the
  status that Codex prints, as in `exceeded retry limit, last status: 429 ...`, and maps it as for
  Claude: 429 is `rate-limit`, 401 is `authentication`. Codex's fixed sentences for HTTP 500 and for
  a model at capacity are `overloaded`. The saved error then names the status, such as `HTTP 429`. A
  `retry` without `on` no longer repeats a call that got a 404 or 422. An unknown model stays
  `unknown` on Codex 0.180.0, which prints no status for it.
- Clean up a worktree checkout whose `git worktree add` was killed (#893; amends ADR 0022). Git
  leaves such a checkout locked with the reason `initializing`, so each cleanup only warned,
  `workflow rm` stopped, and a `ctx.worktree` handle could not be used again. The next cleanup or
  `workflow clean` now removes it, and a handle's checkout is created again. This includes a
  checkout that Git had not registered yet, one that Git was deleting after a cancellation, and an
  empty `commondir`, which only a resume repaired before. A checkout locked for any other reason is
  still left alone, and so is a `git worktree add` that still runs.
- Refuse a rule such as `Read(src/**)` in the `tools` of a raw Claude call or `bind` (#888; amends
  ADR 0011). Claude Code drops a rule from `--tools` without an error, so the call ran without the
  tool. Roster entries and `defaults` refused it before. The error on all of them now shows what to
  write: `tools: ['Read'], allowedTools: ['Read(src/**)']`. An unfinished run whose completed step
  used such a list must finish on the older build, or be forked with the list corrected.
- Name the workflow, the harness and the option when a registered harness's option has no JSON
  Schema, such as a bare `.transform()` (#887). `workflow validate`, `workflow execute` and a run
  that declares children failed with only `Transforms cannot be represented in JSON Schema`. The
  error now also says to end the option in `.pipe(<output schema>)`. In the same way, a refused
  input or output schema is named with its workflow and its top-level fields. The printed schemas do
  not change.
- Class a role by its registered harness's `access` function also when the harness's schema refuses
  an empty prompt, such as `z.string().min(1)` (#886). Such a harness made every role `exec`, so
  `workflow validate` showed the wrong class, and under `requireGrants` the default `text` role and
  read-only entries needed a grant. `access` still gets an empty `prompt` for a role. The class is
  part of every named grant's pin in a workflow that registers such a harness, so a resume under
  `requireGrants` stops before the body with `Retry with --grant NAME` for each role that still
  needs a grant. If `access` depends on the prompt, a call that is classed above its role asks for
  the grant when the body reaches it. Give the named grant again; completed steps are reused, and
  class grants (`write`, `exec`, `all`) still count. There, a child role can also no longer exceed
  the real class of such a parent entry.
- Accept calls on an agent bound from a harness whose option schema is typed `z.ZodType<any>`
  (#885). A call with only a prompt failed typecheck, and so did `cwd`, `timeoutMs` and the other
  per-call options, on `ctx.agent(name).bind(...)` and on a roster entry of that harness. Such an
  agent now takes every `BoundCallOptions` key. Only types change.
- Do not report a file that only Git changes as an isolated call's edit (#890; amends ADR 0022). A
  file committed with CRLF before `.gitattributes` declared it as `text`, or raw before a clean
  filter applied to it, was captured as `modified` by every writing call, and
  `std.patterns.isolatedEdits` with `owns` rejected every item. If the file still has the bytes of
  the starting commit, the snapshot now keeps that version, and an `access: 'read'` call never fails
  because of it. A real edit of such a file is captured as before. `git add --renormalize` in an
  isolated call no longer reaches the snapshot, because it changes no file: run it in the repository
  itself and commit.
- Finish the removal of a worktree checkout that `git worktree remove` left half done (#889; amends
  ADR 0022). If Git was stopped after it had deleted the checkout's `.git` file, it refused the
  directory for good: each cleanup only warned, `workflow rm` stopped, and the next effect on a
  `ctx.worktree` handle failed. quiet-choir now deletes the rest of its own directory and drops only
  that registration, also when Git reaches its 10-second limit. A handle's checkout is created
  again. A checkout that someone locked stays: a cleanup warns, and an effect on the handle fails.
- Return the same key order from a first run and a resume (#884). The value of a child called with
  `onError: 'return'`, a poll value with a `z.record` or `z.json()` schema, and the `error` of an
  effect called with `onError: 'return'` printed their keys in another order on a resume, so a
  prompt made from them with `JSON.stringify` was refused. The first run now returns the sorted keys
  that a resume returns. A failed item of a settled map and a failed settled child now also keep
  their order after the process was killed. The schema of a wait now parses the saved value again on
  the first run too, so a transform that is not idempotent applies twice there, as on a resume. A
  wait whose schema refuses its own output now fails at once; it was saved as completed, and no
  resume could read it. A run from an earlier release that already completed a call with the old
  order in its prompt is refused on resume, as before.
- Settle a failed `ctx.exec.json` call whose output holds a number that a record cannot keep, such
  as `-0.0` or `1e999` (#884). With `onError: 'return'`, the run stopped with a checkpoint problem.
  The call now settles without `parsed`; the start and end of the output stay in the error.
- Record the skills, commands and agent definitions that an `inherit` Claude call can load (#883).
  `projectInstructions` listed only the skills and commands of `addDirs` directories. It now also
  lists those of the user and of the project, from the Git root down to `cwd`, and the agent
  definitions of all three. For a linked worktree without such a directory it lists the ones of the
  main checkout, as Claude reads them. The 64-file limit now counts user and project files apart, so
  a large set of user skills does not push out the project's, and a warning about more than 64 user
  files no longer names the `cwd`, so a run saves it once. `configuration doctor` counts the skills,
  commands and agent definitions after the files that it names. The public `InstructionSource.kind`
  gains `agent-definition`. That is record schema revision 28: older records read and resume
  unchanged, and an older build refuses a record that holds the new kind. The run still reads no
  Claude settings, so an output style that they select has no record. Step identity does not change.
- Accept codex-cli 0.180.0: the tested Codex range is now 0.157.1..0.180.0 (#882; amends ADRs 0040
  and 0042). `configuration doctor` accepts the bare sentence that 0.180.0 prints for an unknown
  model. Its Codex argv check ignores three stderr notices that say nothing about the contract: the
  deprecation of the `model_reasoning_effort` and `web_search` config keys, and the refusal to put
  helper binaries below the temporary directory. The last one failed the check on Linux with every
  Codex version. The adapter keeps the two config keys, because older versions lack the new flags.
  `diagnostics.toolUses` counts the new `tool_call` items, such as `view_image`, but not
  `tool_search`. Codex 0.180.0 still offers every recorded skill, now by name and path without its
  description.
- Never save a step callback's own `AbortError` as a `cancelled` item of an `onError: 'return'` map
  (#878; amends ADR 0008). When a nested map reported it, the outer item settled as `cancelled`; the
  outer map now rejects, as it does without the nested map and as a settled child does. When the
  mapper wrapped it in its own error, the item now settles with that error's message and kind. In a
  `cancelSiblings` map, a resume did not see such an item as failed and ran the items that it should
  have cancelled. Outcomes that are already saved replay as they are.
- Check the declared options of a registered harness whose schema accepts any key, such as
  `z.looseObject` (#872). On `ctx.agent(name)`, in `bind` and in a roster entry, a missing or wrong
  option compiled and failed only at run time, and a call on the bound agent did not compile. A key
  that the schema's type does not declare now fails typecheck too. Registration always made the
  schema strict, so a key that the schema itself does not declare failed before; declare it there.
  If only a written type hides the key, such as
  `z.ZodType<{ prompt: string; [key: string]: unknown }>`, declare the key in that type. A schema
  typed `z.ZodType<any>` still takes every option at typecheck.
- Refuse `workflow rm` and `workflow prune` while a live process owns a lock that was moved aside in
  the run's directory (#864; amends ADR 0049). They deleted that lock and its child records with the
  run, without a word. `rm` now fails with `run.locked`, also with `--force`, `--unreadable` or for
  an interrupted removal, and names the process and the tombstone. Prune lists such a run as
  `locked`. If the process no longer works on the run, delete the tombstone directory and retry.
  `workflow inspect` shows the lock in a `Lock moved aside` line and in `ownership.displaced`.
- Stop naming CI as the gate in merge-down's notes when the run ignores CI. With `ci: 'ignore'`, a
  run that reached the limit on Codex rounds still noted that its last fixes were "gated on CI
  only", and one whose Codex review failed that it was "proceeding on CI". Both notes now name the
  local check suite.
- Tell the agent that writes merge-down's issue summary how CI stood at the merge (#712). It was not
  told, and once wrote that CI was still pending on a green pull request. The ledger record has a
  new `gate: { round, head, ci }` for a merged pull request, where `ci` is `success`, `no-checks` or
  `not-consulted`, and the summary describes CI only from it.
- Quote the plan's approach and scope in what execute-epic-ticket tells its landing child (#691).
  The note named the path of `plan.json`, which merge-down's agents cannot read. They now get the
  text as background, not as a decision.
- Let the editing agents of the merge-down and execute-epic-ticket packages delete a scratch file
  they left in the worktree (#690). Such a file fails the next check as `dirty worktree`, and the
  prompts named no command that could remove it. `Mechanic` and `Surgeon` may now run
  `git clean -f -- <path>`, which leaves tracked and ignored files and everything outside the
  worktree alone. The prompts say to put scratch files in the state directory. The prompts and the
  allowed tools of these agents changed, so finish running merges and tickets before you update.
- Let CI decide on a failure that merge-down's fixer cannot reproduce (#722). When a red check and a
  review thread arrived in the same gate round, a check that the fixer reported not fixed blocked
  the run, although the thread's fix gave CI a new head to judge. Such a check is now noted and the
  run goes on: CI at the new head decides, or one re-run of the failed jobs when nothing changed. A
  merge still needs green CI, and `maxCiRepairs` still applies. A new head gets the Codex review of
  any other fix, whatever the fixer reports. A check left open is not counted as a fix in
  execute-epic-ticket's ledger, nor quoted as one in the headline of a dependency pull request.
- Say in merge-down when GitHub has not synced a pull request to its pushed branch (#678). The run
  blocked with "someone else pushed", although nobody had. It now reads the branch when GitHub
  reports another head. If the branch is at the pushed head, the reason says so and tells you to
  close and reopen the pull request and start a new run. Otherwise the reason names the head the
  branch is at.
- Repeat a push that GitHub fails with a server error in the merge-down and execute-epic-ticket
  packages (#733). One `fatal error in commit_refs_rules` or 5xx blocked the run at publish,
  although the same push worked minutes later. The push now goes out up to four times within a
  minute. The remote head is read before each repeat, which stops when someone else pushed. A
  refused push, such as a stale lease or a protected branch, still blocks at once.
- Repeat a fetch that lost a race for a ref lock in the merge-down and execute-epic-ticket packages
  (#750). Their worktrees share refs with the checkout the run was launched from, so a `git fetch`
  there at the wrong moment failed the whole run. The fetch now runs up to four times within a few
  seconds. The message of Git 2.51 to 2.53 for the same race is recognized too. Any other failure
  still fails at once.
- File an issue without its link when the `parent` of `gh.issue.create` already has the 100
  sub-issues GitHub allows (#876; amends ADR 0046). The issue was created, the link was refused, and
  every retry and resume asked for it again, so the step never completed. The result now has
  `parent: null`: check it if you pass a `parent`. A run that is stuck there completes when you
  resume it. The execute-epic-ticket package then lists such an issue in the epic's checklist and
  says so in `notes`.
- Build the rosters of the bundled merge-down and execute-epic-ticket packages from
  `quiet-choir/std` (#671): `std.claude.shell` and `editShell`, `std.bash`, `std.tiers` and
  `std.limits`. Every entry keeps its tools, rules, model, effort and limits, so completed agent
  calls keep their identity. An unfinished run still needs `--accept-code-change` to resume, as
  after any edit of a package.
- Point a repeated `workflow cancel` at the next tick after a force-kill, not at `workflow unlock`
  (#491; amends ADR 0058). Following the old advice made the kept cancel request useless. The
  `run.locked` refusal now says that the next `workflow tick` ends the run, with
  `error.details.requestKept: true` and no `next` entry. Tick skips a suspended run until it is due,
  so for such a run the message also says that an unlock and a second cancel end it sooner. A dead
  or released owner without such a request gets the unlock command as before.
- Finish a forced `workflow cancel` on a later tick when the first one could not save it (#493;
  amends ADR 0058). A tick that failed to save, or died before it, left a request that matched
  nothing, and the next tick resumed the run. Tick now marks the request as accepted for the run's
  latest execution before it saves. An explicit resume still overrides the cancel; `workflow unlock`
  alone no longer undoes a request that a tick accepted.
- Leave no empty run directory behind when a command locks a run that was removed just before
  (#489). `workflow cancel`, `tick`, `resume` and the other writers created `<stateDir>/<runId>/`
  for the lock and kept it. Every release of the run lock now removes that directory if it is empty,
  also for a run whose record is still a flat `<runId>.json`. A directory with any content stays.
- Type the captured change as present on an agent call that passes `worktree` (#769; amends ADR
  0022). `text` and `object` with `worktree: true`, `{ base }` or a handle now return
  `IsolatedAgentResult`, on every client, roster entry and bound agent, and in the `ok` value of
  `onError: 'return'`. `worktree` stays optional when the option itself may be missing. You can drop
  `if (!result.worktree) throw …`, but a check inside a settled map's mapper is part of the map's
  identity, so removing it there needs `--accept-code-change` on resume. An options variable that
  passes `worktree` may no longer carry an unknown key, and a helper with a type parameter for the
  options (`O extends BoundCallOptions`) must take `BoundCallOptions` itself instead.
- Check the role names in `ctx.workflow`'s `options.profiles` in every run, and type them from the
  child's and the parent's rosters (#783; amends ADR 0063 and ADR 0026). The map was ignored without
  `requireGrants`, so a misspelled or renamed entry failed only on the first `--require-grants`
  launch. A wrong name now fails typecheck, and otherwise fails as a `ConfigurationError` before the
  child starts, also under `onError: 'return'`. A saved run whose workflow has a wrong name is
  refused on resume: correct the map and resume with `--accept-code-change`. The refusal of a child
  role without a ceiling now says `has no parent roster entry`, not `no parent grant`.
- Accept a `defineWorkflow` call without a `roster` written directly in `children` or in
  `definePackage({ workflows })` (#642). It failed typecheck with "Index signature for type 'string'
  is missing in type 'AnyRoster'". A definition with a roster, or one imported from its own module,
  already worked.
- Say what is wrong when `defineRoster` refuses an entry that matches no harness (#627). The type
  error named only `never`. It now says to check the harness name and the option types, to pass a
  registered harness in `harnesses`, and to declare a shared entry with `satisfies RosterEntry`,
  which needs no `as const`.
- Type `ctx.roster` from the entries a workflow's roster still has (#794; ADR 0063). A copy such as
  `const { Writer, ...readers } = roster` kept every entry in the type, so a call to
  `ctx.roster.Writer` compiled and failed at run time. That call now fails typecheck. A copy that
  adds or changes an entry, such as `{ ...roster, Extra: { … } }`, is refused: name the entries in a
  `defineRoster` call instead. A generic helper that passes a `TRoster extends AnyRoster` parameter
  on to `defineWorkflow` must take `AnyRoster` instead.
- List prompt warnings in a package's `validate --json` (#860). A package that declares its prompt
  sets on the manifest got them only on stderr. `package.prompts[].entries[].warnings` now carries
  them, as `workflow.prompts[].entries[].warnings` does for a workflow's own sets. A set listed in
  several places gets the warnings of all of them once.
- Put the run summary in the dry-run report (#686). `execute --dry-run --json` has a `summary` in
  the shape of `inspect --json --summary`, also under `rehearsal` in a failure document, so a script
  can read child frames and counts without importing from `dist/`. It is null when a resume was
  refused before the body ran.
- List only replayed effects under `replays` in a dry-run report (#656). A first rehearsal of a
  workflow with nothing but local effects listed all of them, although they had just run, and so did
  a refused preview of a completed run.
- Say why worktree isolation could not find the repository (#534). Every failure of the lookup was
  reported as `Worktree isolation requires a Git working tree with a committed HEAD.`, also when Git
  itself failed. That message now ends with Git's own reason, and a spawn or I/O error, a timeout or
  a signal gets `could not resolve the Git working tree because Git failed: …` instead. The message
  for a missing or unusable Git ends with the cause too. Both stay configuration errors.
- Warn in a dry-run resume when `worktrees.root` differs from the cache root the run pinned (#517;
  amends ADR 0016). The preview already kept the pinned root but did not say that it ignored the
  other one. It now records the real resume's warning.
- Preview a merge that already recorded its preparation as the real resume finishes it (#512; amends
  ADR 0016). After a merge failed or was interrupted and `HEAD` or the target moved, a dry-run
  resume merged onto the new commit and could report other conflicts. It now uses the recorded base,
  inputs, date, identity and result, writes nothing, and reports `baseSource: "recorded"`. A target
  that changed since fails the preview with the real run's error.
- Refuse an accepted resume that strict replay would stop before the run changes (#422; amends ADR
  0006). `--strict-replay --accept-code-change` recorded the acceptance and then failed when a live
  step came before unvisited recorded work, or after a healed step. It now returns
  `run.incompatible` with nothing changed, as the other divergences do, and `next` offers the fork
  and the same resume without `--strict-replay`. The fork reuses the recorded work that the body
  reaches later, and repeats only the first dependent of a healed step. `runWorkflow` rejects with a
  bare `ReplayDivergenceError`, which is now public. The check assumes that unfinished steps succeed
  at once, so it can refuse a strict resume of concurrent branches that used to complete: drop
  `--strict-replay` for it.
- Refuse in the `--dry-run --resume --accept-code-change` preview what the real accepted resume
  refuses, also when the workflow body catches the refusal and falls back (#604; amends ADR 0006).
  The preview reported such a resume as admitted. It now returns the same `run.incompatible`
  document, with its rehearsal report.
- Rehearse a resume past an answer that is already delivered (#425). `execute --dry-run --resume`
  copied only the run record, so a question answered with `workflow answer` but not yet consumed
  still ended the preview as suspended, while the real resume continued. The preview now consumes a
  copy of the delivery, and the real resume still finds the original.
- Let `nextTicket` be told which ticket to pick (#684; amends ADR 0048). With `prefer: N` the pick
  is that ticket with its own status, such as `held` or `waiting`. For a ticket that is closed or
  not in the epic, the pick is null and `preferred` says which, and another ticket is never picked
  instead. Calls without `prefer` and their types are unchanged. execute-epic-ticket's `ticket`
  input uses it.
- Let the next-ticket selector see tickets that only an epic's checklist names (#688; amends ADR
  0048). An issue can be a sub-issue of one epic only, and an epic can have 100, so a longer
  checklist hid the rest. `checklistOnly(snapshot)` lists them, `gh.epic.items` reads up to 100, and
  `withChecklistItems` makes them items in checklist order. Each item now has an `origin`.
  `epic.snapshot` alone keeps its command and its meaning. execute-epic-ticket and epic-burndown now
  work through the whole list, and also an epic that has a checklist and no sub-issues. In an epic's
  text, a number above 2147483647, the largest GitHub's GraphQL API takes, no longer counts as an
  issue number.
- Let `gh.issue.create` find an issue that another run filed (#683; amends ADR 0046). Give it a
  `key`, a name of your own for the issue: a run started again under a new run ID then gets the open
  issue with that key and `created: false` instead of a duplicate. An issue under another parent
  comes back as `parentConflict`. Creates without a key are unchanged. execute-epic-ticket files its
  slices, follow-ups and follow-up epic with keys and no longer searches by title, so an existing
  follow-up epic without a key is not found: pass `followupEpic` on the first run after this change.
  Finish a run that has already filed issues before you upgrade: its filing steps changed, so it
  cannot resume, and a new run does not find those issues.
- Add `gh.label.ensure`, `gh.issue.addLabels` and `gh.issue.removeLabels` to `quiet-choir/github`
  (#682; amends ADR 0046). Each reads first and writes only what differs: a repository label is
  created only when it is missing, and removing a label the issue does not have succeeds without a
  write. execute-epic-ticket uses them for its `needs-decision` label instead of raw `gh api` steps.
- Add `gh.issue.edit` and `gh.pr.close` to `quiet-choir/github` (#668; amends ADR 0046 and ADR
  0047). `issue.edit` changes an issue's title or body. A new body comes with `expectBody`, the body
  it was made from; if someone else edited the issue meanwhile, nothing changes and the result says
  `reason: 'body-changed'`. `pr.close` closes an open pull request and returns `acted: false` for a
  closed or merged one. merge-down now lists new follow-ups in the follow-up epic's checklist, and
  closes a Dependabot pull request that is still open 90 seconds after its closing comment instead
  of ending `blocked`. execute-epic-ticket ticks and extends the epic checklist with `issue.edit`,
  so it reads the body again, instead of overwriting it, when someone else edited it meanwhile. An
  unfinished run of either package needs `--accept-code-change` to resume.
- Settle a wrapped failure with the kind of its attempt (#599; amends ADRs 0007 and 0008). When a
  mapper inside a nested map wrapped an effect's error, the outer `onError: 'return'` map item or
  child frame saved kind `unknown`, although the attempt and `rootCause` said, for example,
  `timeout`. It now saves the attempt's kind; the message is still the wrapper's. Outcomes that are
  already saved replay as they are.
- Keep the error kind of a refused execution in `workflow events` after a resume (#515; amends ADR
  0038). A run refused before any attempt, such as for a missing grant, wrote `errorKind` and
  `retryable` on its live `run.failed` line, but the line replayed from the record lost both once a
  resume replaced `rootCause`. A `run.failed` entry that names a root effect now keeps `errorKind`
  in the record (`RunEvent`, record schema revision 24), so `inspect --json` shows it too. Entries
  saved before are read as they were.
- Record kind `configuration` for a configuration failure inside an attempt (#514; amends ADR 0007).
  A missing harness adapter, a command without a process runner or a worktree base that does not
  resolve recorded `unknown` on the attempt, on `rootCause` and in events, although a refusal before
  an attempt already said `configuration`. Such a failure is still never retried or settled:
  `retry.on` accepts `configuration` and matches nothing. An adapter or fixture that claims the kind
  is still `unknown`. Saved records keep the kind they have.
- Let `ctx.readFile` and `ctx.writeFile` settle a path that does not resolve (#756; amends ADRs 0007
  and 0021). A parent that is a regular file, a symlink loop, an unreadable directory or a dangling
  symlink rejected the run even with `onError: 'return'`, recorded no step, and suggested
  `--accept-code-change`. It is now the step's failure, with reason `io`, or `not-regular` for a
  dangling symlink. Without `onError: 'return'` the hint is a plain resume. A completed step whose
  symlink broke later fails the run the same way instead of asking for a fork, and one without a
  symlink replays. Invalid options and paths or symlink targets outside cwd still reject before the
  effect. Identities of paths that resolve do not change.
- Say why a settled `ctx.readFile` or `ctx.writeFile` failed (#755; amends ADRs 0007 and 0021). Its
  error, a `FileStepError`, gains `reason` (`missing`, `exists`, `changed`, `not-regular`,
  `too-large`, `not-utf8` or `io`), the `path` as the workflow passed it and, after a failed
  `ifMatch`, `foundSha256`. Messages no longer hold the absolute path: a missing file now reads
  `ENOENT: cannot read docs/a.md; the file does not exist.`, and an `ifMatch` failure names the path
  and what it found. **Behavior change:** a missing file is kind `unknown`, not `process`, so
  `retry.on: ['process']` no longer retries it. The same holds for any other `ENOENT` or `EPIPE`
  error that did not come from starting a process, such as one from `node:fs` in a step callback.
  Record schema revision 24; failures saved before replay as they were.
- Add two GitHub reads (#669; amends ADR 0044). `issue.kind` says whether a number names an issue, a
  pull request or nothing (`missing`: a 404, a deleted or a transferred issue), with its title and
  state. `issue.timeline` lists the events of an issue or pull request, all of them or only the
  names in `events`. The merge-down and execute-epic-ticket packages use them in place of raw `gh`
  calls. In merge-down, a pull request that names an issue its repository does not have now lands
  without a linked issue; before, the run failed.
- Let the windows of the GitHub waits pass in a dry run (#673; amends ADRs 0016 and 0045). The
  checks of a rehearsed wait run back to back, so `graceMs`, `staleGraceMs` and the settle of
  `codeqlReviewer` never expired and the rehearsal suspended. They now follow the virtual time of
  the rehearsed checks, as does the `now` a custom `ReviewerBot` gets. Live runs still use the wall
  clock.
- Let `waitChecks` and `waitReview` accept the head that a force-push replaced as a stale view
  (#666; amends ADR 0045). Pass its full SHA as `previousHead`, with a positive `staleGraceMs`:
  while GitHub still reports it inside that window the wait keeps waiting, and after the window it
  ends with `head-moved`. Before, a wait that started too soon after a rebase push ended at once. It
  is part of the wait's identity only when given, so existing waits are unaffected. The merge-down
  package passes the head its push replaced; it keeps its poll for the new head, because `pr.edit`
  needs it too.
- Return the author of a pull request from `pr.view` (#667; amends ADR 0044): `author` is the login,
  or `ghost` for a deleted account, and `authorIsBot` says whether it is a bot. The merge-down
  package now takes a pull request as a dependency update when the Dependabot bot opened it, not
  when its branch starts with `dependabot/`. The response schema requires the field, so add `author`
  to a hand-written `pr.view` fixture.
- Judge CI on the latest run of each check (#665; amends ADRs 0044 and 0045). A run that a
  concurrency group cancelled for a newer duplicate, and an attempt that a rerun replaced, no longer
  fail a passing commit in `pr.view`, `waitChecks`, `waitReview` and the exported `summarizeChecks`,
  nor in the merge-down package. `checks.items` holds only the runs that count. A failing `push` run
  still fails beside a passing `pull_request` run, and a check that has only cancelled runs still
  fails. A newer run of the same event that skipped the job also replaces an earlier failure. The
  identities of `pr.view`, `waitChecks` and `waitReview` changed, so a run that has a completed
  `pr.view`, or a `waitChecks` or `waitReview` in any state, open or completed, refuses to resume:
  start a new run. `waitPr` is unaffected.
- Keep `truncated` when `workflow fixtures` exports a command whose output was cut (#865; amends ADR
  0016). An exec result rule takes an optional `truncated`, and export writes it for a completed
  command, for one that failed on its exit code and for a `context.exec` command, which got no rule
  before. The replay used to report `truncated: false`, so a body that branches on it took the other
  path. Rules for complete output do not change.
- Bound the output of `context.exec` commands that a run records for fixture export to 16 MiB over
  all its steps (#524; amends ADR 0016). Only each step's attempt was bounded, to 1 MiB, so a map of
  many chatty steps kept growing the record. Past the bound a step counts its commands as omitted,
  and `workflow fixtures` now warns, naming the steps whose commands it cannot export. A replay
  fails at the first missing command, as before.
- Let an exec fixture rule find a command by its `op` label (#675; amends ADR 0016 and ADR 0044).
  `{ "step": "review", "op": "pr.head", "json": … }` answers that read of a GitHub wait, where a
  rule had to repeat the whole GraphQL query. Every read of `quiet-choir/github` and of its waits
  has an op; `docs/github.md` lists those of the waits. `context.exec` and a command poll's
  `commandOptions` now accept `meta`, which only labels the command, and a custom process runner
  sees it as `ProcessRunRequest.meta`. Identity does not change, so waiting runs resume.
- Warn about unused fixture rules after a real run (#508; amends ADR 0016). A run under
  `--harness fixture` or `--harness NAME=fixture:FILE` that completes now names the agent rules,
  exec rules and decision entries that matched nothing, in the result's `warnings` and on stderr.
  Before, only `--dry-run` did, so a mistyped exec rule went unnoticed while the real command ran.
  After a resume, the rules for steps replayed from a checkpoint are listed too.
  `workflow answer --resume` now prints the warnings of a completed run on stderr, as `execute` and
  `resume` do; before, only its JSON result had them.
- Add `std.exec.repositoryPrefix` (#775). Captured files and merge conflicts name paths from the
  repository root, while a run started in a subdirectory works from there. The helper records one
  `git rev-parse --show-prefix` and maps paths both ways (`toRoot`, `toCwd`). Its `root` is a `cwd`
  that starts an isolated call at the root of its checkout.
- Remove a completed isolated call's checkout as soon as its result is saved (#795; amends ADR
  0022), not when the execution ends. A wide fan-out no longer holds every checkout, with its
  installed dependencies, at once. `keep: 'none'` also removes a failed attempt's checkout at once,
  and `keep: 'all'` still keeps everything. A `ctx.worktree` handle keeps its checkout until the
  execution ends.
- Let an isolated agent call declare that it only reads (#770; amends ADR 0022).
  `worktree: { base, access: 'read' }` fails the attempt with kind `permission` when the agent
  changed its checkout, naming the files, and makes no snapshot commit or pin. `retry.on` and
  `onError: 'return'` apply, so a reviewer no longer needs a check of its receipt in the workflow
  body, and may use `value()`. Existing calls keep their identity.
- Keep a handle's snapshot when an effect on it changes nothing (#774; amends ADR 0022). Before, a
  command that only read, or an agent that edited nothing, still added a snapshot commit and a pin
  to a handle that earlier effects had changed. Its receipt now repeats the previous `commit`, so a
  workflow can tell the two apart. The guide shows how to list what one agent, command or step
  changed, and how to merge a handle without a later check's by-products.
- Let `ctx.merge` publish exactly what was verified (#768; amends ADR 0022). `from: integrated`
  fast-forwards a checkout or branch target to an earlier merge's commit, and `onto: COMMIT` pins
  the commit an integration starts from. Both refuse a target that moved, naming both commits, in a
  dry run too. Without them, a merge still starts from whatever its target holds, so a commit made
  during an approval wait lands under a tree that no check ran on. A merge result now has a `base`,
  the commit it started from. A workflow whose own strict schema parses a merge result must allow
  it. `std.patterns.isolatedEdits` takes `merge.onto`, and its result is unchanged. Existing merges
  keep their identity.
- Say why a settled `ctx.merge` was refused (#796; amends ADR 0007). With `onError: 'return'` its
  error is now a `MergeStepError` with an optional `reason`, such as `conflict`, `dirty-target`,
  `target-moved` or `branch-occupied`, the `target`, and the `expected` and `actual` commits of a
  target that moved. An `onConflict: 'fail'` refusal lists every conflicting input in `conflicts`;
  before, the merge stopped at the first one and kept its paths only in the message. Messages and
  kinds are unchanged, except that a refused fast-forward reads `Git merge failed`, not
  `Git -c failed`. Run records are now schema revision 25; older records replay without the fields.
- Widen the tested Claude Code range to 2.1.283..2.1.357 (#437). `configuration doctor` and runs no
  longer warn inside it. The zero-cost contracts passed on Linux with 2.1.283, 2.1.290, 2.1.293,
  2.1.314, 2.1.335 and 2.1.357: `test:contract`, `test:contract -- --stream` and
  `test:contract:isolation`. The Codex range stays 0.157.1..0.160.0. The recipe for widening a range
  in `docs/harness-controls.md` now includes the isolation contract. That script refuses to test
  Claude below `/tmp/claude-<uid>`, where 2.1.335 and later load no `CLAUDE.md`.
- Record more of the files that Claude loads on its own (#436, #568, #569). For an `inherit` call,
  `projectInstructions` listed only the user `CLAUDE.md`. It now also lists, by path and digest, the
  `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md` and `.claude/rules` files from the filesystem
  root down to `cwd`, the user's `rules/`, `@` imports, the auto-memory index, and the skills and
  commands of `addDirs` directories. A call that restores
  `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD` through `env.set` also gets the `CLAUDE.md` and
  rule files of its `addDirs`, in restricted mode too. Detection does not parse Markdown, so it also
  lists a file that an `@path` in code names. `docs/harness-isolation.md` has the rules and what is
  still not detected, such as the project's own skills, agent definitions and output styles.
  Detection now also runs once per distinct `addDirs`, for custom adapters too. The public
  `InstructionSource.kind` gains `rule`, `command` and `memory`. That is record schema revision 26:
  older records read and resume unchanged, and an older build refuses a record that holds a new
  kind. `configuration doctor` names the first five files an inherit call would load. Step identity
  does not change.
- Stop naming a wrong command for the harness doctor (#456; amends ADR 0040). The `harnessWarnings`
  entry for an untested CLI version now says ``run `configuration doctor --harness NAME` `` without
  the program word `quiet-choir`, like other saved hints. The blocked verdict line of
  `configuration doctor` names the launcher in use, such as `node /checkout/bin/run.js`. A run that
  already saved the old text gains one more warning if it resumes on an untested version.
- Pass `configuration doctor` for a Codex that is signed in with a ChatGPT account (#677; amends ADR
  0040). The server refuses the probe's fake model with other words there, so the doctor reported
  `FAIL codex argv`, `FAIL codex enums` and `blocked` on a working machine. It now accepts that
  refusal, names the sign-in in the argv check, and reports the effort values as unverified (`WARN`;
  `--strict` still fails them).
- Stop restricted Codex calls from syncing OpenAI's curated plugins (#601; amends ADR 0023). Every
  `codex exec` started a background Git sync that contacted github.com, cloned into
  `CODEX_HOME/.tmp` and usually added the warning
  `Reaping leftover process group after leader exit.` Restricted calls now pass
  `--config features.plugins=false`. Set `config: { 'features.plugins': true }` to turn plugins back
  on. A whole `features` table in `config` replaces the default as well. `inherit` calls keep the
  user's setting, and the warning is documented as harmless there. The step identity is unchanged.
- Keep skills out of a Codex call with `instructions: 'none'` (#435; amends ADR 0031). The
  descriptions of skills under `$HOME/.agents/skills`, the project's `.agents/skills` and
  `<cwd>/.codex/skills` still reached such a call. It now also passes
  `--config skills.include_instructions=false`, which removes the skill listing of every root. A
  prompt that contains `$skill-name` still loads that skill's body; disable a known file with
  `config: { 'skills.config': [{ path, enabled: false }] }`. Under `'none'`, `config` no longer
  accepts `skills.include_instructions` or a whole `skills` table. The step identity is unchanged:
  completed `'none'` steps keep replaying, and only new live calls differ.
- Let `std.exec.committedArtifact` replace a known version and return its failures (#789).
  `ifMatch: <sha256>` replaces the committed file with that hash and refuses a missing file, another
  version or a symbolic link before the checkout changes. `onError: 'return'` saves a failed write
  or merge and returns it as `Settled`. Without options the step keeps its identity, so completed
  writes still replay. An existing file is now refused with
  `Artifact <path> already exists at HEAD; pass ifMatch to replace it`, which replaces an `EEXIST`
  message that showed a private worktree path.
- Add `std.text.findQuote(source, quote)` and `std.text.plain(text)` (#788), so code can decide
  whether an agent's quote occurs in its source. The match ignores case, quotation marks, Markdown
  marks and line breaks, takes the parts around an ellipsis in order, and needs at least three words
  by default. It matches whole words and numbers only, so "limit is 10" is not in "limit is 100". It
  returns the passage as the source writes it.
- Add `std.data.ownedChange(change, owns)`, which checks that an isolated agent changed only the
  files it was given, before `ctx.merge` (#786). It returns the change, or the files that must not
  be merged. With `[]` it checks that a reading agent changed nothing. A renamed file is always
  refused, because a change does not say where the file came from.
- Let `std.types.oneOf` take a list known only at run time, such as `items.map((item) => item.key)`
  (#787). Its parameter type demanded a non-empty tuple, so that call needed a cast. An empty or
  repeated list still throws, and the new second argument names the keys in the message. Add
  `std.types.WorktreeChange`, the schema of the change an isolated agent call returns.
- Document how to approve exact data and pair settled results with their items (#785, #753). The
  human-review recipe and two Workflow Lab ports cut `details` at a byte offset, which could break a
  character and did not say that text was missing; they now use `std.text.clip`. `docs/questions.md`
  shows an approval bound to `std.data.digest`. `docs/std.md` and the durability reference state
  when the key order of a workflow value changes, and so why a hash of `JSON.stringify` is not
  stable. The failure-tolerant panel recipe points to `std.flow.each`.
- Keep runs of the `std.patterns` helpers resumable across quiet-choir releases that only reformat a
  pattern (#663; amends ADRs 0008 and 0068). A pattern's settled map hashed its mapper's compiled
  text, so any change to that text refused a run with completed items. Each mapper now has a version
  constant, which changes only with its behaviour. A run started before this release that completed
  items in such a pattern needs `--accept-code-change` once. Your own `ctx.map` calls, and those of
  `std.flow`, are identified as before.
- Warn about a Claude tool name that no known tool has (#780). Claude Code drops such a name without
  an error, so `tools: ['Read', 'WebSerch']` ran without the search tool, and under `requireGrants`
  it only looked like a missing exec grant. `workflow validate` and `workflow execute` now name the
  workflow, the roles, the tool and the closest known one, for roster entries and
  `defaults.claude.tools`. `mcp__` names are not reported, and nothing is refused that was accepted
  before. A grant refusal, its recovery hint and its `next` entry name the tool when it alone makes
  the access exec, also for a raw call; the record keeps it as `recoveryCause.unrecognizedTools`.
- Add `webSearch: 'disabled' | 'cached' | 'live'` to the Codex options (#781; amends ADR 0011). It
  sets the hosted search tool that Codex offers the model. `live` is `exec` access, like
  `networkAccess`; the other modes are `read`. A call that sets nothing keeps its fingerprint and
  Codex's own default, which is cached search in the tested versions, also for the `std.codex`
  fragments: add `webSearch: 'disabled'` to an entry that must not search.
  `config: { web_search: … }` and `extraArgs: ['--search']` are refused and name the option. A run
  whose completed Codex step used that `config` key must finish on the older build or be forked.
  Strict call sites refuse the option, named grants pin it, and under `requireGrants` a child role
  may narrow its parent's mode, takes a narrower one when it sets none, and cannot widen it. Run
  records use schema revision 27.
- Apply a registered harness's option transforms once (#620; amends ADR 0005). Options from a roster
  entry or `defaults.harnesses` went through the schema twice, so with `s => s + '!'` a roster call
  sent `a!!` where `bind` sent `a!`, and a transform to another type failed every call. A roster
  call, a bound call and a raw call with the same options now send the same request with the same
  fingerprint, and `access` sees the values the adapter gets. A raw or bound `model` is now sent as
  the schema transforms it. The request, access class, grant digest or fingerprint changes only
  where the second parse changed a value: for a transform that changes its own output, and for a
  roster call that passes `addDirs` when the entry has none and the schema has a default list, which
  the call now replaces, as on a bound call. A completed step of such a call does not match on
  resume: finish the run on the older build, or fork it.
- Refuse a role limit in a registered harness's `capabilityKeys` (#619; amends ADR 0027).
  `defineHarness` now rejects `timeoutMs`, `idleTimeoutMs`, `maxTurns` and `maxBudgetUsd` there, and
  so does loading a workflow that registers a raw declaration. A roster entry's limits never reached
  the harness's `access` function or a grant check, so such a key looked like a grant control and
  checked nothing. Remove the key, and do not decide `access` on a limit.
- Grade the draft of the
  [decide-then-act recipe](docs/decision-providers.md#walkthrough-decide-then-act) on two questions
  in one call (#20). The reply is sent only when it is both grounded in the ticket and resolves it.
  A fixture file copied from the recipe needs an answer for the new `grounded` question.
- Give a grant failure on a run's first effect its recovery hint and `next` entry (#480; amends ADR
  0006). Such a run has recorded no step or map, so it got neither, although resuming with `--grant`
  completes it. Every other cause on an empty run still gets none.
- Accept `--grant` on `workflow resume` (#479; amends ADR 0006), with the meaning it has on
  `execute`. A grant failure's `next` entry is now `resume RUN --state-dir DIR --grant ROLE`, not
  `execute --resume --run-id RUN …`, and its recovery hint names `workflow resume RUN --grant ROLE`,
  or the `grants` option for an embedded run without a stored entrypoint. `--profile`, `--policy`,
  `--policy-reset` and `--allow-model-override` stay on `execute --resume` and `start --resume`.
- Point a bound or roster call that passes `profile` at `defineRoster` and `ctx.roster.Name` (#731).
  The old message said to bind `profile` or to call the harness client directly, and both refuse it
  too. The refusal is now a `ConfigurationError`, as at `bind`, not a `TypeError`.
- Name roles and roster entries, not profiles, in the remaining messages (#698, #624). A misspelled
  `--profile` name fails with `Unknown override role: X.`; the step warnings read
  `Role X: N permission denials reported.` and `no-tool-use: Role X expects tool use, …`; and the
  turn-limit, budget-limit and idle-timeout hints, the grant recovery hint and `next` entry, the
  dry-run limit warning and the `sensitiveOptions` refusal of `defineHarness` changed the same way.
  The `no-tool-use:` prefix, the `--profile` flag and the `profile` record fields keep their names.
  Text already saved in a run record does not change.
- Refuse at load a template that compares an enum or literal parameter with a string it can never
  hold (#797; ADR 0064). `{% if lens == 'user_needs' %}` with an option named `user-needs` always
  took the `else` branch, and nothing said so. The check now fails with the file, the line, the
  literal and the options, for `==`, `!=`, `in [...]` and `not in [...]`, also through dotted paths.
  When several prompts share a file, the literal must be an option of at least one of them. A
  workflow with such a comparison is refused by `validate`, `execute` and `runWorkflow`, also on
  resume: correct the literal, then resume with `--accept-code-change`, or fork if that changes the
  prompt of a completed call. The same check no longer calls a parameter named like a template
  global (`range`, `dict`, `namespace`) unused, and it now reports a misspelled path under one.
- Warn at load when a tag ends a line of template text and joins the next line to it (#765; ADR
  0064). `trimBlocks` removes the newline after every block tag and comment, so
  `Location: {{ file }}{% if line %}:{{ line }}{% endif %}` glued the next line on and nothing
  reported it. `workflow validate`, `execute` and `list-defs` now name the file, line and tag, in
  fragments too. End the tag with `+%}` to keep the line break or with `-%}` if the join is
  intended. `docs/prompts.md` gains a Whitespace section with rendered recipes. The check found four
  joined lines in the bundled packages, now fixed: the epic implementer's repair prompt, the epic
  planner's prompt for a ticket already started, the prompt that writes the pull request, and
  merge-down's retry of an incomplete Codex triage. A package run in progress needs
  `--accept-code-change` to resume, and a fork if it completed one of those calls.
- Give package authors one ignore pattern that keeps Prettier off every package's prompt templates,
  `**/*.quiet-choir/prompts/` (#674). A formatter that rewraps a template changes step identity.
  `docs/packages.md` says where the line goes.
- Let `workflow list` report and `workflow rm` remove a launch that holds only a runner record whose
  log is gone, once that runner is dead (#598; amends ADR 0055). Since #465 it counted as in flight
  for good and had to be deleted by hand. A record bound to another log than the one present is
  still never trusted.
- Keep a live owner's lock that was moved aside by mistake and could not be put back (#595; amends
  ADR 0030). When another process took the lock path in that moment, the failure was hidden and the
  next owner deleted the displaced lock with its child records. The command that moved it now names
  the tombstone where the lock is kept in its message, and in `error.details.tombstone` for a
  `run.locked` or `worktree.locked` refusal, and carries the cause. `workflow tick` puts that
  message on its `locked` entry and leaves the run alone until the next tick, and `workflow prune`
  warns when it happens while finishing an interrupted removal. A sweep leaves a `.gone` tombstone
  whose recorded owner is alive or unverifiable, and removes it once that process is gone. The
  worktree administration lock follows the same rules. The lock layout is unchanged.
- Let `workflow rm ID --unreadable` remove a flat run whose `<runId>` path is a file instead of a
  directory (#555; amends ADR 0060). `rm` called such a run damaged and named `--unreadable`, which
  then always refused it with `run.locked`. It now takes only the legacy guard, moves the file away
  first and deletes the flat record. It still refuses while another process holds the guard, and it
  never follows a link.
- Add `workflow prune --leftover-launches`, which removes the launch directories of starts that
  failed before their record, logs included (#462; ADR 0070, amends ADRs 0050 and 0055). They had to
  be removed one `workflow rm ID` at a time. The flag counts as a filter and alone removes no run;
  `--older-than` also applies to leftovers, `--status` and `--missing-cwd` do not. A leftover whose
  start may still be running, or whose guard is held, is skipped with its reason. The JSON result
  gains `leftoverLaunches: {removed, skipped}` and `filters.leftoverLaunches`. Prune without the
  flag is unchanged.
- Say in `run.not_found` when the ID names only the launch directory of a start that failed before
  its record (#463). The message names the directory and its log. Once the leftover can be removed
  it also names `workflow list` and `workflow rm ID`, and `next` has that `rm` command; while the
  start may still be running it suggests no removal, which `rm` would refuse. The new
  `error.details.leftoverLaunch` is `{path, log, removable}`. Other missing IDs read as before.
- Report a run whose record has lost a part, such as `run.json` without `journal.jsonl`, as
  `run.unreadable` from every command (#471; amends ADR 0060). `inspect`, `resume`, `cancel`,
  `events` and the others answered `run.not_found` and listed the same run as present; only `rm` and
  `pending --run` told the two apart. The exit code is still 3, `error.details.filesystemCode` is
  `ENOENT` and the message names the missing file. `workflow prune` skips a run damaged after it was
  selected as `refused` instead of `gone`.
- Show the child processes of a run whose lock has a missing or damaged `owner.json` (#416).
  `workflow inspect` listed none, so it could print an `Unlock:` hint for a command that
  `workflow unlock` then refused with `run.orphans`. It now prints their `Process:` lines and gives
  no hint while one is alive or unverifiable. In JSON, `ownership.processes` (also returned by
  `inspectRunOwnership`) holds these records for such a lock instead of `[]`; its shape is the same.
- Let a run recover from a Git read that was too long (#790; ADR 0021). `std.exec.git` and the
  helpers on top of it (`head`, `status`, `assertClean`, `diff`, `diffStat`, `changedFiles`,
  `commits`, `log`) threw `Incomplete Git output` after the truncated output was already saved, so
  resuming with a larger `maxOutputBytes` failed the same way. The step now fails with kind
  `output-limit` and stays unfinished, and the resume reads again. Any plain command can ask for
  this with the new `ctx.exec` option `overflow: 'fail'`; the default still completes with the first
  and last half. The option is policy, so existing steps replay unchanged. A step already saved with
  truncated output still refuses, and its message now says how to continue. With `onError: 'return'`
  the failure settles, so it replays whatever the cap is.
- Pass named host variables to a command without hashing their values (#792; ADR 0021).
  `ctx.exec(id, argv, { inheritEnv: false, passEnv: ['PATH', 'HOME'] })` starts the command with
  those host variables, the `env` overlay and the run metadata only. The step's identity and the
  record hold the sorted names, never the values, so a resume from a shell with another `PATH`
  reuses the completed step and an exported fixture rule matches on another machine. Copying the
  values into `env` did neither. `ctx.exec.json`, `context.exec` and command polls take it too. It
  is refused with the inherited environment, for a name that is not an identifier and for
  `QUIET_CHOIR_` names. A custom `ProcessRunner` must honor the new `ProcessRunRequest.passEnv`.
  Existing identities are unchanged; the field is part of record schema revision 23.
- Export every command failure as a fixture rule (#507; ADR 0007, ADR 0016). `workflow fixtures`
  wrote nothing for a command that could not start, timed out, was killed by a signal or hit the
  output limit, so replaying the file failed at that step. It now writes an exec `error` rule with
  the recorded message and `kind`, and a new optional `diagnostics` object: `code`, `signal`,
  `stdout`, `stderr`, `truncated`, `started` and `parsed`. Hand-written error rules can use it too,
  for example to give a simulated timeout its signal and partial output. Inner `context.exec`
  failures export their kind, message and `started`. Rules for rejected exits and schema failures
  are unchanged, and an absorbed configuration error still exports none.
- Name the stderr reason in a failed command's message (#763; ADR 0007). A rejected exit or signal,
  and an `exec.json` accepted nonzero exit without JSON, now end with what the command printed:
  `Command exited with 128. stderr: fatal: Needed a single revision` instead of
  `Command exited with 128.`. This covers `std.exec.git` and every `ctx.exec` and `context.exec`
  call; the kind, the diagnostics and what `workflow fixtures` exports are unchanged. The text also
  reaches run errors, events and notifications, so do not print secrets on stderr.
- Keep the start of a failed command's output as well as its end (#762; ADR 0007). A tool that
  prints its error first and a stack trace or a long report after it lost the useful line, because
  only the last 1024 characters of each stream were kept. `ExecDiagnostics` and `ExecStepError` gain
  `stdoutHead` and `stderrHead`: at most 1024 characters, present only when the tail misses the
  start. This covers timeouts and signals too. `inspect` prints the stderr head, and
  `workflow fixtures` writes the head followed by the tail. An `exec.json` failure without JSON on
  stdout now exports a rule for output up to 2047 characters, not 1023. Part of record schema
  revision 23.
- Say whether, how long and how completely a settled command ran (#760, #761; ADR 0007). The
  `ExecStepError` of `ctx.exec`, `ctx.exec.json` and `context.exec` under `onError: 'return'` gains
  `started`, `truncated` and `durationMs`. `started` is false for a command that could not start,
  such as a missing executable or directory, and true for one that exited, was signalled or timed
  out. `ExecDiagnostics` has it too, and `inspect` prints `Command did not start`. A custom
  `ProcessRunner` reports it with `phase: 'spawn'` on its error or on the error's `cause`. Launch
  errors that Node throws at once, such as an argument list that is too long, now read
  `Cannot start <binary>: ...`; an agent call that fails that way has kind `process` instead of
  `unknown`, which `retry.on` can see. When the runtime's own Git or `setup` fails around a command
  with a `worktree`, `started` says whether the command had run, and Git's exit code and output no
  longer appear as the command's; the message gives the reason. The command verdict recipe returns
  `verdict: 'green' | 'red' | 'not-run'`. Record schema revision 23: older records read, replay and
  fork unchanged, and an older build refuses to rewrite a newer record.
- An unfinished run of the merge-down package cannot resume after this update, even with
  `--accept-code-change`: the new `ci` and `mergeMethod` inputs have defaults, so its saved input
  parses to another value (#737, #738). The same holds for an execute-epic-ticket run that has
  completed an implementer's call, whose prompt changed (#751), or a step under `land/`, whose
  child's input and schemas changed. Finish such runs before updating, or start new ones.
- execute-epic-ticket's implementer reports a criterion that only the full check suite can show
  (such as "the check suite passes") as done once its focused checks pass, with the evidence
  "verified by the workflow's check suite", instead of `partial`, which sent a finished
  implementation to a follow-up round (#751).
- `quiet-choir/github`'s `pr.merge` merges a pull request in a GitHub-native stack (#747): when the
  synchronous merge answers GitHub's "use the asynchronous merge endpoint" 403, it requests an
  asynchronous direct merge with the same method and pinned SHA, polls it, and confirms the merge,
  returning the same result shape. GitHub merges the open pull requests below a stacked one with it,
  so the step merges only the lowest open one and returns `not-mergeable` for any other.
- merge-down lands the bottom PR of a GitHub-native stack (#747): on the same 403 the land step
  requests an asynchronous direct merge pinned to the gated head and polls it, retrying when GitHub
  answers with an error. A PR higher in the stack does not target the default branch, so the land
  step refuses it.
- A new `epic-burndown.quiet-choir` package runs execute-epic-ticket once per ticket, as a typed
  inline child, until the epic is done or a run returns a status a person must act on, passing the
  follow-up epic along.
- execute-epic-ticket takes `branchPrefix` and `holdLabels` (#739): an epic whose PRs are named
  `<prefix><N>-…` (say `plx/issue-5-slug`) is surveyed with them in flight, new ticket branches
  follow the prefix, and a repository's own hold labels replace `blocked` and `on-hold`.
  `needs-decision` always holds, because the workflow sets it when it asks a question. The defaults
  keep every step's identity.
- merge-down lands a pull request that closes several issues instead of blocking it at prepare
  (#736): every other issue of the repository is reviewed with the primary one (issue.md holds them
  all), land confirms or performs each close, and the ledger lists them in `alsoClosed`. It blocks
  at `review` when the review finds one of them unfinished, because the merge would close it.
- merge-down takes `ci: 'ignore'` (#738), also as an execute-epic-ticket `mergeDown` override, for a
  repository whose GitHub CI cannot run: the gate and land skip the CI waits and the land guard's
  rollup check, and the ledger notes it; the local check suite and the reviewers still gate. The
  default `require` keeps every step's identity.
- merge-down takes `mergeMethod` (`squash` by default, `merge` or `rebase`; #737), also as an
  execute-epic-ticket `mergeDown` override, so a repository that keeps a PR's commits can land it
  with a merge commit. A squash run's land step keeps its identity.
- The merge-down and execute-epic-ticket packages take an optional `toolchain` input (#735): `read`
  and `edit` shell rules that replace the npm rules of their agents, and `guidance` that replaces
  the npm formatting, focused-check and lockfile instructions in their prompts, so they can land and
  implement work in repositories that are not npm projects. execute-epic-ticket passes it to its
  merge-down child. Without it, the roster calls, their fingerprints and the rendered prompts are
  unchanged.
- Stop reporting complete command output as truncated when quiet-choir itself stalls (#414). The
  two-second limit on draining a finished command's pipes could expire before Node.js had read
  output and an end of file that had already arrived, for example during a synchronous compile. A
  worktree Git call then failed with `Git output exceeded its capture limit.`, and `ctx.exec.json`
  with `output-limit`, although nothing was missing. Pending output is now read before the limit is
  judged. If something really holds Git's pipes open, the message is now
  `Git <command> output is incomplete: its pipes were closed before they ended.`
- Count a process group that holds only zombies as gone at once on macOS too (#400). macOS refuses
  even a zero signal to such a group, so quiet-choir could not confirm that the group had exited
  until Node.js reaped its leader, and it sent one more signal or reported the state as `unknown`. A
  group that refuses the signal and still has a live member stays `unknown`, and `--kill-orphans`
  never signals it.
- Keep the types of `done` in a `ctx.wait` command poll source built by spreading, such as
  `poll: { ...source, ...command, done: … }` (#525). `workflow validate` could reject one that has a
  `noteSchema` (TS7006, TS2322) when an observer poll with the same note type came earlier in the
  workflow, and TypeScript 7.0 rejected every one. The inline form always worked. Only the order of
  the members of `CommandPollSource` changes.
- Report literal step IDs reused on a `ctx.within` view held in `let` or `var` (#532, ADR 0041).
  QC005 checked only views in a `const`. It now also checks a `let` or `var` that has an initializer
  and is never assigned again, for agents too. Views passed to a helper are still not checked.
- Report literal step IDs reused through roster and bound agents (#612, ADR 0041). QC005 now covers
  `ctx.roster.Name`, agents from `bind` and a `const` that holds one. An agent uses the ID namespace
  of its context, so an ID shared by `ctx.claude` and `ctx.roster.Name` is a reuse. A decision
  through a roster decider now counts as a durable effect, so QC001 reports one that is not awaited.
  `workflow validate` can therefore fail on a workflow that passed before.
- Stop QC005 from reporting IDs that run under different prefixes (#612, ADR 0041). It compared the
  IDs of a helper with the workflow body around it even when the helper was passed by name, as in
  `ctx.scope('plan', plan)`, and it treated two contexts in one function, such as
  `compare(left, right)`, as one. It now compares a helper with the body only where the body calls
  it directly. In a function with a context parameter of its own it checks only that context, and
  none when there are two.
- Keep the package text of a human `workflow list-defs` row in the fourth column (#646). A package
  workflow without its own description now has an empty description column; before, the package text
  moved into it.
- Read a JSON file again when a CommonJS module requires it from outside the workflow's or package's
  directory (#641). After an edit, a second load in the same process, such as a later run of one
  `tick`, used the old contents while the source fingerprint had the new ones. The tsx update below
  fixes the same problem for code. It also lets a `.cts` module that an ESM workflow or package
  imports require `helper.cts` as `./helper.cjs`, which failed with `Cannot find module` (#644).
- Let `defineRoster` type entries with free-form JSON controls (#710). A Claude entry with
  `mcpServers`, `settings` or `agents`, or a Codex entry with `config`, failed to type-check with
  TS2589, so authors had to hide those keys behind a cast. `DeepReadonlyOption` now stops at
  `JsonValue` and accepts any readonly JSON there; unknown keys and values that are not JSON are
  still refused. Remove the cast.
- Update every dependency, including zod 4.6.7, `@oclif/core` 5 and TypeScript 7.1 for development.
  zod's new pattern for `z.email()` changes the identity of a step whose schema contains one: a run
  with such a completed step is refused on resume and needs a fork. Every other encoding is the
  same, because quiet-choir drops the `format: "starts_with"`, `"ends_with"` and `"includes"` that
  zod 4.6 adds to `startsWith`, `endsWith` and `includes`.
- Support Node.js 26 only, from 26.2. `engines.node` is `^26.2.0`, so `npm ci` in a checkout refuses
  22.x and 24.x, which were supported before, and the CLI exits 78 with an explanation when another
  Node.js starts it. Node.js 22 leaves support in April 2027. On 22.23 and later, and on 26.0 and
  26.1, an `.mts` workflow could fail to load a local `.ts` module that imports quiet-choir. An
  installed `quiet-choir` now prints follow-up commands with the full path of the running Node.js
  when PATH's `node` is another one. The bundled `@types/node` moves from 22.13 to 26.2, which
  changes two checks. The type check refuses APIs that Node.js has removed since, such as
  `Dirent.path`, and `workflow validate` now reports `statSync` and `lstatSync` in a workflow body
  (QC002), which it missed. The Node.js version in a record does not block a resume, but a resume
  type-checks again: a workflow that used a removed API must be corrected first, and a completed
  step that changes with it needs a fork.
- Record where a failed attempt's error came from, and export fixtures by it instead of by error
  text (#831; ADR 0007). Every failed or cancelled attempt in `steps[].attemptHistory` now carries
  `failureOrigin`: `configuration`, `command-exit`, `command-no-json`, `command-schema` or `other`.
  `workflow fixtures` reads it from a step's latest attempt, so three misread failures export
  correctly: a decision that failed with another library's error named `ConfigurationError` gets its
  error entry, one that failed with a renamed subclass of quiet-choir's `ConfigurationError` gets
  none, and a custom `ProcessRunner`'s own `ExecError` whose message reads like a rejected exit gets
  no result rule. Rewording a message no longer changes which failures export or which rule a
  command failure gets; agent and decision error entries still carry the recorded message. The
  fixture format, step identity, retry, settlement, error kinds and events are unchanged. Record
  schema revision 22: older records read, resume and export as before, attempts without the field
  still by their text, and an older build refuses to rewrite a newer record.
- Type the callbacks of `std.patterns.escalate` (`accept`, `prompts.work`) and
  `std.patterns.mapReduce` (`prompts.reduce`) for the values the calls really return (#830; see
  [value types](docs/std.md#value-types)). Without `schema`, `escalate<string>(...)` compiled and
  then passed `accept` a `std.types.WorkReport`, and a reducer prompt typed for custom parts
  received text. Now a missing or `undefined` schema gives callbacks the default, a schema gives
  them its output, and one that may be missing gives them either. `EscalateOptions<V>` requires
  `schema` unless `V` includes `WorkReport`, and `MapReduceOptions<T, P>` unless `P` includes
  `string`, so a call with `EscalateOptions<Answer>` now returns `EscalateResult<Answer>`, without
  `WorkReport`. To migrate, pass the schema of the custom value, or handle both values and type the
  options `EscalateOptions<Answer | WorkReport>` or `MapReduceOptions<Item, Answer | string>`; the
  guide has an example of each. A `mapReduce` that replaces `prompts.map` also needs a new `version`
  when it gains a schema, because its saved items do not show the change. Both option types are now
  type aliases for a union: write `EscalateOptions<V> & { ... }` where an interface extended one,
  and in a helper that is generic in the value write `Omit<EscalateSchemaOptions<V>, 'id'>` or
  `Omit<MapReduceSchemaOptions<T, P>, 'id'>`, both new, where it took an `Omit` or `Pick` of the
  options. A CLI resume type-checks the workflow source first, so an affected workflow needs the
  source change before its saved runs resume (`load.typecheck`, exit 4), and then
  `--accept-code-change`. Defaults, prompts, schemas, step IDs and the emitted JavaScript are
  unchanged, so completed calls still replay.
- Tell an input the caller supplies from a saved input it leaves out (#829, ADR 0017). An omitted
  input on a resume or fork is the checkpoint's own, already parsed value: the current schema parses
  it again and must return it unchanged, or the command is refused before the body, any effect or
  any write. The refusal explains that supplying the original input again (`RunOptions.input`,
  `workflow execute --resume … --input JSON`) resumes when it still parses to the saved value;
  `details` gain `reason: 'input_not_restorable'` and `canResupplyInput`, and `next` carries the
  commands with an `<INPUT_JSON>` placeholder. `inputRequired: true` marks such a run also when the
  refused resume supplied its input, and keeps `--input` in every command that refusal advises.
  Codes are unchanged. `checkResume` and `workflow check-resume` share that one preparation with
  execution. Two behaviours change for forks: a fork that supplies a non-idempotent schema's
  original input no longer records an `input` difference, because it is parsed once; and a fork that
  omits its input is refused, where it ran with a doubly parsed value, when the schema changes the
  saved input (a non-idempotent overwrite, or an edit that adds a default or drops a member). Supply
  the input to that fork. One changes for resumes: a schema that edits its argument in place no
  longer changes the loaded record too, so a resume without input that it wrongly accepted, saving
  the changed input over the original, is refused. Runs, resumes and forks whose saved input parses
  back unchanged are unaffected, and no fingerprint moves.
- Explain what actually diverged in the fork command that replaces a refused `--accept-code-change`
  resume (#821). The `run.incompatible` failure's `next` entry (the `Next:` line of a text failure)
  said `A completed step changed` for every divergence, also when a settled-failed step or a settled
  map changed, or when the edit skipped recorded steps, settled maps or child frames. Its `why` now
  names the changed step with its components and status, the changed map with its components (or
  that its older journal cannot name them), or the kind of skipped record and the first skipped ID
  (`Settled map reviews: items changed after an item completed. Fork a new run …`). The argv,
  message, exit code and `error.details` are unchanged, and a dry run still has an empty `next`.
- Load a run's recorded fixture files from their recorded paths on resume, instead of rebuilding
  `--harness` flags and parsing them again (#819). A plain `resume`, `answer --resume` or `tick` of
  a run whose named fixture (`--harness name=fixture:FILE`) resolved to a path containing a newline
  no longer fails with `Named --harness must be name=fixture:<JSON file>`. Errors in the `--harness`
  values themselves, a repeated name included, are now reported before any fixture file is read, so
  one of them is reported ahead of any missing or invalid fixture file.
- Parse a supplied workflow input from its canonical (key-sorted) copy, as a resume without input
  already parses the saved copy (ADR 0017). A `z.record` or other JSON-keyed input now reaches the
  body in the same key order on a fresh run and on `workflow resume RUN`, so a prompt or schema
  built from it no longer changes on resume and refuses completed steps
  (`Step S: prompt changed on a completed step`, `Settled map M changed after an item completed`).
  `z.object` fields keep schema order. Schema checks and refinements see the same sorted copy,
  without `undefined` members: a refinement that depends on key order now sees sorted keys, which
  can change its result, and a `z.strictObject` no longer sees an `undefined` extra member. A resume
  that supplies the input again, and a fork's recorded differences, compare that copy too
  (`compareResume`), so such a schema no longer refuses the same input with `run.input_changed`. An
  input that is not JSON is parsed as given, so its errors are unchanged.
- Expand `quiet-choir/std` into typed inventories and team-typed patterns (ADR 0068; see
  [docs/std.md](docs/std.md)). Roster inventory: `std.claude` adds `Web`, `shell(rules)` and
  `editShell(rules)` (Bash narrowed to `std.bash` rule sets, with `git push` denied by default;
  `exec`, as any shell is); `std.tiers` adds `Judge`; new `std.limits` (`Brief` to `Long`),
  `std.personas` (standing prompts, `join` and `ShellEtiquette`), `std.roles` (complete entries from
  `Clerk` to `CodexMechanic`, and the `exec` shell factories `withShell(role, rules)`,
  `tester(rules)` and `fixer(rules)`, which keep the tier and persona and join `ShellEtiquette`),
  `std.rosters.readers` (every role that needs no grant), `std.rosters.standard` and `std.bash`.
  Data: `std.types` (strict, bounded, rehearsable output schemas such as `Finding`, `Remediation`,
  `Refutation`, `Ballot`, `Critique`, `WorkReport`, `Plan`, `TaskList`, `Assessment`, `Hypotheses`,
  `Claims` and `Questions`; enums; `RepoPath`; the input-side `Sha`, `Argv`, `Commit`, `Criteria`
  and `limit`; and the builders `oneOf`, `listOf` and `rubric`) and `std.lenses` (`bugs`, `review`,
  `security`, `design`, `research`, `release`, `writing`, `evidence`, `requirements`, `spec`,
  `critique`, `designRubric` and `LensSchema`). Helpers: `std.data` (tallies, dedupe, coverage,
  ranking, `topoWaves`, digests of any JSON value, and `health(...parts)` with the `Health` and
  `Coverage` schemas), `std.text` (`brief`, whose `context` takes any JSON value and names the path
  of one that is not, other prompt text, and the Markdown renderers `findings`, `checklist`, `gate`,
  `plan` and `commits`), the `std.exec` helpers `check` (every exit code a durable verdict; a
  command that cannot start, times out or is killed fails the run), `head`, `status`, `assertClean`,
  `diff`, `diffStat`, `changedFiles`, `commits` and `log` (a `std.types.Commit` per commit from one
  `git log -z`), whose range argument is refused before any effect when it is empty, starts with `-`
  or contains NUL, and `std.flow` (`untilDry` as `<id>/round/<n>/<leaf>`, reporting `ended`; `waves`
  as `<id>/wave/<n>/<key>/<leaf>`; and `each`). Patterns, each under `ctx.scope(id)` with its team
  checked before any effect, tolerated failures journaled through settled maps (whose items carry
  the rendered prompt and the calls' placement but not the agent's configuration, so `version` must
  change with the agent that fills a slot) or `onError: 'return'` calls, `calls` and `prompts`
  options (and `version` where a settled map runs), and a result that counts those failures in
  `failures`, reports its health as `status` (`'degraded'` exactly when one occurred), puts what it
  decided in a named field (`outcome`, `verdict`, `decision`, `approved`, `answered`, `ended`, ...)
  and has a strict Zod schema of the same name for a workflow `output` (a factory such as
  `VerifyResult(item)` for a generic result): `lensPanel` (`<id>/lens/<lens>/read`), `vote`
  (`<id>/seat/<n>/ballot`), `verify` (`<id>/item/<key>/seat/<n>/verdict`), `hunt`
  (`<id>/round/<n>/lens/<lens>/find` and the round's `item/.../verdict` seats), `critiqueRevise`
  (`<id>/draft`, `<id>/round/<n>/critique` or `<id>/round/<n>/lens/<lens>/critique`,
  `<id>/round/<n>/revise`), `fixUntilGreen` (`<id>/check/<n>`, `<id>/fix/<n>`), `escalate`
  (`<id>/attempt/<n>/work`), `tournament` (`<id>/propose/<entrant>/proposal`,
  `<id>/judge/<n>/scores`, `<id>/synthesize`), `rank` (`<id>/rank`), `route` (`<id>/route`),
  `classify` (`<id>/chunk/<n>/tag`), `mapReduce` (`<id>/map/<k>/part`, `<id>/reduce`), `decompose`
  (`<id>/plan`, `<id>/repair`) with `taskCall`, `checklist` (`<id>/criterion/<C>/check`), `gate`
  (`<id>/dimension/<key>/assess`, `<id>/blocker/<key>/seat/<n>/verdict`), `falsify`
  (`<id>/theorize`, `<id>/hypothesis/<key>/falsify`), `research` (`<id>/scout/<angle>/leads`,
  `<id>/read/<key>/claims`, `<id>/synthesize`), `isolatedEdits` (`<id>/item/<key>/edit`,
  `<id>/item/<key>/paths` for a rename, `<id>/merge`) and `approvedPlan` (`<id>/round/<n>/plan`,
  `<id>/round/<n>/approve`) with `planCall`. `reviewRevise` and `tolerantPanel` keep their options,
  results and step IDs, gain the schemas `ReviewReviseResult` and `TolerantPanelResult(answer?)`,
  and now also check their team before any effect. Seventeen `std-*` cookbook recipes of at most 30
  lines show the patterns, most of them returning a result schema as their output, and the skill
  gains a `references/std.md` reference. `model.ts`, the API snapshot and the record schema revision
  are unchanged.
- Remove the public profile surface (#726, amending ADR 0010; ADR 0063 §4). Roster entries are the
  only declared roles, and `text` is the implicit baseline and the default role. Removed: the
  workflow `profiles` field and its `extends` chain, the `readonly` and `edit` presets,
  `defaults.profile`, the call-site `profile` option and the `TProfile` generic. Each is a type
  error now, and untyped code is refused with a `ConfigurationError` that names `defineRoster`,
  before any effect or record:
  `Workflow W declares profiles, which were removed (#726); declare agents with defineRoster, pass them as roster and call ctx.roster.Name.`,
  `Workflow W sets defaults.profile, which was removed (#726); the default role is always text; …`
  (both from definition loading, `describeWorkflow`, `validate` and inline children),
  `Step "id": the profile call option was removed (#726); declare the agent with defineRoster and call ctx.roster.Name.`
  for a raw `ctx.claude`, `ctx.codex` or `ctx.agent(name)` call (also inside a settled map, which
  never journals it), and `bind cannot set profile; it was removed (#726): …` at `bind`. Removed
  exports: `capabilityManifest`, `BuiltinProfile`, `AgentProfile` and the deprecated
  `ResolvedProfile`; `ResolvedRole` is the new public name of the manifest role type, and
  `AgentDefaults` is no longer generic. `ProfileLimits` and `ProfileOverride` stay, for
  `profileOverrides` and `--profile`. New arities:
  `WorkflowDefinition<TInput, TOutput, H, TStrict, TChildren, TName, TRoster>`,
  `WorkflowContext<R, TStrict, TChildren, TRoster>`, `defineWorkflow` with six explicit type
  arguments before `TRoster` ("spell all six"), `CallOptions<K, D, TStrict>`, and the explicit
  `runWorkflow<Input, Output, Harnesses>` overload. Reworded messages:
  `Role R requires A access. Retry with --grant R, --grant A, or --grant all.` (and the class-only
  variant, `… which roster entry grants do not cover. …`),
  `strictProfiles forbids call-site …; declare a roster entry.`,
  `Child role C exceeds parent role P: F. Delegate a sufficient parent roster entry explicitly.`,
  `Child W role C has no parent grant P; declare a parent roster entry or map it with options.profiles.`,
  `Unknown child role mapping`, `Unknown role` and
  `Role R cannot set harness H.field; use the entry's limits or call options.`; the recovery hints
  read error fields, so they are unchanged. `validate --json` and `list-defs --json` no longer print
  `workflow.profiles`, and `WorkflowDescription.profiles` is gone. New manifests list only `text`
  and the roster entries; `text`, `readonly` and `edit` stay reserved entry names. Old records still
  read, including manifests with preset rows and attempts and requests with a `profile` field, and
  roster call identity is unchanged (the runtime still spells the entry as `profile` internally). A
  resumed record whose saved `--profile` rules name a removed profile or preset is refused as
  `Unknown override profile`; resume with `--policy-reset`. A named grant saved for a profile-era
  role does not admit a roster entry of the same name, since an entry's grant digest includes its
  harness: re-grant with `--grant Name` (#730). `test/profiles-cli-smoke.mjs` becomes the
  roster-only `test/roster-cli-smoke.mjs`. The Workflow Lab `apiSnapshot.sha256` moves to the new
  `model.ts` hash in both batches.
- Retire rooted call-site directories (#707, amending ADRs 0054 and 0062). A `defaults.claude` or
  profile `claude` block that declares `addDirRoots` is refused when the definition loads, before
  the schema parse, with
  `<where>.addDirRoots: rooted call-site directories were removed (#707, ADRs 0054 and 0062); list the directories statically in addDirs on a roster entry.`;
  roster entries already refused it, and their reason now reads
  `rooted call-site directories were removed; list addDirs on the entry`. Under
  `strictProfiles: true`, call-site Claude `addDirs` are always refused
  (`strictProfiles forbids call-site addDirs`), on raw calls, bound agents and roster calls, and are
  an optional `never` in the types like every other capability key. Child delegation checks a
  child's Claude `addDirs` by literal membership in its parent's role only: the #391 ancestor
  recheck and the run cwd it needed are gone, because the literal subset is transitive. Removed
  exports: `ClaudeAddDirSelection`, `AddDirProfilesOf`, `AddDirRootedName`, `HasAddDirRoots` and
  `ProfileReferenceOf`. `CallOptions` loses its fifth parameter and `WorkflowContext` and
  `WorkflowDefinition` lose `TAddDirProfile`, so `WorkflowContext`'s `TRoster` is now its fifth
  parameter and `WorkflowDefinition`'s its eighth. `defineWorkflow` has one signature again, without
  the `TProfiles`/`TDefaults` inference or the fallback overload; inline `profiles` and `defaults`
  literals keep TypeScript's ordinary excess-property checks, and a rejected definition reports
  TS2322 instead of TS2769. Stored records whose capability manifest carries `claude.addDirRoots`
  still read, and grant digests of roles without roots are unchanged. The Workflow Lab
  `apiSnapshot.sha256` moves to the new `model.ts` hash in both batches.
- Roster agents name their entry through an internal role channel instead of binding the public
  `profile` option (#706, ADR 0063 §4), so the public option can be removed later without touching
  rosters. The runner still spells the entry as `profile`, so a `ctx.roster.Name` call keeps the
  step identity, request and legacy fingerprints and attempt `profile` value of a `profile: 'Name'`
  call, also under `ctx.within` and after a re-bind. The public `ResolvedProfile` type, still the
  role type of `CapabilityManifest.defaults` and `.profiles`, is now `@deprecated`; the runtime's
  internal name for it is `ResolvedRole`. `model.ts` and the Workflow Lab `apiSnapshot` are
  unchanged.
- Document rosters as the only agent inventory (#694, ADR 0063 §4). The "Appendix: requireGrants and
  legacy profiles" in `docs/roster.md` is gone: `requireGrants: launch grants and pins` is now its
  own section, with a short "Strict call sites" subsection for the opt-in `strictProfiles`. The
  docs, README and both skill copies no longer teach declaring `profiles`, `defaults.profile`, the
  call-site `profile:` option, `extends`, the preset names as selectable roles or the rooted
  call-site directories of ADRs 0054 and 0062. Still documented: the `--profile Name.limit=`
  override over roster entry names or `*`, the attempt `profile` field, requireGrants grants and
  delegation ceilings with the `options.profiles` remap, and opt-in strict call sites. The Workflow
  Lab Batch 01 notes now describe raw calls. No runtime change.
- Retire the native Claude Code workflow scripts `merge-down-pr` and `execute-epic-ticket`, with
  their helper CLIs `merge-down.mjs`, `epic.mjs` and `rehearse.mjs` (#693). The packages
  `packages/merge-down.quiet-choir` and `packages/execute-epic-ticket.quiet-choir` are the
  documented path. Package READMEs and skill references now link to the originals at commit 657334c,
  and the measurement commands read them with `git show`. The slugify parity test checks a literal
  table instead of importing `epic.mjs`, ESLint no longer ignores `.claude/workflows`, and the
  task-list survey refusal no longer suggests the native script.
- Port `execute-epic-ticket` from a native Workflow script to the package
  [`packages/execute-epic-ticket.quiet-choir`](packages/execute-epic-ticket.quiet-choir/README.md)
  (#590, ADRs 0063-0065 and 0067). It surveys the epic with `gh.epic.snapshot` and `nextTicket`,
  plans with a `Planner` (and a `Skeptic` before any obsolete ticket closes), implements through an
  `ImplementTeam` of `Mechanic` and `Surgeon`, publishes the PR and its follow-ups with `Scribe`s,
  and lands the PR by running the merge-down package's `merge-down-pr` as a typed inline child
  (`ctx.workflow('land', …)`), whose frame `workflow inspect` shows. The native arguments (less
  `tools`, `mergeDownTools` and `mergeDownScript`, plus `repo` and `checkCommand`), statuses and
  result record are kept; bad arguments are the input schema's refusal. Every `epic.mjs` subcommand
  is a durable effect: the ticket branch lives in a persistent worktree managed by versioned start,
  verify and publish steps, the workflow runs the full check suite at the implementer's head and
  pushes only that head, and the checklist tick and insert, label writes and exact-title lookups
  before filing are check-then-act `gh api` steps; the tick and insert skip the lines the snapshot
  reads as fenced code, through the new `quiet-choir/github` export `epicFencedLines`. Its own
  default root (`<main checkout>-epic-burndown-package`) keeps the native script a safe fallback
  until #592, and the shared `epic-E/N-slug` branches let either tool resume a ticket.
  `npm run packages:rehearse` now validates and rehearses every package from one table: eight new
  cases (ready ticket landed through the merge-down child, obsolete closed, needs-decision, split,
  epic-done, stalled, a task-list epic blocked at survey, an unreadable dependency counted as open),
  and a case can require an inline child frame to complete and show in the inspect summary.
  `npm run typecheck` and `durability:check` cover the new package.
- Teach agents to author and run packages (#591, ADR 0065 section 5). Both skill copies gain
  `references/packages.md`, a condensed authoring reference covering layout, `definePackage`, the
  shared roster, prompts, teams, `--workflow`, the `validate` package section, discovery,
  fingerprinting and resume, rehearsal from fixtures, and `merge-down` as the worked example with
  its measured before/after table. The porting map leads with package-era equivalents and gains rows
  for the tier map, prompt template literals, tier choice by complexity, routing and
  `needs-decision`, the helper CLI, the verified clerk relay, `workflow({ scriptPath })`, `until`
  stops and root state; `workflow-authoring.md`, `patterns.md`, `agent-calls.md` (a Teams
  subsection) and the `SKILL.md` routing table point to rosters, prompts, teams and packages.
  `/quiet-choir:run` accepts a workflow file or a `*.quiet-choir` directory, `--workflow NAME` and
  `--fixtures FILE` (rehearsal only), rehearses with its own input so locations the workflow writes
  to (merge-down's `root`) point at a temporary directory, derives a package's default run ID from
  the validate result (`<package>-<workflow>-<UTC timestamp>`, normalized and bounded to 128
  characters), and splits its `run-preflight` fence into `run-validate` and `run-rehearse`. The
  skills smoke runs those fences against a throwaway two-workflow package and rehearses
  `packages/merge-down.quiet-choir` from its clean-land fixtures.
- Port `merge-down-pr` from a native Workflow script to the package
  [`packages/merge-down.quiet-choir`](packages/merge-down.quiet-choir/README.md) (#589, ADRs
  0063-0065 and 0067). Control flow lives in `workflows/merge-down-pr.ts`, every prompt in
  `prompts/*.md` through `prompts.ts`, the tier map in a roster (`Reviewer`, `Judge`, and
  `std.tiers`' `Mechanic`, `Surgeon` and `Scribe`, with Bash shell patterns and long-run limits),
  and `FixTeam`/`ResolveTeam` fill the swappable slots. GitHub reads, waits and writes go through
  `quiet-choir/github`; git, the check suite and the local `codex review` run as versioned durable
  steps and commands, so the verified relay (clerks, nonces, FNV hashes) is gone. The stages,
  `until` stops, statuses and ledger record match the native script; its `error` status is the input
  schema's refusal. It uses its own default root and local branch, so the native script remains the
  fallback. It lands same-repository PRs only: a PR whose head is in a fork blocks at `prepare`,
  before any git command or push. The check suite certifies a clean HEAD only: a dirty worktree, or
  a HEAD that moves during the suite, fails the check. One root serves one unfinished run: a run
  resumed after another PR's run took its worktree over blocks before any agent edit, check suite or
  push there; each agent's ownership check is a probe that never completes, so a resume that runs
  the agent again checks again. Land rereads its guards (state, head, base, CI, unanswered threads,
  open alerts) and merges in one package step, `land/merge`, so no retry or resume merges on guard
  reads checkpointed before an earlier attempt failed. `npm run packages:rehearse` validates the
  package and rehearses seven fixture cases (clean land, fix round, stop at fix, dirty fix, blocked
  gate, red CI at land, a land retry that finds a new thread) from
  `packages/rehearsals/merge-down/`; it runs in `npm run check` after the build and in a new Package
  rehearsals CI job. `npm run typecheck` also checks the package, `durability:check` lints its
  workflows, and `.prettierignore` keeps formatters off `packages/*/prompts/`. The README records
  the measurements against the native pair and the API follow-ups filed with this change.
  `gh.pr.merge` takes an optional `base` and, on every attempt, refuses a pull request retargeted to
  another base with `reason: 'base-changed'`, so a retry or resume after a failed merge never merges
  into the wrong branch. The new refusal changes the step's result schema, so its version is now
  `github.pr.merge/2` and a recorded run whose `pr.merge` step completed under `/1` refuses to
  resume with "changed on a completed step"; start a new run for it. `model.ts`, the API snapshot
  and the record schema revision are unchanged.
- Seed `quiet-choir/std`, the opt-in standard library (#588, ADR 0063 §3, ADR 0067 §3; see
  [docs/roster.md](docs/roster.md#standard-library-entries)). `std.claude` and `std.codex` hold
  frozen roster entry fragments `Text`, `ReadOnly` and `Edit` with the built-in preset values, to
  spread into a `defineRoster` entry (`{ ...std.claude.ReadOnly, description: '...' }`); the Codex
  fragments carry only the sandbox and `timeoutMs`, since `maxTurns` and `maxBudgetUsd` are
  Claude-only. `std.tiers` holds the seven native model tiers (`Clerk` to `Surgeon`), each a Claude
  model and effort that composes by spread (`{ ...std.claude.Edit, ...std.tiers.Mechanic }`).
  `std.exec` has `json`, `git` (throws `Incomplete Git output: <id>` on truncated output) and
  `committedArtifact` (publish a new file through the `document` worktree, `write` step and
  `publish` merge; absolute and drive-letter paths are refused); its `write` step is identified by
  the version `committed-artifact/1`, not callback text. `json` throws a `TypeError` for a value
  `JSON.stringify` renders as nothing, such as `undefined`. `std.patterns` has `ReviewTeam` with
  `reviewRevise(ctx, { team, draft, rounds, id?, prompts? })` and `PanelTeam` with
  `tolerantPanel(ctx, { id, team, items, prompt, concurrency, schema?, version? })`, which returns
  `{ quorum, answers, failed }`. The subpath imports only the public entry point (an ESLint rule
  enforces it). The review/revise and tolerant panel recipes now call `std.patterns`,
  `examples/patterns/review-team.ts` and its `pattern-review-team` skill block are gone, and the
  tolerant panel's leaf ID is `answer` (`panel/<n>/answer`, recipe version 2). Batch 02's
  `support.ts` takes `json`, `git` and `committedArtifact` (formerly `writeCommittedArtifact`) from
  the subpath. `skills:check` maps `quiet-choir/std` import specifiers to `std/index.js` beside the
  runtime. `model.ts`, the API snapshot and the record schema revision are unchanged.
- Deprecate `decision(ctx, transport).choose` and document decision providers (#655,
  [ADR 0066](docs/decisions/0066-decision-providers.md) §6; see
  [docs/decision-providers.md](docs/decision-providers.md)). `decision`, `DecisionTransport`,
  `DecisionQuestion` and `DecisionAnswer` in `quiet-choir/decision` are `@deprecated` in favor of
  `ctx.decide` with a decision provider or a roster decider, and will be removed no earlier than the
  next release. Building the helper emits one `DeprecationWarning` per process, with code
  `QUIET_CHOIR_DECISION_CHOOSE`, also when the subpath is loaded as several module instances (the
  once flag is a `Symbol.for` key on `globalThis`). The step it records is unchanged: version
  `decision/1`, the same input, schema, `meta` and callback, so completed steps replay without
  calling the transport; a golden record generated before the change
  (`test/fixtures/decision/choose-v1-checkpoint.json`) pins this. The new guide covers the API,
  `jevCompatible` and `defineDecisionProvider`, `decisions.<name>` configuration, identity and
  replay, validation, usage, fixtures, inspect, roster deciders, migration off the helper and the
  live test. Both skill copies gain `references/decisions.md` and a task-table row, a "Decide, then
  act" recipe (`examples/patterns/deciders.ts`, `decide-then-act.workflow.ts` and its fixtures:
  route with a decider, escalate below a confidence threshold without running an agent, draft with a
  tool-less agent, grade with a second decider), and `extensions.md` and `durability.md` now present
  `ctx.decide` as the decision path. The opt-in `npm run test:contract:decision` makes one minimal
  `noul` request against a configured host (`decisions.jev.baseUrl`) when `TYPESAFE_API_KEY`, or the
  variable `decisions.jev.apiKeyEnv` names, is set, and otherwise reports itself skipped and exits
  0; it is not part of `npm test`, `npm run check` or CI. `skills:check` maps `quiet-choir/decision`
  import specifiers in skill examples to `integrations/decision.js` beside the runtime. `model.ts`
  and the record schema revision are unchanged.
- Decider roster entries and `ctx.roster.Name.decide` (#654,
  [ADR 0066](docs/decisions/0066-decision-providers.md) §2; see
  [docs/roster.md](docs/roster.md#decider-entries)). `defineRoster` accepts a second entry kind,
  `{ decider, model?, description? }`, which names a decision provider (`decider` matches the
  provider-name pattern, `model` is a nonempty string). An entry that sets both `harness` and
  `decider`, or a decider entry with any other key (`tools`, `expectsToolUse`, a limit, an agent
  option), is refused by `defineRoster` and fails typecheck; an entry with neither now fails with
  `must name its harness or decider`. When a workflow loads (validate, run, an inline child or a
  package), each decider entry must name one of that definition's own `decisions`, or loading fails
  with `Roster entry Triage names decision provider jev, which workflow review does not declare`.
  `ctx.roster.Name` for a decider entry is a frozen `{ decide }`, typed by the new public
  `RosterDecider` over `RosterDecideOptions` (the `ctx.decide` options without `provider` and
  `model`, which the entry fixes) with the same `Settled` overload; `RosterDeciderEntry` is the new
  `RosterEntry` member, and the harness members gain `decider?: never`. A call records exactly the
  step `ctx.decide(id, { provider, model, ... })` records, so the `decision/2` identity and
  fingerprint are unchanged and a completed step is reused across a switch between the two; the
  step's `meta` gains `roster: '<Entry>'`, a label outside identity. An entry without `model` uses
  the configured, then the declared, default model. An untyped call that passes `provider` or
  `model` fails its step before any request. Decider entries are not roles: no capability profile,
  grant, pin, `--profile` override or team slot. `workflow validate --json` (and `list-defs`) lists
  them in a new `workflow.deciders` field, `{ provider, model, description }` by entry name (`{}`
  when there are none), beside `workflow.capabilities` rather than inside it, so the persisted
  capability manifest and the record schema revision are unchanged; `WorkflowDescription` gains
  `deciders` and the new public `WorkflowDecider` type. `model.ts` changes only in the
  `WorkflowContext.roster` doc comment, and `apiSnapshot.sha256` is bumped in both Workflow Lab
  batches.
- Decision steps in inspect and on their completion events (#653,
  [ADR 0066](docs/decisions/0066-decision-providers.md) §5; see
  [docs/observability.md](docs/observability.md)). `workflow inspect` now lists a completed
  `ctx.decide` step (and a legacy `decision(ctx, transport).choose` step): the summary's `steps[]`
  (text and `inspect --json --summary`) gains `decision`,
  `{ op, provider, requestedModel, servedModel, questions, usage }` (null on every other step), with
  each question's kind, headline answer, `level` for a score and `confidence` where the kind has one
  (never for `noul`); a token total is null when any attempt reported no count. The provider and
  requested model come from the latest attempt, and `usage` spans every attempt, including any
  before a redefinition; a fork-reused step reports zero usage and its source run as `reusedFrom`. A
  step redefined on resume now takes the new definition's `meta`, so a step redefined into or out of
  `ctx.decide` is classified by its current definition. Text prints one line per decision step and
  one indented line per question. Completed decision steps are listed without a cap, like completed
  commands. The `step.completed` event line of a decision step carries the summary as `msg`
  (`decision PROVIDER MODEL->SERVED IN/OUT tok N att: NAME=HEADLINE, ...`), within the existing
  200-byte `msg` and 512-byte line limits, and `workflow events` derives the same text from the
  record. `WorkflowEvent` gains the optional `decision` field on `step.completed`, and the new
  public types `DecisionStepSummary` and `DecisionQuestionSummary` describe it. No new event line
  keys, record fields or schema revision; `model.ts` is untouched.
- Decision fixtures (#652, [ADR 0066](docs/decisions/0066-decision-providers.md) §5; see
  [docs/rehearsal.md](docs/rehearsal.md#decision-fixtures)). `HarnessFixtures` gains `decisions`,
  keyed by exact fully qualified step ID, whose entries are `{ answers, model?, usage? }` (answers
  in the recorded shape) or `{ error, kind? }`; the new public `FixtureDecision` type describes
  them, and `parseHarnessFixtures` refuses glob or `__proto__` keys, `model` or `usage` on an error
  entry, `kind` without `error` and unknown fields. Under `--dry-run` and `--harness fixture`,
  `ctx.decide` never calls its provider's transport factory, so no `baseUrl`, token or
  `decisions.<name>` configuration is needed: an entry's answers go through the same wire validation
  as a live response (a stale entry fails its step with kind `schema`), its model and usage are
  recorded and reported as a live attempt's, and an error entry fails each attempt with a
  `DecisionError` of its kind (default `unknown`), so `retry.on` and `onError: 'return'` rehearse. A
  decision without an entry is synthesized from the one-hot schema defaults under `--dry-run`
  (whatever the file's `unmatched` says) and under `--harness fixture` with
  `unmatched: 'synthesize'`. **Behavior change:** a `--harness fixture` run that reaches
  `ctx.decide` without a matching entry now fails with a `ConfigurationError` naming the step,
  provider and attempt (never settled or retried), where before it called the real provider. A named
  `--harness NAME=fixture:FILE` file with `decisions` is refused. The rehearsal report gains
  `decisions` (step ID, attempt, provider, requested model, output source, error) and
  `staleDecisionFixtures`, with warnings for stale and synthesized decisions and a decision count in
  the `Rehearsal:` stderr line; a `--stub-steps` match still wins. `workflow fixtures` exports
  completed decision steps (answers, served model, last attempt's token counts) and settled or
  absorbed failures as `{ error, kind }` with the `Decision provider <name>: ` prefix stripped, so
  export, replay and export give the same file; runs without decisions export unchanged. The
  `decision/2` identity, the recorded output and the run record revision are unchanged, and
  `model.ts` is untouched.
- Decision providers and `ctx.decide` (#586, [ADR 0066](docs/decisions/0066-decision-providers.md)
  §1–4). `quiet-choir/decision` exports the `noul`, `choice` (at most 255 options) and `score` (2 to
  10 unique levels) question constructors,
  `defineDecisionProvider({ name, revision, capabilities, defaultModel?, transport })`,
  `jevCompatible({ name, baseUrl?, path?, apiKeyEnv?, defaultModel, revision?, capabilities? })`,
  the branded `DecisionError` and the question, answer, declaration and transport types
  (`ProtocolQuestion`, `AnswerOf`, `ProviderTransport` and its request, response, context and
  factory types are so named because the older `decision()` helper keeps `DecisionQuestion`,
  `DecisionAnswer` and `DecisionTransport`, unchanged). `WorkflowDefinition` gains `decisions`
  (checked on the root and every child: unique names, positive integer revision, well-formed
  capabilities) and `WorkflowContext` gains
  `decide(id, { provider?, model?, state, questions, onError?, retry?, timeoutMs? })`, whose answers
  are typed by the questions (`noul` answers have no `confidence`). Each call is one ordinary step
  with the new built-in identity `decision/2` plus `{ provider, revision, model, state, questions }`
  (timeouts and retry are policy),
  `meta: { integration: 'decision', op: 'decide', provider, model }`, and a recorded
  `{ model, answers }` output whose `model` is the served one; replay returns the saved answers and
  never builds a transport. A missing provider, an unknown one, or a question outside the provider's
  `kinds`, `maxOptions` or `levels` is a `ConfigurationError` before any request or record; a
  response is validated with Zod (choice among the options, probability maps complete and summing to
  one within 1e-6, legend equal to the levels, every question answered with its `type`) and a
  failure is kind `schema` with the raw body and issues on the attempt. `jevCompatible` posts
  `{ model, state, questions }` (choice options and score levels travel as `criteria`, per
  TypeSafe's published reference) with `Authorization: Bearer` from `apiKeyEnv`, read at request
  time and never recorded, and `Idempotency-Key` only when declared; HTTP 429 is `rate-limit`, 5xx
  `overloaded`, 401 `authentication`, 403 `permission`, other 4xx `invalid-request`, and `timeoutMs`
  `timeout`. A missing base URL, `apiKeyEnv` or token value, or a token that is not a valid header
  value, is a fatal `ConfigurationError` that leaves the step unfinished and never echoes the token;
  a response that echoes the token, literally or JSON-escaped (redacted in every decoded string and
  key of a JSON body), is redacted before it reaches an error message or evidence, and an unparsed
  body (non-JSON text or an oversized prefix) that still holds it `\u`-escaped is withheld. A
  response body is read up to 1 MiB; past that the stream is cancelled and the call fails with its
  status's kind (`schema` for a 2xx), keeping the prefix as truncated evidence.
  `RunOptions.decisionConfigurations` and `--harness-config` `decisions.<name>` (strict
  `{ baseUrl, apiKeyEnv, defaultModel }`) replace a provider's own values; an undeclared name warns,
  and the harness config digest includes `decisions` only when present, so recorded digests are
  unchanged. `UsageSummary` gains `byProvider` (per provider and served model; also in
  `byIntegration.decision`, never in agent totals), where an attempt counts from dispatch with
  unknown tokens until its response reports them, so one a crash interrupts stays attributed; and
  `inspect` prints a provider/model usage line. Under `--dry-run`, `ctx.decide` then ran live like a
  local step until decision fixtures arrived (#652, above); `--stub-steps` can synthesize it: choice
  and score answer schemas carry a one-hot `default`, and synthesis now uses any schema's valid JSON
  Schema `default` as its sample. `model.ts` changed, so both Workflow Lab `apiSnapshot` hashes are
  bumped; the run record revision is unchanged.
- Packages in the registry, whole-directory fingerprints and the validate package section (#585,
  [ADR 0065](docs/decisions/0065-workflow-packages.md) §3–5; see
  [docs/packages.md](docs/packages.md)). `workflow list-defs` discovers `<stem>.quiet-choir`
  directories beside `*.workflow.*` files (a DIR may be a package itself) and lists one entry per
  declared workflow as `<package>/<workflow>`, with the workflow's module as `entrypoint` and
  `package: {root, name, version, description, whenToUse}`; a package's contents are not scanned for
  loose files, a package without `entry` still lists, and a package directory without `package.ts`
  or with a JavaScript manifest fails. Duplicates are checked on listing names, so two packages may
  both declare `review`. Human rows read `demo/main@1<TAB><module><TAB><description>` plus
  `<TAB>package demo@1: <package description>`. `workflow execute NAME` takes an exact listing name
  first, then a bare workflow name exactly one package declares; several fail `load.definition` with
  `Workflow name X is ambiguous: a/X, b/X; use <package>/<workflow>`. Without `--registry-dir`, a
  missing argument shaped `<package>/<workflow>` is a registered name, not `usage.file_not_found`,
  and the unknown-name message says the argument was treated as one. The definition cache envelope
  is version 8 (one entry per package with all its results, invalidated when a package file or a
  file under the package's own prompt roots is edited, added or removed); version 7 and older
  entries are revalidated and rewritten. A package run's `launch.sources` now holds every regular
  file under the package root except `node_modules/` and `.git/` (symlinks not followed), besides
  compiler dependencies and prompt roots outside it, so editing a resource or an un-imported helper
  between execute and resume is a code change under the ADR 0006 rules; package runs launched before
  this change see one such code change on their next resume (accept it with `--accept-code-change`).
  `validate` and `execute` warn when those files exceed 10 MiB, naming the five largest.
  `validate --json` on a package describes every declared workflow (a broken template in an
  unselected workflow now fails it as `load.definition`) and its `package` section gains
  `description`, `whenToUse`, `entry`, `workflows` (module, input schema and roster summary each),
  `prompts` (with params keys and variables; differing declarations of one name on a root are each
  listed) and `files: {count, bytes, sha256}`, a location-independent digest, hashed at most 16
  files at a time. Single-module runs, the run record (revision 21) and `model.ts` are unchanged.
- Workflow packages (#584, [ADR 0065](docs/decisions/0065-workflow-packages.md) §1–2; see
  [docs/packages.md](docs/packages.md)). The root entry point exports `definePackage`,
  `PackageOptions`, `WorkflowPackage` and `WorkflowLaunchPackage`. A `<name>.quiet-choir` directory
  whose `package.ts` default-exports
  `definePackage({ root: import.meta.dirname, name, version, workflows, entry?, prompts?, description?, whenToUse? })`
  is accepted wherever a workflow FILE is: `workflow execute`, `start`, `validate`, `check-resume`,
  `typecheck` and `execute --dry-run`. `--workflow <name>` (execute, start, validate, check-resume)
  selects a declared workflow other than `entry`. `definePackage` rejects a bad name, version, root
  or key, a duplicate workflow name, an `entry` not in `workflows` and a non-`definePrompts` element
  with a `TypeError` naming the field; the loader refuses a manifest whose root is not its own
  directory (`load.definition`) and a JavaScript manifest (`usage.entrypoint`), and a missing entry
  or unknown `--workflow` is `usage.entrypoint` with `details.reason` `package_workflow_required` or
  `package_workflow_unknown` and the declared `details.workflows`. The manifest is the typecheck and
  fingerprint entrypoint, and package-level prompt sets get the load-time checks and join the
  fingerprint. The validate document's `entrypoint` is the selected workflow's module, and it gains
  `package: {root, name, version}`. A package run records that module as `launch.entrypoint` and
  adds `launch.package` (record schema revision 21, nested-only; revision-20 records read
  unchanged). `workflow resume`, `execute --resume` without FILE and `tick` re-enter through the
  manifest and select the run's recorded workflow; a module FILE for a package run, a package for a
  single-module run, or another package root is refused as `run.incompatible` with resume and fork
  entries, and package fork entries read `execute <root> --workflow <name> --fork-from ...`.
  `inspect` shows `<package>/<workflow>@<version>` and a `Package:` line, `list` rows show
  `<package>/<workflow>@<version>`, and summary and list JSON rows carry `package`. The validate
  `--json` `package` section beyond `{root, name, version}`, registry discovery and whole-directory
  fingerprinting followed in #585 (below). `model.ts` and the Workflow Lab `apiSnapshot` are
  unchanged.
- Teams are typed slots (#583, [ADR 0067](docs/decisions/0067-teams-as-typed-slots.md); see
  [docs/roster.md](docs/roster.md#teams)). The root entry point exports `defineTeam`, `TeamOf` and
  `Team<K>`, a pure module with no runtime registration, capability check, grant or manifest entry.
  `defineTeam({ actor: '...', critic: '...' })` returns frozen `slots` (plain description data) and
  `from(record)`, which picks the slot keys from any record that has them, so
  `ReviewTeam.from(ctx.roster)` and `ReviewTeam.from({ ...ctx.roster, critic: ctx.roster.Skeptic })`
  work; a record missing a slot fails typecheck and an untyped one throws
  `Team slot critic is not filled.` A text-only agent does not fill a slot. The review/revise recipe
  now takes a `ReviewTeam` (`examples/patterns/review-team.ts`), declares a `reviewRoster` and is at
  version `2` with the same step IDs; a saved version-1 run cannot resume against version 2, so
  start a new run, optionally with `--fork-from <run>` (the step IDs are unchanged), or restore the
  version-1 workflow to resume it. `model.ts` and the Workflow Lab `apiSnapshot` are unchanged.
- Prompt templates are execution dependencies, and agent records name the template a call rendered
  (#582, [ADR 0064](docs/decisions/0064-prompt-templates-as-execution-dependencies.md) §4–5; see
  [docs/prompts.md](docs/prompts.md#templates-as-execution-dependencies)). After import, the CLI
  adds every file under each prompt root of the static workflow tree, referenced or not, to the
  source fingerprint beside the TypeScript sources: keyed by the root's real path plus the file's
  in-root path relative to the project root (such as `prompts/Review.md`), hashed by the bytes a
  render reads, with no exclusions. The walk skips a directory symlink that leaves the root or loops
  back to an ancestor directory, and the loader now refuses a template path through one, so every
  file a render reads is hashed. `workflow validate --json` (`workflow.identity.files`),
  `check-resume`, `execute` and the run's `launch.sources` report the same identity. A template or
  fragment edit is refused on resume with `Workflow code (prompts/Review.md) changed; ...`;
  `--accept-code-change` waives it and records the files in `codeChanges`, while a completed step
  whose rendered prompt changed still fails its own identity check. Forks follow the code rules. A
  workflow that declares no prompts keeps a byte-identical fingerprint, but a run launched by an
  earlier build from a workflow that declares prompts sees its template files as new entries and
  needs one `--accept-code-change` on its next resume. When a call's `prompt` is a `Prompt`, the
  step and attempt request summaries gain the observational `promptTemplate` (outside identity); a
  string prompt, or a `Prompt` only in `systemPrompt` or `appendSystemPrompt`, records nothing.
  Record schema revision 20 (nested-only) adds the field; revision-19 records read unchanged.
  `inspect` prints `template <Name>` on agent lines and listed agent steps, its JSON agent rows gain
  `promptTemplate`, and `WorkflowEvent` gains `promptTemplate` on `agent.finished`. The compact
  event line is unchanged.

- `definePrompts(root, entries)` declares markdown prompt templates with Zod parameter schemas
  (#581, [ADR 0064](docs/decisions/0064-prompt-templates-as-execution-dependencies.md) §1–3; see
  [docs/prompts.md](docs/prompts.md)). Each entry (`{ file, params, description? }`) becomes a pure,
  synchronous function typed from `z.input` of its schema. It parses its parameters (unknown
  top-level keys rejected), renders the template with MiniJinja through the `minijinja-js` binding,
  and returns a frozen `Prompt`, `{ text, template, params }`, whose `toString()` is its text. The
  environment is fixed: strict undefined, no auto-escaping, `trimBlocks`, `lstripBlocks`, no kept
  trailing newline, bounded fuel, no custom filters or globals, and `random`, `randrange` and
  `lipsum` removed. Include, extends and import targets are single string literals resolved relative
  to the including file and confined to the root; a symlink cannot escape. Front matter may hold
  only `description`. `AgentOptions.prompt`, `ClaudeOptions.systemPrompt` and `appendSystemPrompt`
  widen to `string | Prompt`, on raw, named-harness, bound and roster calls and in roster entries.
  The runtime replaces a `Prompt` with its text before identity, so it fingerprints, records and
  replays exactly like the equal string. Adapters still receive strings: request options are typed
  `PromptText<O>`, so a test that builds a request from a `ClaudeOptions` or `CodexOptions` value
  now annotates it `PromptText<ClaudeOptions>`. A roster stores a `Prompt` entry option as its text,
  and `Roster` types it `string` (`StoredRosterEntry`). Profiles keep string-only system prompts.
  `WorkflowDefinition.prompts` lists the sets a workflow uses. `workflow validate`, the execute
  preflight, `list-defs` and `runWorkflow` check them before any effect. A check fails on a missing
  or unparsable template, a computed, list or `ignore missing` dependency, one outside the root, a
  nondeterministic built-in, or a variable or plain-object path the schema lacks, and warns on an
  unused schema key. `WorkflowDescription` (and so `validate --json` and `list-defs --json`) gains
  `prompts` (`[]` when none). Validate and execute log each warning at `warn`. Every failure throws
  `PromptError`, a branded fatal authoring error that a settled map never journals. The `list-defs`
  cache is now version 7: entries carry `prompts` and list every file under each prompt root as a
  source, fingerprinted by real path and bytes, so a template edit or link retarget revalidates;
  older entries are revalidated once. `minijinja-js` 3.0.1 is a new exact runtime dependency, loaded
  only on the first render or check. New public API: `definePrompts`, `PromptError`, `Prompt`,
  `PromptSet`, `PromptEntry`, `PromptEntries`, `PromptFunction`, `AnyPromptSet`,
  `CheckedPromptEntries`, `PromptErrorDetails`, `PromptText`, `StoredRosterEntry` and
  `WorkflowPromptSet`.

- The Workflow Lab Batch 02 ports, the pattern recipes and both skill copies now use rosters instead
  of profiles (#580, [ADR 0063](docs/decisions/0063-bound-agents-and-typed-rosters.md)). Batch 02
  declares its agents in a data-only `roster.ts` (`Reader`, `CodexReader`, `Writer`) with the same
  tools, sandbox and limits as the old profiles, so its requests and fingerprints do not move and
  its verified fault matrix is unchanged; only line counts and the method text in `metrics.json`
  differ. The recipes share an `examples/patterns/roster.ts` (`Reader`, `Editor`, `CodexReader`,
  `CodexEditor`, registered as `pattern-roster`), a new `pattern-bound-agent` recipe shows
  `ctx.claude.bind` with per-call placement, and the `worktrees` recipe is granted as
  `--grant CodexEditor`. The skill references teach the roster first, then bound agents and the raw
  text baseline, with a short legacy-profiles note; the porting exec role is the `Fixer` roster
  entry (`--grant Fixer`). Profiles, the `profile` option, the presets and `strictProfiles` keep
  working.
- `defineRoster(entries, options?)` declares a workflow's inventory of agents: named, concrete
  configurations, each pinned to one harness, and `defineWorkflow` takes it as `roster` (#579,
  [ADR 0063](docs/decisions/0063-bound-agents-and-typed-rosters.md) §3–4). An entry is
  `{ harness, description?, expectsToolUse? }` plus that harness's own options minus the per-call
  keys and `profile`, typed by `harness` against `ClaudeOptions`, `CodexOptions` or a registered
  harness passed in `options.harnesses`; a cross-harness block, `extends` or another harness's key
  fails typecheck. `ctx.roster.Name` is the pinned client bound to the entry, typed as `bind` types
  the entry (text-only for a text-only registration, and keeping a registered schema's required
  `addDirs` or deadline unless the entry sets it), so a misspelled name fails typecheck. Entries
  compile to declared roles under their names: `--profile Reviewer.maxTurns=60` and
  `profileOverrides` raise their limits, attempts record `profile: 'Reviewer'`, `requireGrants`
  treats a write-capable entry as a role that needs `--grant`, and `workflow validate --json` lists
  each entry in `capabilities.profiles` with its new `harness` field and an access label for that
  harness alone. A call that selects an entry on another harness is refused, and a roster call's
  `addDirs` are appended to the entry's. `defaults` reach only an entry's pinned harness block; its
  other blocks stay at the text baseline, and under `requireGrants` a parent entry delegates only to
  a child entry pinned to the same harness at no higher access. A named grant of an entry is pinned
  to its harness too. A call that names an entry or a profile is checked against a registered
  harness's schema after the role's options are merged in, so an entry can supply a required option,
  and an entry's limits fill the limit keys that schema declares, outside step identity. An entry
  name equal to a `profiles` name, a built-in preset or a reserved word, and a `defaults.profile`
  naming an entry, fail validation. New public API: `defineRoster`, `RosterEntry`, `Roster`,
  `RosterAgents`, `RosterAgentOf`, `RosterEntryBindOptions` and their helper types.
  `WorkflowContext` and `WorkflowDefinition` gain a last type parameter `TRoster`, so an exact
  `toEqualTypeOf<WorkflowDefinition<…>>` of a `defineWorkflow` result needs `EmptyRoster` there, and
  a hand-written `WorkflowContext` object needs a `roster` member. Record schema revision 19 adds
  the optional nested `harness` to resolved profiles; revision-18 records read and resume unchanged.
  `docs/agent-profiles.md` is now [docs/roster.md](docs/roster.md), with profiles in its
  "requireGrants and legacy profiles" appendix.

- `ctx.claude`, `ctx.codex` and `ctx.agent(name)` gain `bind(options)`, which returns an `Agent`: a
  client whose calls take only the prompt, the schema, placement (`cwd`, `addDirs`, `worktree`) and
  policy (`onError`, `retry`, `timeoutMs`, `idleTimeoutMs`), plus `images` for Codex (#578,
  [ADR 0063](docs/decisions/0063-bound-agents-and-typed-rosters.md) §1–2). `bind` cannot set those
  per-call keys; a call's `addDirs` append to the bound list and its deadlines win. A bound agent
  binds again over `addDirs`, `timeoutMs` and `idleTimeoutMs` only. A bound call fingerprints and
  records exactly as the raw call that spells the merged options, so a completed step stays reusable
  across an accepted code change that moves its call to a bound agent. A text-only registered
  harness binds to a text-only agent. New public types: `Agent`, `BoundCallOptions`, `BindOptions`,
  `BoundOptionsOf`, `BoundDefaultKey`, `PerCallOnlyKey`, `SelectBranch` and `BindExcess`. Under
  `strictProfiles: true` a bound Claude agent keeps a raw call's pairing of `profile` and `addDirs`:
  binding a profile without `claude.addDirRoots` leaves its calls no `addDirs`. A hand-written
  `AgentClient` or `WorkflowContext` wrapper now needs a `bind` member; forward it through the
  wrapper, as in `bind: (options) => wrap(inner.bind(options))`.

- Launch grants and child delegation ceilings are now opt-in, and `strictProfiles` defaults to
  `false` (#577, [ADR 0063](docs/decisions/0063-bound-agents-and-typed-rosters.md) §5). A write- or
  exec-capable role runs without `--grant`, a child's roles are its own (`ctx.workflow`'s `profiles`
  option is accepted and ignored), and call sites may pass raw capability controls such as
  `tools: ['Read']`. Set `requireGrants: true` on the root definition, or pass `--require-grants` to
  `workflow execute` (also with `--resume` and `--fork-from`), `workflow start` or `workflow resume`
  (`RunOptions.requireGrants` when embedding), for today's grant preflight, pins, ceilings,
  `--grant` hints and `next` commands. The run-level flag is saved with the run (schema revision 18
  adds the top-level record field `requireGrants`) and stays on for every later resume, including
  the emitted grant command; a fork does not inherit it, and a child definition's own
  `requireGrants` is ignored. `--grant` is still validated, saved and pinned with the layer off.
  `workflow validate --json` still publishes access classes; `requiredGrants` is empty unless
  `requireGrants` is on. Set `strictProfiles: true` for the strict call-site types and runtime
  checks. Records written before revision 18 resume with the layer off unless their definition opts
  in, keeping their saved grants.

- An accepted resume (`--resume --accept-code-change`, or embedded
  `resume: true, acceptCodeChange: true`) is now refused before the run changes even when the
  workflow body catches the refusal and falls back (#502,
  [ADR 0006](docs/decisions/0006-code-change-recovery.md)). The preflight's copy records a changed
  completed or settled-failed step, a non-mapper settled-map change and a skipped completed step,
  settled map or child frame where it is thrown, so a body that wrapped the changed `ctx.step`,
  `ctx.workflow` child or `ctx.map` in `try`/`catch`, which used to complete through its own
  fallback, now gets the same bare typed error, `run.incompatible` refusal and fork recipe as the
  uncaught case. That holds when the copy later fails for an unrelated reason, such as a synthesis
  gap, and a caught settled-map refusal now names the map instead of the skip of its unclaimed leaf
  steps. A mapper-only map change is still accepted. Fork with `details.next` to adopt such an edit.
- The doctor's Codex exact-argv probe now passes `features.plugins=false`, so codex-cli 0.160.0
  passes the argv check (#494). `codex exec` starts a background curated-plugin git sync
  (`ls-remote`/`fetch` of github.com/openai/plugins) and exits without waiting; the git processes
  stayed in Codex's process group, so `runProcess` reaped them and the "Reaping leftover process
  group" warning failed the check. Disabling plugins also stops the probe contacting github.com.
  Every other process warning still fails the check. The tested Codex range is now 0.157.1..0.160.0.
- A nested `ctx.map` failure's `rootCause` and live `run.failed` line now name the leaf's real error
  kind, such as `timeout`/`retryable: true` rather than `unknown`/`false` (#476,
  [ADR 0038](docs/decisions/0038-code-free-event-follower.md)), so `workflow events` following an
  earlier execution after a resume prints the line `--events` printed live. The root cause resolves
  through every nested map's `FanOutError` to the leaf's own failure, passing over a nested map that
  only saw cancellations (any error of kind `cancelled`, including an `AbortError`) for a sibling's
  real failure; its message is the leaf's, which a `FanOutError` already repeated. A mapper that
  wrapped an attempt's error keeps its own message in `rootCause.error`, but the kind is now the
  attempt's rather than the wrapper's. The same resolution reaches the other uses of the root
  failure: a run interrupted while nested maps run is now saved as `cancelled` (or suspended, for an
  interruption such as a tick deadline) as it is for a single map, instead of `failed` with
  "Workflow cancelled."; the recovery hint can name the leaf's kind; and a return-mode map item or
  `onError: 'return'` child whose body threw a nested map's `FanOutError` settles with the leaf's
  kind instead of `unknown`. When that leaf is a cancellation, such as a step's own `AbortError`, an
  `onError: 'return'` child now fails instead of attempting to settle a cancelled outcome that the
  checkpoint rejected. Saved records replay as stored.
- A stale start's runner record can no longer make a later start of the same run ID look settled
  (#465, [ADR 0055](docs/decisions/0055-remove-leftover-launch-directories.md)). `workflow start`
  now binds `launch/<n>.runner.json` to the `<n>.log` it allocated with a `log` field of
  `{dev, ino, birthtimeNs}` decimal strings. `workflow rm` and `workflow list` judge a record whose
  binding differs from the current `<n>.log` as an unreadable runner record, so the launch stays in
  flight and rm refuses it with `run.active` even with `--force`. When start's own record write
  fails, it removes any record in that slot not bound to its log, so the launch is judged by its
  age, unless the slot's log is no longer its own, in which case start is the stale one and keeps
  the newer start's record. Records from older builds carry no binding and are judged as before.
  Where Node reports the change time as the birth time, a birth time that alone differs from a log
  whose birth and change times are equal is ambiguous: a dead runner then settles the launch only
  past the one-hour floor. A launch that holds only a bound record and no log is judged by its
  runner (#598), so `workflow rm` can remove it once that runner is dead. The start outcome and the
  CLI details are unchanged.
- A rare race can no longer mark another process's freshly published run or worktree administration
  lock released (#446, [ADR 0030](docs/decisions/0030-rename-published-run-locks.md)). The
  released-owner rewrite, shared by a run lock's release with live children and the administration
  lock's hand-off after a failed retire, now creates its temporary file before it checks the token
  and then renames that uniquely named file, so a stale retire that moves the lock aside and a third
  owner's publish between the check and the rewrite leave the new lock untouched. The run lock's
  release then fails with "ownership was lost" (or `ENOENT`, a warning) instead of reporting
  orphans, and the administration lock's release throws the retire's original error. A rewrite can
  still land in the wrong lock only if the lock path flips twice within one call, or a swap
  completes between the two directory lookups inside the final rename; ADR 0030 documents both.
  Nothing changes when no race happens.
- A grandchild's (any descendant's) Claude `addDirs` and `addDirRoots` are rechecked, at delegation
  and at every call, against every ancestor role's roots, canonicalized when checked, not only
  against the immediate parent's (#391,
  [ADR 0054](docs/decisions/0054-bounded-call-site-adddirs.md)). A symlink root a child narrowed to
  and later retargeted can no longer hand a descendant a directory outside the run's top-level root;
  the delegation or call fails with `Child profile … exceeds ancestor profile …: claude.addDirs` (or
  `claude.addDirRoots`) before any harness call. As for direct children, a completed grandchild step
  whose ancestor root was retargeted fails resolution on resume. Records, step identities and grant
  pins are unchanged.
- Restricted Claude is verified to load no instructions or skills from `addDirs` directories, static
  or bounded call-site (#386). The opt-in isolation contract gains canaries for `CLAUDE.md`,
  `.claude/CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules`, `.claude/skills` and `.claude/commands`
  in an added directory, asserts that none reaches a restricted call, and keeps two asserted
  positive controls: the native `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` opt-in loads the
  added `CLAUDE.md` (and `.claude/CLAUDE.md` and rules), and inherit lists the added skill and
  command. The scrub table pins that variable as scrubbed. The fixture is refreshed on Claude
  2.1.293; the Codex facts are unchanged on 0.160.0. `docs/harness-isolation.md` and the skill
  references document the result, including that inherit calls load added-directory skills and
  commands undetected. No runtime behavior changes.
- A strict Claude call that passes `addDirs` under a profile without `claude.addDirRoots`, including
  the implicit default `text`, now fails typecheck and `workflow validate` (`load.typecheck`)
  instead of failing when the call runs (#385,
  [ADR 0062](docs/decisions/0062-type-call-site-adddirs-by-profile-roots.md)). `defineWorkflow`
  infers the literal `profiles` and `defaults`: a role that declares roots, inherits them through
  `extends` or gets them from `defaults.claude` accepts `addDirs`, and so does a call that omits
  `profile` under a rooted `defaults.profile`. The types stay permissive where they cannot see a
  profile's shape (profiles typed `Record<string, AgentProfile>`, a non-literal `extends`, a bare
  `WorkflowContext` helper, `strictProfiles: false`), and the runtime check is unchanged.
  `WorkflowDefinition` gains a trailing defaulted type parameter, `WorkflowContext` and
  `CallOptions` a fifth, and `defineWorkflow` two trailing inferred ones; the new public types are
  `AddDirProfilesOf`, `AddDirRootedName`, `HasAddDirRoots`, `ProfileReferenceOf`,
  `ClaudeAddDirSelection` and `NoExtraKeys`, which keeps unknown keys in the inferred `profiles` and
  `defaults` rejected. A generic factory that forwards a `P extends AgentProfile` or
  `D extends AgentDefaults<never>` value takes a fallback overload that reads every profile as
  rooted; a definition that fails both overloads reports TS2769 instead of TS2322. Explicit
  `defineWorkflow` type arguments leave `profiles` and `defaults` uninferred, so a workflow that
  relies on rooted defaults must drop them. Both Workflow Lab batches record the new `model.ts`
  hash.
- Fixture export and replay of failed steps inside `onError: 'return'` child frames are now covered
  by tests and documented (#383), with no behavior change. A replay, a `--dry-run` rehearsal and a
  fork rerun the frame body against the frame-prefixed rules and settle the same error kind, message
  and step ID. The remaining limits are the general export limits (`attempts` can differ, failures
  without a rule fail the run at that step, `cancelSiblings`-cancelled steps get no rule).
- `assertHarnessConformance` accepts `timeoutDeadlineMs`, the time after the timeout scenario's
  `timeoutMs` that a timed-out call has to settle (#381). It defaults to `abortDeadlineMs` (2000),
  so existing callers see the same race; the abort scenario keeps using `abortDeadlineMs`. The
  deadline failure now names the timeout deadline instead of "the abort deadline". The "ignores the
  timeout" negative test drops from about 4 s to under 1 s.
- The `assertHarnessConformance` suite gains a thirteenth scenario, `progress` (#380). The fixture's
  fake must emit a quick burst of native activity (at least two progress-producing events) and then
  succeed; the suite's `onProgress` observer throws after recording each event, and the call must
  still resolve, so an adapter that lets observer exceptions escape now fails. An adapter whose
  fixture reports no progress fails too. Every scenario also checks the documented throttle: after
  the first `init` event, progress deliveries must come at least 80 ms apart (the 100 ms bound,
  documented on `HarnessInvocation.onProgress`, with 20 ms of slack). Custom fixtures must handle
  `progress` (an exhaustive switch on `HarnessConformanceCase` needs the new case); the built-in
  adapters pass, since `createInvocationStream` throttles and isolates observers.
- `--max-window-utilization` admission no longer rescans the step map: the run budget keeps the
  latest rate-limit report per harness as admitted attempts settle (a report counts once its attempt
  has settled and been saved), and sums usage only while `--max-run-cost-usd` is set (#378,
  [ADR 0053](docs/decisions/0053-window-utilization-gate-suspends-until-reset.md)). On a synthetic
  run of 10,000 Claude steps an admission dropped from about 26 ms to under 1 µs after a one-time 15
  ms scan. The cost total is still summed per check, since it includes integration usage that local
  steps report outside admission and must equal what `inspect` reports. An exact tie between reports
  of different steps now resolves to the later step, in `inspect` too. No other behavior change.
- `workflow execute` without `--resume` (and `runWorkflow` without `resume`, including a fork
  target) onto the ID of a run whose record this build cannot fully read (a newer `schemaRevision`
  or unknown fields) now refuses with `run.exists`, as for any existing run, instead of the
  `run.incompatible` upgrade refusal; nothing is written. Resume still refuses with
  `run.incompatible` (#375, [storage](docs/storage.md#record-schema-revision)).
- Contributors: `test/record-schema-revision.test.ts` now pins, from revision 17 on, a digest of the
  run-level JSON Schema (without `steps`) and of the step schema per record schema revision, so a
  nested shape change fails the test until `SUPPORTED_SCHEMA_REVISION` is bumped and the new digests
  are pinned (#374, [storage](docs/storage.md#record-schema-revision)). `z.custom` validators,
  refinements and transforms stay review-only. No runtime change.
- New runs record a random `generation` (a UUID written once, when the run is created, including a
  fork), and answer delivery binds to it instead of `createdAt` alone (#371,
  [ADR 0049](docs/decisions/0049-guard-held-run-removal.md)). Answer envelopes carry `runGeneration`
  beside `runCreatedAt`, and the owner, `workflow pending`, the answer writer's withdrawal and
  `workflow rm`'s re-check under the lock compare generations, so a run that reuses an ID with the
  same `createdAt` (a rewound or frozen clock) no longer accepts a stale answer and rm refuses it
  with `run.exists`. A record without a `generation`, and an envelope from an older writer, falls
  back to `createdAt`; the field is never backfilled, so existing runs and the answers already
  written for them keep working. rm's `run.exists` details gain `expectedGeneration` and
  `generation`. The record schema revision becomes 17: a revision-16 build reads a new record with
  `generation` hidden and refuses to rewrite it. A delivery from a `workflow answer` build before
  this change carries only `runCreatedAt`, so a same-`createdAt` replacement still accepts it.
- `workflow rm ID` finishes the removal of an unmigrated flat run that crashed after deleting its
  `<runId>.json` and before renaming `<runId>/` away, and `workflow prune` finishes every such
  removal in the runs containers it scans, whatever its filters (#369,
  [ADR 0061](docs/decisions/0061-finish-interrupted-flat-run-removal.md)). The leftover is an ID
  with no record whose directory holds only its lock (and the lock's strays), or that has only
  `.json.v<N>` backups; it used to be reported as `run.not_found` and was never removed. Without
  `--state-dir` or `QUIET_CHOIR_STATE_DIR`, rm also finds it in the legacy `.quiet-choir/runs` when
  the project's default container holds nothing for the ID. Both refuse `run.locked` or
  `run.orphans` while a lock owner, recoverer or a dead owner's child is alive, unknown, remote or
  unreadable, take the run lock, re-check under it (`run.exists` when a run now holds the ID) and
  rerun rm's deletion order. `workflow.rm.result` gains `interrupted` (false for every other
  removal), `workflow.prune.result` gains `unfinishedRemovals`, and an interrupted prune's
  `error.details` gains `unfinishedRemovals`. A directory with anything else, such as
  `journal.jsonl`, `inbox/` or `launch/`, is left alone.
- `workflow rm RUN --unreadable` removes a run whose record file is present but whose content is
  damaged: an invalid `run.json` or flat `<runId>.json`, a journal gap, a format-7 marker without
  its directory, or `run.json` without `journal.jsonl` (#367,
  [ADR 0060](docs/decisions/0060-remove-an-unreadable-run-on-request.md)). It keeps rm's
  `run.locked` and `run.orphans` refusals, refuses `run.active` even with `--force` while a launch
  in the run's `launch/` may be in flight, takes the run lock, re-reads the record under it
  (`run.exists` if it became readable) and deletes in the ordinary order, without touching worktree
  caches or pinned refs; the result gains `unreadable` and a warning naming how to find them.
  Without the flag rm still refuses `run.unreadable`, now naming the command in its message and in
  `error.details.next` (passed through to `next`), and reports `run.json` without `journal.jsonl` as
  `run.unreadable` instead of `run.not_found`. A record unreadable for access or I/O reasons, or a
  newer build's record, is still refused, and prune never removes an unreadable run. Together with
  the leftover `launch/` removal of #261, both cases go through `workflow rm ID`.
- Both skill copies bundle `references/github.md`, a condensed reference for `quiet-choir/github`
  (reads, waits, reviewers, writes, merging, epics and the write, gate and land examples as compiled
  fences), and every link to `docs/github.md` in the skills now points to it (#362). The repository
  is private, so an installed plugin could not open those links. `skills:check` now rejects any link
  into the repository's `docs/` tree in skill and command Markdown, and keeps the bundled write,
  gate and land examples equal to the ones in `docs/github.md`. SKILL.md routes to the new
  reference.
- The ticket-loop `ticket-driver` in both skill copies removes a run saved as `skipped` with
  `workflow rm` and starts the ticket again, instead of resuming it and replaying the stale skip
  (#360). The docs say a skip completes the run under `ticket-N` and is final for that run ID, name
  `ticket-N-2` as the manual alternative, and point a reopened ticket whose run completed at
  `workflow rm ticket-N` rather than a fresh state directory. Any other saved run is still resumed.
- `quiet-choir/github`'s `epic.snapshot` parses the dependencies of a sub-issue of another
  repository against that sub-issue's own repository (#358). Its body and comments are written
  there, so a bare `#N` and an `<!-- epic:depends-on N -->` marker number now name that repository's
  issues, and only references qualified with that repository count; they used to be read against the
  client repository. Same-repository items, `outsideReferences` and `nextTicket` are unchanged. The
  change is in the mapper only, so the read's query, argv, schema and identity are unchanged and a
  replayed snapshot is re-mapped with the corrected `dependsOn`.
- `quiet-choir/github`'s `epic.snapshot` accepts `headRefPrefix`, which links open pull requests to
  an item by head branch (#357; amends
  [ADR 0048](docs/decisions/0048-epic-snapshot-and-next-ticket-selector.md)). A ticket whose only
  pull request has no closing keyword was reported `ready` and could be picked twice; with
  `headRefPrefix: 'epic-172/'`, an open same-repository pull request on `epic-172/357` or
  `epic-172/357-slug` is merged into item 357's `pullRequests` (once per number, closing references
  first, then branch-only matches by number), so `nextTicket` reports it `in-flight`. Fork branches
  are ignored, and task-list items link too. It is off by default and the default read's query,
  argv, schema and identity are unchanged. The option reads a second query variant, pinned as
  `epic.snapshot headRefPrefix`, that adds the repository's first 100 open pull requests: more than
  100 throws `IncompleteCollectionError` for `repository.pullRequests`. The prefix must be nonempty,
  hold no NUL and not end in a digit, or the call throws before `gh` runs. It is applied in the
  mapper, not identity, so a resumed run with another prefix re-maps the recorded response.
- `quiet-choir/github`'s `checks.rerunFailed` accepts `attempts`, a per-run baseline map from
  workflow run ID to the attempt the caller saw that run fail (#356; amends
  [ADR 0047](docs/decisions/0047-pull-request-writes-and-head-pinned-merge.md)). A run in the map is
  rerun only when it is a completed failure at exactly its baseline and is skipped once it is past
  it, so runs that failed at different attempts are rerun strictly once across a crash, retry or
  resume. A run not in the map keeps the scalar `attempt` rule unchanged (at or below it is rerun,
  past it is skipped). A mapped run below its baseline is left alone and a mapped ID that is not a
  run of the commit is ignored. Keys must be canonical positive integer run IDs and values positive
  integers; anything else throws before the step opens. The step version is now
  `github.checks.rerunFailed/2`, so a recorded run whose `checks.rerunFailed` step completed under
  `/1` refuses to resume with "changed on a completed step"; start a new run for it.
- `quiet-choir/github`'s `issue.create` reads a `parent` before creating the issue (#353; amends
  [ADR 0046](docs/decisions/0046-reconciled-github-writes.md)). A parent that does not exist, or is
  a pull request, now throws before any write instead of leaving an unlinked issue that the rerun
  failed on again. A new issue is linked with the node ID the create returned, so the call count is
  unchanged for it; an issue found by its marker adds one read (the parent's node ID) and still
  reads its parent before linking, doing nothing for the same parent and throwing for another. A
  create without `parent` makes no extra call. The step version `github.issue.create/1`, its
  identity and its result are unchanged, and recorded runs replay unchanged.
- `quiet-choir/github`'s `waitChecks` accepts `requiredChecks`, check run or status context names
  that must exist before a successful rollup counts (#351; amends
  [ADR 0045](docs/decisions/0045-head-pinned-github-waits.md)). It closes the race where a fast
  check rolls up as success right after a push, before slower workflows register. The names add to
  the rollup and never filter it; a name that has not registered is listed in `pending` and in the
  note's new `missing` field; a failure of the registered checks still ends the wait at once; and
  once nothing registered is pending and `graceMs` has passed with a name still missing, the wait
  ends with the existing `no-checks` status, so the result type and schema are unchanged. Invalid
  names throw before the wait opens. The sorted, unique list enters the wait's identity only when
  nonempty and `WAIT_VERSION` stays 1, so a wait without the option keeps its identity, notes and
  behaviour.
- `exec.json` now classifies a failure whose exit code was accepted (`okExitCodes` lists it, or is
  `'any'`) but nonzero, and whose stdout is not JSON, as kind `process` instead of `schema`, with
  the message `Command exited with N without JSON on stdout: ...` (#349; amends
  [ADR 0021](docs/decisions/0021-durable-commands-and-files.md) and
  [ADR 0044](docs/decisions/0044-gh-backed-github-reads.md)). The rule reads only the exit code and
  whether the JSON parsed. For `quiet-choir/github`, a dropped connection, an unclosed paginated
  array or an error page appended to a partial array from `codeScanning.alerts` is now `process`,
  like every other read, so the documented retry `{ maxAttempts: 3, on: ['process', 'timeout'] }`
  retries it and still never retries an `IncompleteCollectionError` (kind `schema`). Reads and
  writes keep no default retry. A caller that branched on settled kind `schema` for such output now
  sees `process`; recorded failures keep their kind, and fixture export reproduces the new failure
  as a `{ stdout, code }` rule. Step identity is unchanged.
- A dry run no longer warns about custom Zod refinements for the built-in `quiet-choir/github` reads
  and writes, whose completeness checks synthesized responses satisfy (#348; amends
  [ADR 0016](docs/decisions/0016-workflow-rehearsal.md)). The refinements a workflow's own schemas
  add still warn, now as one line listing the step IDs (the first ten, then a count) instead of one
  warning per step, placed after the other warnings. No public API change; step identity and JSON
  Schema are unchanged.
- The definition registry cache (`workflow list-defs` and execute-by-name) now keys each entry on a
  digest of the running engine's code plus its Node major and TypeScript, zod and tsx versions
  (#345), so a changed validation rule can no longer be served from a cached result at the same
  engine version. The cache envelope moves to version 5: existing entries are revalidated and
  rewritten once. No public API change; see
  [ADR 0026](docs/decisions/0026-inline-children-and-definition-registry.md).
- `ctx.exec`, a callback's or observer's `context.exec` and a command poll's `commandOptions` accept
  `scrubEnv` (#337), which removes host agent-session variables (`CLAUDECODE`, `CODEX_THREAD_ID`,
  `TRACEPARENT`, most `CLAUDE_CODE_*` names and the rest of the `childEnvironment` patterns) from
  the inherited environment while keeping authentication and configuration. `true` applies the
  built-in patterns, an array adds exact names, the explicit `env` overlay applies afterwards and
  the `QUIET_CHOIR_*` variables are still delivered; it is rejected with `inheritEnv: false`. The
  default is unchanged: commands still inherit the full parent environment. Enabled, the sorted
  extra names are part of the exec and command-poll identity and are recorded in the exec summary as
  `scrubEnv`; without it identities and records are byte-identical. A custom `ProcessRunner` must
  honor the new `ProcessRunRequest.scrubEnv` like `inheritEnv`. The record schema revision is now 16
  (a nested shape change); see [command effects](docs/command-effects.md) and
  [storage](docs/storage.md#record-schema-revision).
- Contributors: `npm run test:contract -- --tools` captures real Codex `mcp_tool_call` and
  `web_search` items against a local fake API and stdio MCP server, with no upstream cost (#334).
  The checked-in captures (codex-cli 0.160.0) in `test/fixtures/harness-tools/` back unit tests that
  pin the tool-use count and the progress target fields, so a change in Codex's item shapes fails
  the contract run instead of silently producing `no-tool-use` warnings. No runtime change.
- `--events` JSONL and `workflow events` now carry tool-use evidence (#333). The `step.completed`,
  `step.failed` and `step.settled` lines of an agent step gain `toolUses` (after `costUsd`) when the
  attempt reported a count, and a `step.completed` line carries the step's warnings as `msg` with
  `no-tool-use:` warnings first, so `grep --line-buffered no-tool-use` finds an attempt that
  expected tools and used none. No new line type is written. `step.completed` lines that had no
  `msg` can now have one; `workflow events` writes the warnings only for a step's latest attempt.
  See [ADR 0037](docs/decisions/0037-compact-event-stream.md) and
  [the event stream](docs/observability.md#event-stream).
- Agent progress lines are easier to follow (#332). Claude and Codex tool summaries end with a short
  target taken only from allowlisted input fields (a file path, the head of a command, a pattern, a
  URL without its query, an MCP `server/tool` or a search query), at most 80 code points, with
  ` (+N more)` for further tool calls or changed files: `Claude tool: Edit …/src/app.ts`,
  `Codex command_execution: item.started git status`. Claude `thinking_tokens` status lines now read
  `Claude: thinking (~N tokens)` instead of `Claude: thinking_tokens`, and a burst of them shows its
  first line and then at most one per 10 s. `agent.finished` carries `durationMs`, the monotonic
  attempt duration from `attemptHistory`, shown as `completed durationMs=1234` on its progress line.
  The new `workflow transcript RUN STEP [--attempt N] [--stream stderr]` prints an agent attempt's
  decoded private transcript (native stream-json or JSONL) without importing the workflow; see
  [the CLI contract](docs/cli-contract.md#workflow-transcript).
- QC005 no longer treats a `return` or `throw` inside a nested function (a closure, a function
  declaration or a scope callback) as making later code in the outer function exclusive (#330).
  `workflow validate` can therefore fail (exit 4) on workflows that passed before but can hit
  `Duplicate step ID` at run time.
- QC005 now checks literal IDs per literal `ctx.scope`/`ctx.within` prefix and reports literal
  prefixes reused in loops (#327,
  [ADR 0041](docs/decisions/0041-static-durability-lint.md#amendment-literal-prefixes-and-within-receivers-327)).
  Effects on a `const a = ctx.within('a')` view or an inline `ctx.within('a')` are checked for
  reuse; `ctx.scope('a', ...)` and `ctx.within('a')` share the namespace `a/`, so two sibling
  `ctx.scope('s', ...)` blocks running `ctx.step('inner')` now report, while `a/x` and `b/x` do not.
  A literal `ctx.scope('x', ...)` or `ctx.within('x')` created inside a loop is reported at the
  prefix when a literal-ID effect runs under it, and a view created before a loop and used inside
  it, or used in a root named-map callback, reports the effect. Non-literal prefixes such as
  `ctx.within(ctx.id('item', item))` stay silent. `workflow validate` can therefore fail (exit 4) on
  workflows that passed before but would hit `Duplicate step ID` at run time. The in-loop message
  now says "inside a loop of its ID namespace" instead of "on the root context".
- The durability lint resolves callback zones through names within one file (#326,
  [ADR 0041](docs/decisions/0041-static-durability-lint.md#amendment-identifier-bound-zones-and-same-file-helpers-326)).
  A step `run`, poll `observe`/`done` or `onError` callback passed by name (`{ run }`,
  `run: readClock`) that names a same-file `const` arrow or function expression, or a function
  declaration, is now checked as a callback, so `const run = () => Date.now()` passed as `{ run }`
  no longer reports QC002; a function the file also uses another way (a direct recursive call in its
  own body does not count, one in a nested closure does) keeps its QC002 findings and is also
  checked in the callback. A direct call by name from a callback to a same-file helper is followed,
  through chains and recursion, so a durable call nested in the helper reports QC003 once, with a
  message that names the binding or first call (`(reached through record() from line 21)`);
  generator helpers are not followed. Imports, `let`/`var`, parameters, destructuring, method calls
  and callbacks passed on (`items.map(helper)`) keep today's findings, and a `Date.now()` in a
  helper only callbacks call is still reported where the helper is written.
- A dry run now rehearses repeated poll checks instead of suspending at the first nonterminal one
  (#323,
  [ADR 0016](docs/decisions/0016-workflow-rehearsal.md#amendment-rehearsed-repeated-poll-checks-323)).
  Under `--dry-run` (or `RunOptions.rehearsal`) a poll, observer or command form, is checked back to
  back in one process until a check is terminal, up to five checks per wait, so a `done` that turns
  terminal on its second check completes deterministically and lists one `commands` entry per check
  under the wait ID; before, whether that second check happened was a race. Checks run on a virtual
  clock instead of sleeping the interval, so a deadline reached within them resolves the wait by
  deadline as a live run would. A poll still nonterminal after five checks stops with a per-wait
  rehearsal warning and the rehearsal suspends, now also under `--wait-mode block`, which used to
  keep polling in real time. Every check reruns the observer, so a never-terminal poll makes five
  observations. The new optional `RunOptions.rehearsal.onPollLimit({ waitId, checks })` hook reports
  the limit to embedders. Live (non-rehearsal) poll timing is unchanged.
- A poll callback's wait identity is documented as the callback's source text as the loader printed
  it, and a "wait changed" refusal caused only by a different `observe` (or command poll `done`)
  text now says so (#321,
  [ADR 0059](docs/decisions/0059-keep-poll-callback-identity-as-loaded-source.md)). A waiting poll
  resumed under another loader (the CLI's `tsx`, Vitest, an embedder), or after a loader upgrade,
  fails without an edit; the refusal keeps its sentence and appends that the text is the only
  difference and that the ways out are resuming under the loader that started the run, forking the
  run, or a new wait ID. The poll's identity and digests are unchanged, so recorded waits keep
  resuming, and any other change gets the original message. The TSDoc of `PollSource.observe` and
  `CommandPollSource.done`, [the waits guide](docs/waits.md#callback-source-and-loaders) and both
  skill copies describe it.
- `ctx.poll` callbacks keep literal terminal values without `as const` (#320). Only callbacks
  without parameters widened: `observe: async () => (ok ? { done: true, value: 'green' } : …)` or a
  `done: () => …` with conditional or statement returns failed against `z.enum(['green', 'red'])`,
  because the command overload, tried first, gave such a callback no contextual type, while
  callbacks that take a parameter already kept literals. A new first overload accepts both forms,
  captures the result of a callback without parameters in a `const` type parameter and checks it
  against the schema's type, so `T` still comes only from `schema`, the note type from `noteSchema`
  and the output type from `output`; the explicit-type-argument overloads are unchanged and come
  after it. A callback with parameters, a rest parameter included, is typed exactly as before
  (literals built through `Promise.resolve(…)` or `.map(…)`, and an annotated observer's
  `Promise.reject(…)`, included) and resolves to those overloads, and its parameter annotations
  cannot supply the note type. The capture makes array literals readonly tuples, so the result is
  checked against `PollReadonly<T>` and `PollReadonly<N>`: `[1, 2]` matches `z.array(z.number())`, a
  tuple schema or an array `noteSchema`, and the outcome keeps the schema's type. New exported
  types: `PollResult<T, N>` (one check's result), `PollCallOptions<T, O, N, R, C>` (the inferred
  options), `PollCapturedResult<T, N, R>` (the captured result), `PollTimeBound` (`timeoutMs` or
  `deadline`), and `PollReadonly<X>` and `PollReadonlyArray<E>` (the readonly view). A callback
  without parameters that creates a literal in a nested callback
  (`.map(() => ({ state: 'green' }))`), and a call with explicit type arguments, can still widen it.
  Runtime behavior is unchanged.
- `workflow fixtures` exports commands that step callbacks and poll observers run through
  `context.exec` (#317). The runtime records them on the parent step (`innerCommands`, schema
  revision 15: the raw result and only env and stdin digests, at most 256 commands and 1 MiB of
  output per attempt), and export emits exec rules keyed by the parent ID, argv and digests, with
  `call` only when the parent ran more than one matching command or the record omitted later ones. A
  step exports its latest attempt and a poll its terminal check, so a `"commands": "fixture"` replay
  of such a run completes without hand-written rules. The raw stdout and stderr of these commands
  are now retained in the checkpoint and journal (up to 1 MiB per attempt), including output an
  `exec.json` schema discards; the docs no longer say they save nothing.
- Exec fixture rules gain a `call` filter (#318): the nth command of one parent, so identical
  `context.exec` commands in one step callback or poll observer, and the repeated check of a command
  poll, can get different answers. The count is per rule, per parent ID and attempt, in this
  process; a `ctx.exec` effect is always call 1. `occurrence` is unchanged and still counts distinct
  step IDs. The stale-rule warning now names `call`.
- Workflow Lab Batch 02: the test-gap-filler, project-bootstrap and lifecycle ports now settle their
  test and verify commands with `onError: 'return'` instead of `okExitCodes: 'any'`. A timeout or
  signal therefore takes the `baseline-failed`, `verification-failed` or blocked-gate branch instead
  of failing the run, as a nonzero exit or truncated output already did. project-bootstrap
  verification rows gain `failure`, the settled error kind or null (#314).
- A dry-run now fails where the real run would on the merge target checks, the Git version and the
  cache root, and records the real dirty-source warning (behavior change, #312). Every `ctx.merge`
  under rehearsal, a no-op included, runs the real target checks first, so a `branch` target with an
  invalid name, one checked out in any worktree or one that is a symbolic ref, and a dirty
  `checkout` target fail with the real run's error. A `branch` target naming the checked-out branch
  therefore now fails (use `target: 'checkout'`) instead of sharing the checkout's preview. Before a
  run has a worktree ledger, the first isolated call or merge also refuses Git older than 2.38 and a
  cache root inside the checkout with the real configuration error, and a checkout with uncommitted
  or untracked changes adds the real warning to `worktreeWarnings`; a dry-run resume of a run with a
  ledger skips these and keeps the cache root the ledger pinned, as the real resume does. The
  rehearsal's read-only Git additionally runs exactly `git --version`,
  `git status --porcelain --untracked-files=normal --no-renames` (with `GIT_OPTIONAL_LOCKS=0`, so it
  never refreshes the index; in a partial clone, or with a populated submodule (which `status`
  recurses into and which can itself be a partial clone), on Git older than 2.44, which ignores
  `GIT_NO_LAZY_FETCH`, the rehearsal refuses with a configuration error instead of running it),
  `git check-ref-format <ref>`, `git worktree list --porcelain -z`, `git symbolic-ref -q <ref>` and
  `git ls-files --stage -z` (to find populated submodules), and still writes nothing to the
  repository; its worktree listing is ordered only against runs in the same process, since taking
  the repository's administration lock file would be a write. Real-run checks and messages are
  unchanged.
- A configuration refusal raised before an effect's attempt, such as a dry-run refusing a
  `ctx.worktree` effect or a call missing its grant, now reports the error kind `configuration`
  instead of `unknown` (behavior change, #311). `ErrorKind` gains the public member `configuration`,
  so an exhaustive `switch` over it needs a new case. The kind appears in the run's
  `rootCause.errorKind`, the `workflow.failed` document's `error.details` (with `retryable: false`),
  the `run.failed` event line and `workflow list` rows. Kinds recorded by an attempt are unchanged:
  a configuration failure inside an attempt, such as a missing harness adapter, stays `unknown`, and
  an adapter or fixture error that claims `configuration` is classified `unknown`, so no attempt is
  ever retried or settled under it. The record schema revision is now 14; revision-13 records read
  and resume unchanged, keeping the `unknown` they recorded.
- A dry-run resume or fork now previews `ctx.merge` over captured commits and replayed
  `ctx.worktree` handles instead of refusing it (behavior change, #310). The preview runs the real
  integration code, so `merged`, `conflicts` and the `onConflict: 'fail'` error match a real merge,
  but writes its objects to a temporary object directory (`quiet-choir-rehearsal-objects-*`, with
  the repository's objects as a read-only alternate and ref updates refused) that is removed when
  the rehearsal ends. The preview commit is dated at the rehearsal attempt's start and exists only
  during the rehearsal; nothing is pinned, published or locked. Previews into a `branch` or
  `checkout` target build on earlier previews into it in the same rehearsal, and so do fresh
  isolations based on it. A foreign handle fails with the real configuration error, an unavailable
  input commit with the real `Merge input commit is unavailable` error, and a preview without a
  resolvable repository, while a custom merge driver (`merge.<name>.driver`) is configured, or while
  `merge.renormalize` is set and a clean, smudge or process filter is configured, with a
  configuration error, as does a preview in a partial clone on Git older than 2.44, which ignores
  `GIT_NO_LAZY_FETCH`. The rehearsal report's `merges` entries and the `onWorktree` merge event gain
  `merged` and `conflicts`, and the `rehearsal-git` refusal no longer lists merges.
- Exec fixture rules accept `error` and an optional `kind` to simulate a command that fails without
  a result, such as a missing binary or a timeout (#307). The command rejects immediately with an
  `ExecError` whose message is the `error` text and whose kind defaults to `process` (the kind the
  real runner gives unclassified failures), under both `--dry-run` and `--harness fixture`, so
  `retry.on`, `onError: 'return'` and `try/catch` behave as with the real runner. The error has no
  exit code, signal or output, and `workflow fixtures` does not export such rules yet. A rule with
  `kind` but no `error`, or `error` beside `json`, `stdout`, `stderr` or `code`, is refused.
- The rehearsal report has a new `staleCallFixtures` field listing agent `calls` rules that matched
  no call as `{ harness, index }` (per-file index; `harness` null for the global file), with a
  warning, like `staleExecFixtures` does for exec rules (#307). Rules for steps replayed from a
  checkpoint are always stale.
- `workflow fixtures` exports command failures the run settled with `onError: 'return'` or absorbed
  (a step left `failed` in a completed run) as ordinary `exec` rules with their exit `code`, the
  recorded stderr tail and the stdout tail or the failure's `parsed` value as `json` (behavior
  change for exported files, #306). That covers an exit code outside `okExitCodes` and an
  `exec.json` schema failure: the replay rebuilds the same `ExecStepError` or thrown `ExecError`
  message, kind, code, signal, tails and `parsed`, and export, replay and export again give the same
  file. An `exec.json` failure (exit code or schema) without `parsed` whose stdout tail fills all
  1024 characters also gets no rule, since the truncated tail could replay as valid output or an
  invented `parsed`, and neither does an `exec.json` exit failure recorded as `truncated` or a
  `parsed` whose compact form is over 16 KiB. A spawn failure, timeout, signal kill or output-limit
  failure gets no exported rule (exec error rules can describe it by hand), but the export now sets
  `"commands": "fixture"` whenever the run has any completed or failed command, so a run whose only
  command failed that way no longer replays by running the real command or synthesizing a success:
  the replay fails at that step with `No exec fixture matches step`.
- Fixture export now writes `kind` on the agent `error` rules it produces for settled failures and
  for failures the workflow absorbed (behavior change for exported files), so a replay takes the
  same kind-based branches and `retry.on` decisions as the original run. A failure whose recorded
  kind is `unknown` (or `cancelled`, which would be fatal on replay) exports exactly as before, and
  the attempt count is still not preserved. A replayed `turn-limit`, `budget-limit` or
  `idle-timeout` rule whose message already carries the step's recovery hint keeps it instead of
  gaining a second one, so replaying and re-exporting is stable (#305).

- `--accept-code-change` now refuses, before changing the run, a resume that would meet a settled
  map whose `items`, `keys`, `version` or `cwd` changed after an item completed, or any changed map
  in a journal saved before per-component digests (behavior change): the CLI and its `--dry-run`
  preview return `run.incompatible` with `details.divergent`
  `[{stepId: MAP_ID, components, map: true}]` (plus `legacy: true` for a legacy journal) and the
  fork command invalidating the map ID; an embedded `runWorkflow({ resume, acceptCodeChange })`
  rejects with a bare, new public `SettledMapChangedError` (`mapId`, `components`, `legacy`).
  Status, the saved fingerprint, output and `codeChanges` stay unchanged, where the run used to fail
  after recording the acceptance. A mapper-only edit is still accepted and re-finalizes with no
  repeated effect. `check-resume` stays body-free and its code-change advice now names settled maps.
  See ADR 0006 (#303).

- Default (prefix) fork reuse no longer reruns the surviving items of a named map after the fork
  drops one of its keys (behavior change): source steps under a removed key, including keys that
  contain `/`, now count as sibling items instead of causes, so later steps in the surviving items
  are reused. Steps after the map, such as a root step over its results, still run live, and another
  invocation of the same map ID (for example a later loop round, even with the same keys) still
  counts as a cause, as do removed-key steps that a different execution of the source (before a
  resume) launched. Record format: schema revision 13 adds the nested step field `mapItems`
  (`{item, invocation}` per enclosing named-map item: the exact item prefix and a digest of a value
  unique to the body execution, the invocation's map prefix, its ordinal among that execution's
  invocations of the same map ID and its item-prefix set), recorded on live launches, questions and
  waits, and on reused fork copies with the fork's own scopes; no step identity change. Revision-12
  records read and resume unchanged, and a fork from one keeps the earlier, conservative behavior; a
  revision-12 build refuses to rewrite a revision-13 record. New public type `StepMapItem`. See ADR
  0006 (#302).

- The healed-step check no longer flags a sibling that was relaunched beside a later failing launch
  of the healed step after an earlier run's failure (behavior change): a step that fails in run 1,
  fails again in run 2 while a `Promise.all` sibling relaunched with it completes, and heals in run
  3 no longer reports `replay.divergence` for that sibling, so a `--strict-replay` resume no longer
  stops on it. A genuine dependent of any earlier failure is still flagged, including a completed
  wait launched right after the first failure: each execution now starts the settlement counter one
  past the highest saved stamp, so later launches never tie with earlier ones. Record format: schema
  revision 12 adds the nested step field `failureHistory` (at most 8 `{launchStamp, failureStamp}`
  entries, removed when the step completes); no step identity change. Revision-11 records read and
  resume unchanged and keep the conservative `failureStamp` watermark, as does a history that has
  dropped entries; a revision-11 build refuses to rewrite a revision-12 record. See ADR 0007 (#300).

- A replay-divergence `recoveryHint` now suggests `workflow resume RUN --strict-replay` instead of
  `--resume --strict-replay`, and the inspection and durability references match (behavior change in
  saved hint prose only; no record format, schema revision, step identity or `next` entry change);
  an embedded run without a stored launch is told to resume with `strictReplay: true` in its
  embedding application instead (#298).

- A resume reports the healed-step divergence for a step that failed, was cancelled or interrupted
  in a later run (or left `running` by a crashed owner), and then succeeds (behavior change; no
  record format, schema revision or step identity change): `replay.divergence`, the saved
  `replayWarnings` entry and `healed` in `ReplaySkippedError` now cover it, as they already did for
  a step still recorded `failed`. Under `--strict-replay` such a resume now stops before the next
  live effect. A step that was only ever cancelled still reports nothing. See ADR 0007 (#297).

- `configuration doctor`'s Codex exact-argv probe sends a fresh nonexistent model
  (`quiet-choir-nonexistent-<uuid>`) beside the invalid effort, instead of the inherited model or
  `gpt-5`, so it cannot reach inference whichever the server rejects first (behavior change). The
  argv check passes on a 400 listing the efforts or a 400/404 naming the sentinel. After a model
  rejection the Codex enums check reports `warn` (effort drift unverified; verdict
  `usable-with-warnings`, exit 0), and `--strict` fails it. `npm run test:contract:doctor` checks
  the probe's requests against a loopback fake API. See ADR 0040 (#295).

- A forced `workflow cancel` sticks against stale recovery (behavior change; no record format,
  schema revision or step identity change): when `--force`, or a cancel whose SIGINT was the owner's
  second signal, force-kills the owner before it saves, cancel keeps its request, bound to that
  owner's token, and reports `run.unowned` with the new `details.requestKept: true`, also when a
  tick has already reclaimed the dead lock. The next tick that retires exactly that owner's lock
  saves the run `cancelled` (the same record cancel or the runner saves) instead of resuming it,
  removes the request and reports it with the new tick skip reason `cancelled` (final; `--run` exits
  1). It is honoured before the crash-loop and source checks, imports nothing, uses no `--max-runs`
  attempt and counts no stale recovery. A request from any other lock acquisition never matches, and
  an explicit resume or `workflow unlock` of the dead lock, or an embedder that released its lock
  cleanly, leaves it inert. Plain signals, tick deadlines and embedders still leave a resumable run.
  Scripts that switch on tick skip reasons must handle `cancelled`. See ADR 0058 (#293).

- `workflow cancel` ends an unowned run (behavior change; no record format, schema revision or step
  identity change): an unfinished run that no lock holds, such as a parked or interrupted
  `suspended` run or a `running` record whose crashed owner's lock was cleared, is now saved
  `cancelled` under the run lock instead of being refused with `run.unowned` (`reason: "unlocked"`,
  no longer produced), so tick observes it and never resumes it. Cancel takes the lock without
  recovering a dead or released owner's lock, which keeps its `run.locked` refusal with the
  `workflow unlock` command; a second cancel after the unlock ends the run. The saved record matches
  a runner-saved cancellation (status, error, recovery cause, child frames, a new execution entry
  and a `run.cancelled` event) and leaves steps and worktrees as they are. An unowned format-1 or
  format 2 to 5 checkpoint is refused with `run.incompatible`, unchanged. `workflow.cancel.result`
  gains `previousStatus` (`running`, `suspended` or null), and the text output reads
  `Run <id> was suspended with no owner; saved cancelled.` `run.unowned` now means only that a
  signalled owner exited without saving `cancelled`. See ADR 0057 (#292).

- Development and test infrastructure: guard the Node-free authoring model (#290). Workflow type
  checks import `src/workflow/runtime/model.ts` under tsconfigs without `types`, so it and every
  module it imports, `wait-model.ts` among them, must type-check without `@types/node`; a type-only
  import of `store.js` or `record.js` there used to fail the loader and registry tests with
  `@types/node` diagnostics. `test/node-free-model.test.ts` now walks that closure, checks it
  against a real Node-free type check, and names the offending import file, line and chain. No
  runtime behavior changes; see CONTRIBUTING.md, "TypeScript and package conventions".

- Structured owner-side rejections (addition; record `schemaRevision` 11, no format or step identity
  change): when the run owner quarantines an inbox delivery because the answer fails the question's
  own Zod schema or the attribution check, the rejection in `question.rejections` (and so
  `pending --json` rows) now carries `issues`, the same `{code, path, message}` list the writer
  reports as `answer.invalid` (`answer_author` for attribution), at most 20 per rejection with
  bounded strings. Every other refusal, such as a malformed envelope, stale fingerprint, earlier run
  generation or late delivery, records only `error` and has no `issues`. The owner's schema-mismatch
  `error` text is now the writer's one-line `Answer does not match the question schema: ...` summary
  instead of Zod's multi-line JSON dump. A revision-10 build refuses to rewrite a record that
  carries the field (#289).

- Cause-aware next entries (behavior change; record `schemaRevision` 10, no format or step identity
  change): failed and cancelled runs save the typed `recoveryCause` behind their `recoveryHint`
  (`RecoveryCause` is now a public type), and a failed run's `next` entries in failure documents,
  `inspect --summary` and `list --full` follow it. A grant failure gets
  `workflow execute --resume --run-id RUN --state-dir DIR --grant <profile>` (`--grant <access>`,
  and a cause with `classOnly`, when call-site capability overrides make profile grants
  ineffective), a replay divergence a fork, a settled map change a fork (after an
  `--accept-code-change` resume when only the mapper changed), and a run-budget stop `resume` with
  the cap's flag and the new `<LIMIT>` placeholder. A failed run that recorded no step or map now
  gets no entry, matching its absent hint. Other causes and records from older builds keep the plain
  resume. A revision-9 build refuses to rewrite a record that carries `recoveryCause` (#284).

- Run-budget recovery hint (fix; no record format, `schemaRevision` or step identity change): a run
  stopped by `--max-run-cost-usd`, `--max-run-agent-attempts` or a window stop that cannot wait
  (`--max-window-utilization`) now saves a `recoveryHint` that names the cap's flag and says to
  resume with a higher value or the flag off, instead of the authoring or re-finalize text. The hint
  wins over the effect, cancelled and authoring causes even when all recorded work is terminal, and
  never suggests `--accept-code-change` (#283).

- Failure kind on list rows (addition; no record format, `schemaRevision` or step identity change):
  `workflow list --json` rows gain `errorKind` and `retryable` after `recordedStatus`: the root
  cause's kind for a failed run (the stored kind, else the legacy fallback to the root step's last
  attempt) and whether it is transient, as in failure documents. Body failures, older records
  without a recoverable kind and every non-failed status, including a cancelled or interrupted run
  that keeps a `rootCause`, give `null` and `false`. The text table appends `[<kind>]` to a failed
  run's status and adds no column; `--full` summaries are unchanged and carry the same value as
  `rootCause.errorKind`. Watch JSONL is unchanged: `--summary` lines already carry
  `rootCause.errorKind` and `steps[].errorKind` (#275), and live `retryable` belongs to the event
  stream (#280) (#281).

- Failure kind on event lines (addition; no record format, `schemaRevision` or step identity
  change): `WorkflowEvent` gains an optional `errorKind`, the failed attempt's recorded kind on
  `step.failed` and the root cause's kind on `run.failed` that names a root effect. `--events` and
  `workflow events` write `errorKind` and `retryable` after `attempt` on `step.failed` lines (JSON
  `null` and `false` when the attempt recorded no kind) and on such `run.failed` lines, with
  `retryable` meaning a transient kind as in failure documents, not a guaranteed retry. A body
  failure, `step.settled` and other lines are unchanged, and the debug log and `--notify-command`
  payloads are unchanged (#280, ADR 0037).

- `skills:check` pre-execution syntax (addition; no runtime, record format, `schemaRevision` or step
  identity change): rejects Claude Code's !`cmd` pre-execution syntax, and a fence whose info string
  starts with `!`, anywhere in a plugin command or `SKILL.md` (prose, inline code, fences and
  comments included), naming the file and line, so a command cannot silently run shell when it loads
  (#272).

- `workflow pending --run RUN` (addition; no record format, `schemaRevision` or step identity
  change): lists only the named runs, repeatable. It composes with the default hiding and `--all`
  (`hidden` counts only the named runs), a known run with nothing waiting lists nothing, an invalid
  ID is `usage.run_id` and an unknown one `run.not_found`. Only the named records are read, so a
  damaged record of another run no longer fails the listing. Without the flag the output is
  unchanged, and the library `listPending` stays unfiltered. `/quiet-choir:run` uses it instead of
  filtering the JSON (#271).

- Step error text on event lines (addition; no record format, `schemaRevision` or step identity
  change): `WorkflowEvent` gains an optional `error` on `step.failed` and `step.settled`, the step's
  error text bounded to one line of at most 500 characters with no stack. `--events` and
  `workflow events` write it as `msg` on those lines (still within the 200-byte `msg` budget and
  512-byte line cap), one per attempt on a retry. The debug log and `--notify-command` payloads are
  unchanged (#267, ADR 0037).

- `workflow start` failures (fix; no record format, `schemaRevision` or step identity change): the
  `next` entries propagated from the runner's refusal (`run.locked`, `run.orphans`,
  `run.incompatible`, `usage.*`, …) are rebuilt behind start's own launcher, so behind an installed
  `quiet-choir` they start `quiet-choir workflow` rather than the runner's `node /path/bin/run.js`.
  Malformed entries are dropped. `error.message` and `error.details` stay the runner's verbatim
  (#263).
- Detached resume (addition; no record format, `schemaRevision` or step identity change):
  `workflow start --resume --run-id ID [FILE]` resumes an existing run detached, with
  `--kill-orphans` and `--accept-code-change` as for execute. It returns once the new runner has
  recorded its own execution in the record (or returned a completed run's stored output), and
  reports a refusal by the runner (`run.locked`, `run.orphans`, `run.incompatible`, …) with its own
  code and the run's ID. A missing run is `run.not_found` and a missing `--run-id` is
  `usage.resume_requires_run_id`, both before anything is launched; launch numbering continues, so
  earlier launch evidence is kept. `--dry-run`, `--stub-steps` and `--full` stay refused, now with
  `usage.flag` and a `next` entry for the foreground `workflow execute` command instead of oclif's
  unknown-flag error (#262, ADR 0056).
- Leftover launch directories (addition; no record format, `schemaRevision` or step identity
  change): `workflow start` now records its spawned runner in `launch/<n>.runner.json`
  (`{pid, host, osStartTime}`, 0600) as additive launch evidence. The record-less `<runId>/launch/`
  of a start that failed before its record is reported by `workflow list` (`leftoverLaunches` in
  JSON, a `Leftover launch` line with the `workflow rm` command in text) once every launch has
  settled: its recorded runner is dead or, without a runner record, its files are more than an hour
  old. `workflow rm ID` removes it under the legacy guard (`launchOnly: true` in the result) and
  refuses with `run.active`, even with `--force`, while the start may still be in flight. Prune and
  clean are unchanged (#261, ADR 0055).
- `workflow answer --harness` (addition; no identity or storage-format change): the flag is now
  repeatable and takes `cli`, `fixture:<file>` and `name=fixture:<file>` like `resume`, `execute`
  and `tick`, so `answer --resume` can override a run's named fixtures. Omitted, it still inherits
  the recorded selection (#259).
- Launch policy (behavior change; no identity or storage-format change): an embedder's
  `RunOptions.launch` without a `policy` now keeps the policy the run record holds instead of
  erasing it, so a later CLI resume continues under the harness selection and wait mode the run
  started with. A `LaunchPolicy` still replaces the recorded one and `policy: null` clears it; the
  CLI passes null for a selection built from data. `RunOptions.launch` is typed as the new exported
  `WorkflowLaunchOptions`. Records, `formatVersion`, `schemaRevision`, fingerprints and step
  identity are unchanged (#258).
- Emitted answer commands (bug fix; no identity or storage-format change): a human question's
  `answerCommand` (suspension, `workflow pending`, `inspect`) and the `answer` entries of `next` now
  end with `--by human:<NAME>`, so they no longer fail verbatim; replace `<NAME>` with the name of
  the human, asked first. `answer` and inbox ingestion refuse an unreplaced `human:<...>` author
  with `answer_author`, so a queued delivery whose author is such a placeholder is now quarantined
  as a rejection. Other audiences' commands are unchanged (#256).
- Runtime prose hints (bug fix; no identity or storage-format change): the `resume --kill-orphans`
  command in the unlock, rm, prune and tick orphans messages, tick's crash-loop message, prune's
  `workflow rm` suggestions, rm's `workflow clean` retry hint and the `usage.flag` example now start
  with the detected launcher instead of a hard-coded `quiet-choir`, like `next` entries, and
  shell-quote a state directory that needs it. The crash-loop hint now includes `--state-dir`, so it
  runs from any directory (#255).
- `validate --json` and `list-defs --json` (behavior change; no identity or storage-format change):
  each capability fact is stated once, at every depth of `children`. `capabilities.defaults` is gone
  (read `profiles[defaultProfile]`), the default profile's environment summaries are one shared
  `capabilities.environment` and a profile's own `environment` lists only the harnesses that differ,
  `workflow.profiles` is the array of declared profile names, and the root `workflow.entrypoint` is
  omitted because it equals the top-level `entrypoint`. The golden-path document shrinks from 3,974
  to 2,737 bytes, under the 3 KB target (#254). `--harness-schemas` prints the complete document as
  before. Run records, checkpoints, `check-resume`, grant digests and step identity are unchanged.
- Public capability manifests (bug fix; no persisted-shape or identity change): re-projecting a
  public manifest no longer re-digests a registered harness's `env` in `harnessCapabilities`, so the
  projection is safe to apply to its own output (#248, ADR 0033).
- Registered harness declarations (addition; storage revision 9, nested-only): `defineHarness`
  accepts `sensitiveOptions`, a list of option keys whose profile values public capability manifests
  (checkpoints, `workflow validate --json` and the record `check-resume --json` prints) move out of
  `harnesses.<name>` and `harnessCapabilities.<name>` into `redacted.harnesses.<name>.<key>` as
  `{ sha256, keys? }`, with `keys` only for an object value (#247, ADR 0033). It rejects unknown and
  duplicate keys, and `prompt`, `model`, `env` and the call options profiles cannot set, which never
  reach a manifest. Grant pins and step identity still use the raw values, so declaring a key
  changes neither and a rotated value still invalidates both. Revision-8 checkpoints read and resume
  unchanged and are scrubbed the next time they execute; a revision-8 build refuses a record holding
  `redacted.harnesses` with the upgrade message. The definition registry cache envelope moves to
  version 4, so cached validate results that printed a now-sensitive option are recomputed.
  `redactControls` gives an array value only a `sha256`; no built-in redacted control is an array.
- Worktree administration lock (behavior change; no identity or storage-format change): a release of
  the repository lock whose tombstone rename fails (for example `EACCES`) now rewrites its verified
  `owner.json` as `released: true` before it throws, the way a run lock with orphans is handed over.
  Other processes recover the lock at once instead of waiting for the still-running owner to exit,
  `workflow inspect` shows it as `released`, and `workflow unlock --worktree-admin` clears it
  instead of refusing a live owner. When even that rewrite fails, only the owner's own next
  administration command recovers the lock, as before, and the release error names both failures.
- Worktree administration lock (addition; no identity or storage-format change): the repository lock
  `<common Git dir>/quiet-choir/worktree-admin.lock` (ADR 0032) can now be seen and cleared.
  `workflow unlock --worktree-admin PATH [--force-remote]`, with PATH any path inside the repository
  and no RUN or `--state-dir`, clears a dead or released owner, a dead recoverer, or unreadable
  metadata through the same judgment and token-verified tombstone removal as a run unlock, and
  returns `workflow.unlock.worktree-admin.result`. It refuses a locally alive or unverifiable
  holder, and a foreign one without `--force-remote`, with the new error code `worktree.locked`
  (exit 3) and the command to rerun in `error.details.next`. Plain `workflow inspect RUN` of a run
  with a worktree ledger adds `worktreeAdminLock` (holder PID, host, token, state, OS start time and
  an approximate `acquiredAt`) to the JSON while the lock is held, and a `Worktree admin lock` line
  with an `Unlock:` hint to the text; this runs one `git rev-parse`, and `--summary`, `--watch` and
  `list` run none. Behavior change: the error after an unverifiable holder blocks an attempt for 30
  s now names `quiet-choir workflow unlock --worktree-admin <common Git dir>` (with `--force-remote`
  for another host) instead of telling the operator to remove the lock directory.
  `workflow unlock`'s RUN argument is now optional. Both forms of unlock now take the lock's
  recovery claim before removing it, as automatic recovery does, so a concurrent recoverer can no
  longer retire and replace a lock that unlock is removing; a live recoverer's claim refuses the
  unlock as "changed during unlock; retry".
- Step supersession (fix; no identity or storage change): a completion now marks unvisited
  unfinished steps `superseded` only after the output validates and worktree cleanup succeeds, and
  puts them back if the completion checkpoint fails, as child frames already did. Before, a run that
  failed output validation, cleanup or the completion save recorded those steps as `superseded` in
  its failure snapshot, although it never completed. `step.superseded` events still follow
  `run.completed`.
- A failed, cancelled or superseded child frame can now be resumed after a change to its child's
  name, version, input or schemas, when it is not settled, no committed settled-map item or settled
  frame owns it, and nothing beneath it (steps, settled maps, descendant frames) is completed or
  settled; a settled map journal records the new optional `MapRecord.frame` that ran it, so a map
  run through a bound `within` view still counts (an uncommitted journal adopts the frame that runs
  it next, and a committed one refuses to run in another frame). Such a frame adopts the new
  identity, records the replaced one in the new optional `ChildRecord.redefinitions` history
  (exported type `ChildRedefinition`, kept across later resumes), emits a `child.redefined` event
  before `child.started`, and shows the history in `inspect`. This applies to declared and
  dynamically invoked children. Completed, settled, running and suspended frames, frames holding
  terminal work, owned frames and parent changes still refuse; the refusal for a failed, cancelled
  or superseded frame now names the work or owner that blocks it. Behavior change: such a resume
  used to fail with `Child frame ... changed`; a CLI resume still needs `--accept-code-change` for
  the edited source. The history and map frame bump the record schema revision to 8 (nested-only);
  revision-7 records still read and resume, and a revision-7 build refuses to rewrite a revision-8
  record.
- Fixture export (fix; no identity change): `workflow fixtures` now also exports agent steps whose
  failure the workflow absorbed (a `try/catch` around the call, or a settled map item), which stay
  `failed` in a completed run, as `error` rules in execution order, so replay reproduces the failure
  instead of failing with `No fixture matches step`. The text comes from the step's recorded error
  with the same prefix stripping and non-empty fallback as settled failures; kind and attempt count
  are not exported. Runs without such steps export exactly as before.
- `workflow tick` no longer counts a stale recovery for a CLI run it is certain to refuse for a
  harness configuration mismatch. A cron tick without the run's original `--harness-config` used to
  save the `staleRecovery` counter before the runtime refused the resume, so after 3 ticks a healthy
  run was reported `crash-loop` and the real cause disappeared. Tick now applies the runtime's
  configuration rule (shared through one pure helper) after claiming the run and before saving the
  counter: the counter, the checkpoint and `--max-runs` stay untouched and the workflow is not
  imported. Behavior change: such a run is reported under `skipped` with reason `incompatible` and
  the same `run.incompatible` message, instead of under `resumed` with outcome `incompatible`; the
  `--run` exit code (1) is unchanged. Other refusals that tick can find only after importing the
  workflow, such as a harness kind change with an explicit `--harness`, still count, because the
  counter is saved before the resume so that every crash counts.
- A Codex auth write-back lock file that is not a quiet-choir owner record (corrupt, or another
  user's file in a shared `/tmp`) is now reclaimed with a warning once it is older than 60 s,
  instead of every `instructions: 'none'` call waiting about 10 s and losing the write-back. A
  younger one is still waited on, and a live owner is never reclaimed. A lock that cannot be moved
  aside fails fast, and every lock failure warning names the lock path.
- Instruction detection covers more native sources, measured with the zero-cost isolation contract
  on codex-cli 0.160.0 and Claude Code 2.1.290. Codex: skills under `$HOME/.agents/skills` (user
  level, counted in the user-level warning), `.agents/skills` in each directory from the Git root
  down to `cwd` and `<cwd>/.codex/skills` (project level, a run warning counts files beyond 64), and
  skills nested up to six directories below each skill root, including `CODEX_HOME/skills`.
  `CODEX_HOME` memories are not detected: they load only with `features.memories` enabled. Claude:
  an inherit-mode call's user `CLAUDE.md` (`CLAUDE_CONFIG_DIR`, else `~/.claude`, plus
  `~/.claude/CLAUDE.md` when `HOME` is an ancestor of `cwd`) is recorded in `projectInstructions`
  with the new `InstructionSource` kind `'claude-md'`; restricted calls record nothing, and
  `workflow doctor` names the file. The new kind bumps the record schema revision to 7
  (nested-only); revision-6 records still read and resume, and a revision-6 build refuses a record
  holding a `claude-md` source as `run.incompatible`. Behavior change: the runtime now calls
  `projectInstructions` once per distinct resolved `cwd`, isolation mode and env edits, so an
  adapter can be called more than once for one `cwd`; later detections at a `cwd` in the same run
  invocation add their files to its entry instead of replacing it. The contract also found that
  `instructions: 'none'` does not remove the `$HOME/.agents/skills`, project `.agents/skills` or
  `<cwd>/.codex/skills` roots; the docs and the user-level warning now say so. Detection stays
  outside step identity and replay.
- Codex project instruction files are now detected once per distinct resolved call `cwd` (each
  worktree or map item with its own `cwd`), instead of only from the first live Codex call's `cwd`,
  and recorded in a new top-level run-record field `projectInstructions`
  (`{ harness, cwd, sources }` entries, at most 128 with the oldest dropped). The field bumps the
  record schema revision to 6; revision-5 records still read and resume. User-level sources and
  their warning are still detected once per registration per run invocation. Adapters gain an
  optional `projectInstructions(request, invocation)` hook (`Harness`, and `HarnessAdapter` with a
  signal argument) and the exported `ProjectInstructions` and `ProjectInstructionsRecord` types; a
  rejecting hook becomes a run warning. Detection stays outside step identity and replay. Behavior
  change: `CliHarness.metadata` (and the built-in adapters' `metadata`) now reports only user-level
  Codex `instructionSources`; project files come from `projectInstructions`.
- Codex instruction detection now ignores an empty or whitespace-only user-level
  `AGENTS.override.md` and `AGENTS.md` and a blank project-level `AGENTS.md`, matching measured
  Codex behavior (a blank user override falls back to `AGENTS.md`; blank `AGENTS.md` files send
  nothing), so the user-level instruction warning no longer fires for them. A blank project-level
  `AGENTS.override.md` is still recorded, because it displaces `AGENTS.md`. This is a
  diagnostics-only change: the isolation contract gains three whitespace cases
  (`codex-restricted-whitespace-override`, `-whitespace-user-agents`, `-whitespace-project-agents`)
  and `instructionsMessageReachedRequest` on `codex-restricted`, with no identity change and no
  `formatVersion` bump. A resumed run whose earlier metadata recorded a blank user file may see the
  existing "instruction sources changed" warning once.
- Each poll error that `onError` tolerates now records a `wait.tolerated` run event, saved with the
  wait's `lastError` and announced after that save: `stepId` is the wait ID, `message` the error
  message cut to 1024 characters, and `data` `{ consecutive, tolerate }` plus the error's string
  `code` when it has one (such as `QUIET_CHOIR_POLL_OBSERVE_TIMEOUT`). `RunEvent['type']` and so
  `WorkflowEvent['type']` gain the value. It appears in `onEvent`, `--events` and `workflow events`
  as `tolerated 2/3: message` (with ` [code]`), among `workflow inspect`'s recent entries with its
  wait ID, and in the CLI's info-level log. The error past the tolerance records none and fails the
  wait as before. The event never replays and leaves wait identity unchanged. Run records move to
  schema revision 5: a revision-4 build refuses to rewrite them, and cannot read at all a record
  that holds a `wait.tolerated` entry (every read is the `run.incompatible` upgrade refusal).
- `ctx.poll` (both forms) and `ctx.wait` poll sources take an optional `noteSchema`, a Zod schema
  that infers the note type, so `previous.note` is `z.infer<typeof schema> | null` without type
  arguments, and validates it in both directions: a nonterminal note is parsed before it is saved
  (unknown keys are dropped), and the saved note is parsed again before the next check, so a note
  left by an older body fails before the observer runs, without counting as a check. A null note
  bypasses the schema. A failure throws an error with code `QUIET_CHOIR_POLL_NOTE_INVALID` (error
  kind `schema`, the Zod error as `cause`) that `onError` never tolerates. `noteSchema` is policy,
  not identity, so it is not persisted and may change on resume. The note type parameter `N` of
  `PollContext`, `PollSource`, `CommandPollSource`, `PollOptions`, `CommandPollOptions` and the
  `ctx.poll` overloads now accepts `JsonInput`, so a schema with optional fields type-checks;
  `WaitSources` and `ctx.wait` gain the same `N`, inferred from the poll source's `noteSchema`. A
  nonterminal result's `note` may be null, or `previous.note`, whatever the schema. Without
  `noteSchema` nothing changes (#222).

- A body failure now aborts an in-flight poll observation as soon as the failure drain starts,
  instead of waiting for it to settle or for `observeTimeoutMs` (60 s by default). The aborted
  observation records no `error` or `lastError` and leaves the wait due, so it reruns on resume; an
  observer that ignores its signal is abandoned after the usual 2 s grace with a `(run failing)`
  `waitWarnings` entry. Other operations still drain to completion without a signal (#220).

- Re-reading a completed run (`runWorkflow({ resume: true })` on a run that already completed) now
  returns its worktree and wait warnings in `warnings`, as the original completion and
  `workflow inspect` do; it previously returned only the policy, replay and harness warnings. One
  internal helper now builds that list for the fresh completion, the re-read, inspection and the
  compact run result (#219).

- The accepted-replay preflight (`runWorkflow({ resume: true, acceptCodeChange: true })` and the
  CLI's `--accept-code-change`) no longer stops early, and so fails open, at a Git worktree effect
  or at a question whose answer was delivered but not yet consumed. Its probe now synthesizes
  `ctx.worktree`, isolation on a handle and merges of captured commits with placeholders and no Git
  command, and its disposable copy holds the run's pending answer deliveries (copied, so the real
  run still consumes the source delivery). An edit to a completed step, or one that skips completed
  work, after such a point is now refused without changing the run (`run.incompatible`, exit 3, in
  the CLI) instead of recording the acceptance and then failing. `--dry-run` keeps its refusals of
  those worktree effects (#217).

- An accepted resume (`runWorkflow({ resume: true, acceptCodeChange: true })` and the CLI's
  `--accept-code-change`) now also refuses without changing the run when the changed body would
  finish without revisiting a completed step, settled map or completed or settled child frame.
  Previously it recorded the acceptance, replaced the fingerprint and cleared the saved output, then
  failed at the end of the body. The end-of-body checks now throw the new public, branded
  `ReplaySkippedError` (`kind`: `steps`, `maps` or `child-frames`; `skipped` IDs; `healed` steps),
  with unchanged message text, so a plain resume still fails with the same `WorkflowRunError`
  message, its cause now typed; a skipped child frame's `recoveryHint` is now the replay-divergence
  advice instead of re-finalize advice. Embedded callers get a bare `ReplaySkippedError` whose
  message adds the fork recipe. The CLI reports `run.incompatible` (exit 3) with one
  `error.details.divergent` entry `{stepId, skipped}` per skipped ID (`skipped` is `step`, `map` or
  `child-frame`; identity entries keep `{stepId, components}`) and an `error.details.next` fork
  command that invalidates the first skipped ID; `--dry-run --resume --accept-code-change` returns
  the same refusal. This includes an accepted fix to a failed step whose `catch` fallback already
  completed, which is now refused up front; fork to adopt it (#216).

- An embedded `runWorkflow({ resume: true, acceptCodeChange: true })` now refuses without changing
  the run when the accepted replay would meet a changed completed or settled-failed step: it replays
  the body once on a disposable copy of the record, with every unfinished effect synthesized, and
  rejects with a bare `StepIdentityChangedError` (no longer a `WorkflowRunError` after a saved
  failure) while status, fingerprint, output, `codeChanges`, waiting questions and the journal stay
  as they were. Embedded accepted resumes therefore run the workflow body once more. The CLI's
  `--accept-code-change` behaves as before (`run.incompatible`, exit 3, same details) but now
  preflights once, through the runtime, on the record read under the writer lock. An abort during
  that preflight ends the run `cancelled` (or suspended for a `RunInterruptedError`) without
  recording the acceptance (#215).

- `run.locked` refusals from `workflow resume`, `execute`, `start`, `tick`, `clean`, `rm`, `cancel`
  and `unlock` (and the skipped entries of `prune`) now carry `error.details.next`, a list of
  `{why, argv}` entries, and the failure document's top-level `next` repeats it. The entry is the
  `workflow unlock` command behind the invocation's launcher (`node` plus the absolute `bin/run.js`
  outside an installed `quiet-choir`), with `--force-remote` only when the holder is on a foreign
  host. The refusal prose and `workflow inspect`'s `Unlock:` line embed the same command, so a path
  that needs shell quoting is quoted. Embedders get the same through `RunOptions.commandLauncher`
  and the new `RunStoreOpenOptions.commandLauncher`; without one the argv starts with `quiet-choir`
  (#213).

- `workflow inspect` text now prints one `Unlock:` line naming the exact `workflow unlock` command
  after the `Lock` lines when no lock owner or recoverer is alive or unverifiable locally and no
  child is alive or unverifiable: a dead or released owner, a dead recoverer, or missing or damaged
  lock metadata. The line adds `--force-remote` and its caveat only when a holder is on a foreign
  host, and is omitted for a live local owner, an unlocked run, or a summary without a state
  directory. `--json` output is unchanged (#212).

- A `workflow tick` resume that the deadline interrupts after tick saved its stale-recovery count,
  but before the runtime reopened the run, is now reported as resumed outcome `interrupted` (exit 75
  with `--run`) instead of a final `cancelled`. The run stays `running` and the next tick recovers
  it. `cancelled` is reported only for a run saved as `cancelled`, and an interrupted resume whose
  record cannot be re-read reports `failed` (#206).

- `workflow tick` no longer overruns `--timeout` by scanning the remaining runs. Inside the claim
  margin it still reads each run's record, so terminal runs are observed and not-due runs reported
  `not due`, but it skips the lock, orphan, crash-loop and source checks and reports a due or stale
  run as skipped `deadline` with its `nextWakeAt`, even one a full scan would report `locked`,
  `orphans`, `crash-loop` or `incompatible`. Once the timeout fires, it reads no more records: each
  run not yet reported is skipped `deadline` with a message saying tick did not read it and no
  `nextWakeAt`. The report shape and exit codes are unchanged (#205).

- A `workflow tick` skipped entry with reason `orphans` now says that tick never signals a process
  and names `quiet-choir workflow resume RUN --state-dir DIR --kill-orphans`, instead of advising
  `--kill-orphans`, a flag tick does not have. The `resume`, `unlock` and `rm` messages are
  unchanged (#202).

- `workflow tick` (and every run listing built on `FileRunStore.list`) visits runs in ascending
  run-ID order, by character code, whatever order the file system lists them in. The order is now
  documented and covered by tests, and without `--run`, `--max-runs N` resumes the first N due runs
  in that order (#200).

- Evidence a custom adapter attaches to a frozen (non-extensible) error under `workflow execute` now
  reaches the attempt record (#195, ADR 0028). It was previously kept in a store that only the
  workflow's own quiet-choir copy could read, so the host recorded none of it. Frozen-error evidence
  now lives in a lazily created, weakly keyed `WeakMap` on `globalThis` under
  `Symbol.for('quiet-choir.frozenEvidence')`, shared by every copy in the process.

- A forced second signal under `--json` no longer truncates a large failure document piped to a slow
  reader (#193, #122). A single `writeSync` on the non-blocking fd 1 wrote only what fit in the pipe
  buffer, about 64 KiB. The document is now written in full, retrying short writes and `EAGAIN` for
  up to 5 seconds. `EPIPE` is ignored. Exit code 130 and the kill-before-write order are unchanged.

- An unfinished original format-one agent step now migrates on resume when its request and output
  schema are unchanged, and runs live; otherwise it gets the `original format-one identity changed`
  refusal (#191). It previously failed with a raw `Transforms cannot be represented in JSON Schema`
  error, because the legacy check hashed the runtime result schema. Agent steps are now compared
  against the frozen format-one result wrapper. Terminal format-one agent steps are still refused.

- A short-lived child that exits before its stdin is written, such as `git rev-parse` under load, no
  longer fails a successful `ctx.exec`, runtime Git call or harness process with `write ENOTCONN`
  (#189): `EPIPE` and `ENOTCONN` on stdin are ignored and the exit status decides. Empty input
  closes stdin without a zero-length write, still after durable registration. Cleanup no longer
  warns `Could not send SIGTERM … kill EPERM` for a group whose members have all exited.

- A Claude profile may declare `claude.addDirRoots` (#171; ADR 0054). Under `strictProfiles`, a
  Claude call using that profile may pass `addDirs`; each entry is refused if it has a `..` segment,
  is canonicalized (the real path of its deepest existing ancestor plus any not-yet-created
  segments; a dangling symlink is refused) and must equal or sit inside a canonical root. Accepted
  entries are appended to the profile's own `addDirs` as canonical absolute paths, which reach
  `--add-dir` and step identity. A profile without roots, a Codex call and any other raw key keep
  the `strictProfiles forbids call-site …` error, and `strictProfiles: false` is unchanged (a call
  replaces the list). `codex.addDirRoots` fails validation, because Codex directories are writable
  roots. Roots appear in `workflow.capabilities` and in `profileGrantDigest` only when declared, so
  existing named grant pins are unchanged; changing roots requires a renewed grant. A tool-less
  rooted Claude role is `read`. Child delegation checks a child's roots and absolute call-site
  directories by canonical containment in the parent role's roots. The strict call-site type now
  permits Claude `addDirs` (the runtime rejects them for a profile without roots); Codex `addDirs`
  stay `never`. Attempt and step request summaries record `addDirs` when nonempty. The record schema
  revision becomes 4, so a revision-3 build refuses to rewrite a record written by this build.
- `ctx.workflow` and `ctx.merge` accept `onError: 'return'` (#170; ADR 0007, ADR 0026). A merge
  failure such as an `onConflict: 'fail'` conflict, a dirty checkout target or a moved target is
  saved as a `settled-failed` step and returned as `Settled<MergeResult>`; resume replays it without
  running Git. Only `'return'` changes a merge's fingerprint. A child call returns
  `Settled<O, MapStepError>` (by name: the declared output, or JSON) and records the frame's
  terminal outcome in the new optional `ChildRecord.onError` and `ChildRecord.settled` (outcome plus
  owned step, map and frame IDs; type `ChildSettledRecord`). Resume returns the saved outcome
  without running the body or emitting `child.started`; a settled failure emits the new
  `child.settled` event instead of `child.failed`. Cancellation, budget stops, configuration and
  checkpoint failures, authoring guards, input validation, the depth guard and identity refusals
  still reject. A settled frame's descendants must be declared, its `onError` cannot change on
  resume (an unsettled frame may switch), supersession skips it, and skipping it fails the run with
  "Replay skipped completed or settled child frames" (formerly "Replay skipped completed child
  frames"). A fork reruns a settled frame's body, reusing its terminal steps. Inspection summaries
  show a compact `settled` field on child rows and mark `(settled)` in the text tree. The record
  schema revision becomes 3, so a revision-2 build refuses to rewrite a record written by this
  build. Code that passes a variable typed `MergeOptions` or `ChildOptions` now gets the
  `EffectResult` union, because both types gained `onError`.
- `assertHarnessConformance` (`quiet-choir/harness-kit`) passes the adapter a recording
  `HarnessInvocation` in every scenario and adds six scenarios: `registration-before-input`,
  `session`, `transcript`, `timeout`, `rate-limit` and `env` (#169). `HarnessConformanceCase` widens
  to those twelve names, so existing fixtures must handle the new cases. Fixtures now receive a
  second `HarnessConformanceProbe` argument naming marker files the fake writes (`started`, `input`,
  `environment`), may set `expectedStdout` (required by `transcript`), and the options gain
  `timeoutMs` (default 250, applied to both `request.options.timeoutMs` and
  `invocation.policy.timeoutMs`). The `env` scenario sets and restores host-session variables in
  `process.env`. Failures are `AssertionError`s whose message starts `Conformance scenario <name>:`.
  The built-in Claude and Codex adapters pass unchanged. A registered harness's attempt policy,
  `invocation.policy` and request options now carry `maxTurns` and `maxBudgetUsd` only when its
  options schema declares them, so `--dry-run` no longer warns that undeclared limits remain in use;
  an adapter that read them without declaring them no longer receives them. Claude and Codex records
  are unchanged, except that a Codex call inside a child workflow no longer fails with
  `Unrecognized key(s) "maxTurns", "maxBudgetUsd"` from the delegated profile ceiling.
- `--max-window-utilization <0..1|off>` on `execute`, `start` and `resume`
  (`RunOptions.maxWindowUtilization`) is a third sticky run cap (#168; ADR 0053). Saved in
  `runBudget` and outside identity, it is kept by resume and tick, cleared by `off` or
  `--policy-reset`. Agent admission reads the admitting harness's latest recorded rate-limit report
  (#156) and refuses a new attempt while a window whose reset has not passed reports a utilization
  at or above the cap; a run without a report, and Codex, are never refused by it. The refusal
  latches like the other caps, and its `budgetStop` names the metric `maxWindowUtilization`, the
  `harness`, `window`, `resetsAt` and the `observed` utilization. When every exceeded window has a
  known reset, the run then ends `suspended` instead of failing, with `nextWakeAt` at the latest
  reset (or an earlier wait deadline), exit 75 and a `run.suspended` message naming the window;
  `workflow tick` resumes it after the reset, and an earlier `resume` suspends it again without a
  new attempt. It suspends even under `--wait-mode block`. With an unknown reset the run fails with
  `RunBudgetExceededError` as the other caps do. The `workflow.run.suspended` document gains a
  top-level `nextWakeAt` for every suspension, inspection summaries an optional `budgetStop` key and
  a `Budget stop:` text line, and a gated run's resume follow-up says when tick resumes it. Records
  are written with `schemaRevision` 2 (nested `runBudget` and `budgetStop` changes); revision-1
  records read and resume unchanged, and a revision-1 build refuses to rewrite a revision-2 record.
- Run records carry a `schemaRevision` (#167; ADR 0052). New records, and resumed records at their
  next save, are written with `SUPPORTED_SCHEMA_REVISION` (1); an absent field means 1, reads never
  fill it in, and existing records resume unchanged. A record with a newer revision, or with
  top-level fields this build does not know (in `run.json` or in a journal entry), is no longer
  stripped and rewritten: `resume`, `execute --resume`, `answer --resume`, `--fork-from`,
  `--dry-run`, `workflow clean` and embedded `runWorkflow` resumes refuse with `run.incompatible`
  (`details: {reason: "record_schema", schemaRevision, supportedSchemaRevision, hiddenFields}`, no
  next command but upgrading) and leave `run.json` and `journal.jsonl` byte for byte unchanged;
  `workflow tick` skips the run as `incompatible` (exit 1 with `--run`); `workflow check-resume` and
  `checkResume()` report it incompatible (`record schema` in `changed`, plus the same `reason`,
  revisions and hidden fields; `--accept-code-change` does not override it). `inspect` and `list`
  still work and add a warning naming the newer revision or the hidden fields; such runs get no
  resume or answer follow-ups. A record with a newer revision or unknown fields that does not parse
  at all reads as the same refusal instead of `run.unreadable`. Journal replay now tolerates changes
  to unknown run-level keys on read (writers stay strict). `workflow rm` refuses such a run only
  when it would first save its worktree ledger. Builds that predate this guard still drop unknown
  fields. Contributors bump the revision for any persisted run-level field change; a key snapshot
  test enforces it for top-level keys.
- `workflow prune --missing-cwd --all` also removes stale XDG project roots (#366, split from #166;
  ADR 0051). After its run removals it judges every root registered for a missing cwd and every root
  without a valid `project.json` (the `Skipped project` roots of `list --all`), never the current
  project's root or a root whose cwd exists. A pure, table-tested `rootDecision`
  (`root-selection.ts`) keeps a root while a run in its `runs/` stays (`runs-kept`), a
  `worktrees/<runId>-<namespace>/` directory names a run a scanned container still holds (`in-use`),
  or it holds any file, symbolic link or unknown directory (`files`). Otherwise prune unlinks
  `runs/.gitignore`, rmdirs `runs/`, rmdirs the `worktrees/` tree bottom-up, unlinks `project.json`
  and rmdirs the root: it unlinks no other file, so a cache a live run creates meanwhile makes an
  `rmdir` fail, and prune restores the file it just unlinked and reports the root `busy`. The result
  gains `roots[]` (`{root, cwd, registered, removed, reason, bytes, paths, runs, message}`, empty
  without both flags), `--dry-run` lists the roots it would remove without changing anything, the
  text output adds a line per root after the unchanged first line, and an interrupted prune names
  the roots already removed in `error.details.roots`. Internally, `projectRoots()` lists every XDG
  root with its registration or problem, and `projectStateDirectories` is rebuilt on it unchanged.
- `workflow prune` removes finished runs in bulk (#365, split from #166; ADR 0050).
  `workflow prune [--older-than DURATION] [--status S[,S]] [--missing-cwd] [--all] [--refs] [--dry-run] [--json]`
  needs at least one of `--older-than`, `--status` or `--missing-cwd` (a bare prune is `usage.flag`,
  exit 2); `--status` takes only `completed`, `failed` and `cancelled`, defaulting to all three, and
  `--all` scans every registered project. A pure, table-tested selector (`prune-selection.ts`) never
  selects a running, stale or suspended run, one with a waiting step or an inbox file a resume could
  still consume (an answer the record shows consumed, or a quarantined `.rejected.` delivery, does
  not count), or one held by a lock owner, recoverer or live orphan; such matching runs are listed
  in `skipped` with a reason. Each selected run is removed oldest first through `workflow rm`'s
  guarded removal, one at a time and never forced, with `--refs` passed through; a refusal or
  failure of one removal becomes a `skipped` entry and the batch exits 0, while an unreadable runs
  container still fails the command. `--dry-run` takes no lock and changes nothing, and lists
  per-run and total `bytes`. Prune sweeps dead rm tombstones in every scanned container. The result
  is
  `{kind:"workflow.prune.result", dryRun, stateDirs, filters, removed, skipped, bytes, tombstones, warnings}`.
  Internally, `removeRun` gains an optional `expectedUpdatedAt` that prune pins to the record it
  selected, checked on the first read (a dry run too) and under the lock, so a run that changed
  after selection is skipped as `changed` (`run.exists`) instead of removed; rm never sets it. CLI
  durations (`tick --timeout`, `start --start-timeout`, watch bounds and `--older-than`) also accept
  a `d` (day) unit; the existing upper bounds still apply. The operating-runs skill reference gains
  a retention recipe, and a new CLI smoke covers prune.
- A guarded `workflow rm` and on-disk bytes in `workflow list` (#364, split from #166; ADR 0049).
  `workflow rm RUN [--force] [--refs] [--dry-run] [--json]` removes one saved run without importing
  workflow code: the run directory (record, journal, `attempts/` transcripts, artifacts, `launch/`,
  inbox), the legacy `<runId>.json` marker or flat record, `<runId>.json.lock`, `<runId>.inbox`,
  `<runId>.cancel.json` and `<runId>.json.v<N>` backups, and its worktree caches. Caches go through
  the same cleanup as `workflow clean` under the worktree administration lock; a cache Git cannot
  remove while its repository exists stops the removal before the run is deleted
  (`workflow.storage`, exit 74, naming the remaining caches in `error.details.caches`; caches Git
  already removed stay removed, listed in `error.details.removedCaches`, and no ref is deleted), and
  when the repository is gone rm deletes the run's caches in their namespace directly, only when
  each is a real directory named by a digest that matches its ledger key. Pins are deleted only with
  `--refs`; otherwise the result lists them as `keptRefs`. rm refuses with exit 3 `run.locked` while
  any lock owner or recoverer is alive, unverifiable or remote, even with `--force`, and
  `run.orphans` for a dead owner's live recorded child. The new code `run.active` (exit 3) refuses,
  without `--force`, a running or suspended run or one with a waiting step. Holding the legacy
  guard, rm deletes the flat file before renaming `<runId>/` to a dotted
  `.<runId>.<pid>.<uuid>.removing` tombstone, so `list` and `inspect` see an intact run or none, and
  each rm sweeps the tombstones of dead removals. A `workflow answer` that links its delivery while
  rm removes the run re-reads the run afterwards and fails with `answer.conflict`, withdrawing the
  delivery only while its path still holds an envelope addressed to the removed run. Answer
  envelopes gain an optional `runCreatedAt`, the `createdAt` of the run the writer addressed, and
  the owner rejects a delivery whose `runCreatedAt` differs from its own, so no answer outlives the
  run to resolve a later run that reuses the ID; envelopes without it are still accepted.
  `workflow start` checks for an existing run and creates its launch files under the run's legacy
  guard, refusing with `run.locked` while an rm of that ID is in progress, so rm never renames a new
  launch directory into its tombstone. `--dry-run` takes no lock, writes nothing and exits 0 with
  the verdict, paths, caches, refs and bytes. `workflow list --json` rows (compact and `--full`)
  gain `bytes`, the apparent size of the run's files in its runs container excluding worktree caches
  (null with a warning when unmeasurable), and the text view gains a `SIZE` column. A new CLI smoke
  covers rm and list bytes.
- Docs and CLI drift (#165). `workflow list-defs` discovers `*.workflow.mts` and `*.workflow.cts` as
  well as `*.workflow.ts` (never `.d.ts` or `.tsx`), matching the extensions the golden path tells
  agents to use. The `configuration get` and `configuration set` placeholder commands, which only
  printed "not implemented yet" and exited 2, are removed, so `configuration --help` lists only
  `doctor`; the internal `StubExecutor` and the unused `src/harnesses/index.ts` re-export are
  deleted. `skills:check` requires the `patterns.md` index table to link every H2 recipe section,
  and the five missing rows (commands and test verdicts, file snapshots, hash guard, GitHub
  snapshots, Workflow Lab recipes) are added. Corrections: the README's checkpoint paragraph now
  says new runs use storage format 7 with replay contract 6 and lists which older formats resume and
  seed forks; the docs and skills teach `--harness-limit` instead of the hidden `--provider-limit`
  alias (still accepted); closed-issue links and their history are removed from the skills; ADRs
  0002, 0005 and 0006 link forward with "Superseded in part by".
- Agent-facing docs for porting and burning down work (#164). Both skill copies gain
  `references/porting-native-workflows.md`, which maps native Workflow's `agent`, `parallel`,
  `pipeline`, `phase`, `log`, `args`, `budget`, model and effort, worktree isolation, `agentType`,
  `workflow()`, `resumeFromRunId` and null-on-failure to quiet-choir, lists the parity gotchas, maps
  the `merge-down-pr` and `execute-epic-ticket` reference workflows onto `quiet-choir/github`, and
  shows a compiled exec role with its `--grant` command and a bounded loop under run caps. The
  Claude skill's native comparison is now a present-tense decision table; it states that native
  `budget` is a hard token ceiling, unlike quiet-choir's cost and attempt caps, and that restricted
  calls see no CLAUDE.md, MCP servers, plugins, skills or memory unless a profile opts back in. Two
  recipes join `examples/patterns/` and `patterns.md`: `ci-gate.workflow.ts` waits for CI with
  `gh.waitChecks` under head-SHA-keyed IDs, fixes, pushes and takes the new head from
  `git rev-parse`, and `ticket-loop.workflow.ts` works one epic ticket per run with
  `gh.epic.snapshot`, `nextTicket` and `gh.issue.close`, with a shell driver that keeps one state
  directory per repository and epic and stops when the epic points back to a ticket it already ran,
  and the costs of the in-run `ctx.workflow` alternative. The skills check's `sourceExample` now
  maps `quiet-choir/github` beside the runtime it maps the root to, so fences can import it.
  `waits.md` says an observer's own `child_process` spawn is neither registered for orphan recovery
  nor stopped with the observation unless given its `signal`, and `child-workflows.md` cites only
  the open #18.
- `quiet-choir/github` adds an epic snapshot and a pure next-ticket selector (#163, slice D of #21;
  ADR 0048). `gh.epic.snapshot(id, { number })` is one `ctx.exec.json` over a fixed `gh api graphql`
  (`-F number=N`, no pagination), labelled `{ integration: 'github', op: 'epic.snapshot' }`,
  returning a compact snapshot: the epic's sub-issues with state, labels, assignees, blocked-by
  relations, linked pull requests, "Depends on #N" / "blocked by" / "requires" references and
  `<!-- epic:depends-on -->` markers from bodies and comments, and the viewer's
  `<!-- epic:split a,b -->` markers, ordered by the epic body's checklist (fenced and inline code
  ignored). An epic without sub-issues falls back to its `- [ ] #N` checklist
  (`source: 'task-list'`). Any truncated connection, or fewer sub-issues listed than
  `subIssuesSummary.total`, throws `IncompleteCollectionError` instead of shrinking; the read's
  `maxOutputBytes` defaults to 8 MiB. The pure
  `nextTicket(snapshot, { order, holdLabels, outside })` picks the first `in-flight` item (an open
  linked pull request), else a `close-split` parent whose slices have all closed, else the first
  `ready` item, and lists every other open item in `skipped` with its reason (`waiting` with
  `waitingOn`, `held`, `split` with `openSlices`, `other-repository`, `not-a-sub-issue`, or a later
  `in-flight`, `close-split` or `ready`); `done` is true only when every item is closed, and a
  snapshot with fewer items than its total throws. A dependency outside the epic counts as open
  until `outsideReferences(snapshot)` is read and passed as `outside`. `parseEpicChecklist`,
  `parseDependencies`, `parseSplit`, `epicSnapshotResponseSchema` and the snapshot, selector and
  `Raw*` types are exported, and
  [`examples/patterns/next-ticket.workflow.ts`](examples/patterns/next-ticket.workflow.ts) composes
  the reads with the selector.
- `quiet-choir/github` adds pull request and check writes (#162, slice C2 of #21; ADR 0047):
  `gh.pr.create` (reconciled: returns the pull request carrying its marker in any state and base,
  else an open one for the same head and base, and only otherwise opens one), `gh.pr.edit`
  (check-then-act on `expectHead`, patching only the fields that differ), `gh.pr.merge` and
  `gh.checks.rerunFailed`. The merge is `PUT .../pulls/N/merge` with `sha` and `merge_method`, never
  `gh pr merge`, auto-merge or a merge queue: a pull request already merged at `sha` returns its
  merge commit with no second `PUT`, one merged at another head throws, and a closed pull request, a
  moved head (also GitHub's 409) or GitHub's 405 return `{ merged: false, reason }` as data; any
  other refusal throws. After a merge it reads until GitHub reports it merged (20 reads, 3 seconds
  apart). `rerunFailed` reruns completed failed runs of a commit at or below an explicit `attempt`
  baseline and skips runs past it, so a retry, resume or later round does not rerun a run that
  started at the baseline twice; a run below the baseline that was rerun before a crash and failed
  again can be rerun again (pass the lowest failing attempt for strictly once-only reruns). Each op
  is one version-identified `ctx.step` (`github.pr.merge/1` and so on) over `gh api` through the
  step's `context.exec`, so `--dry-run` lists its commands without spawning. The client gains
  `pr.create`, `pr.edit`, `pr.merge` and `checks.rerunFailed`, with their option and result types
  exported, and the [guarantees table](docs/github.md#guarantees) names a class (reconciled,
  conditional check-then-act or atomic, at-least-once) for every write.
- `quiet-choir/github` adds reconciled writes (#161, slice C1 of #21; ADR 0046): `gh.comment`,
  `gh.thread.reply` (resolving bot threads by default, human threads only with `resolve: true`),
  `gh.issue.create` (with an optional same-repository `parent` sub-issue link),
  `gh.issue.close`/`gh.issue.reopen` (conditional on `ifState`, with an optional comment) and
  `gh.alert.dismiss` (reason from the alert's path unless given; comment truncated to 280
  characters). Each is exactly one `ctx.step`, identified by a version constant such as
  `github.comment/1` rather than callback text, labelled `{ integration: 'github', op }`, and runs
  its gh commands through the step's `context.exec`, so `--dry-run` lists them without spawning.
  Writes that create something append the marker `<!-- quiet-choir:RUN/STEP -->` and search for it
  first, so a retry or resume after a crash between GitHub's commit and the checkpoint finds the
  earlier write instead of repeating it; the others read the state and act only when it still needs
  to change. Request bodies go to gh on stdin, never in argv. `github(ctx, ...)` now takes
  `Pick<WorkflowContext, 'exec' | 'poll' | 'step'>`, so a caller passing a narrowed context must
  also pass `step`. `alertDismissReason`, `GithubWritePolicy` and the write option and result types
  are exported; [GitHub writes](docs/github.md#writes) has the per-op guarantees table.
- `quiet-choir/github` adds head-pinned waits (#160, slice B of #21; ADR 0045).
  `gh.waitChecks(id, { pr, sha, ... })`, `gh.waitPr(id, { pr, sha, until, ... })` and
  `gh.waitReview(id, { pr, sha, since, reviewers, ... })` are each exactly one `ctx.poll`, so one
  `wait` record however many checks, and take exactly one of `timeoutMs` and `deadline`. No wait
  reports `success`, `clean` or `merged` for a head other than `sha`: another head ends the wait
  with `head-moved`, after an optional `staleGraceMs` in which an ancestor head (GitHub compare
  `ahead`) is a stale view. `waitChecks` rolls up the head's checks (`failure` only once nothing is
  pending, `no-checks` only after `graceMs`, failed checks with URL and Actions run ID); `waitPr`
  reports `merged` only for the pinned head and a pull request closed without merging as `closed` at
  once; `waitReview` waits for every `ReviewerBot` to be final, commits those verdicts, then reports
  untriaged threads and open alerts on the next check. A deadline returns `timeout` with the last
  progress. Each wait tolerates 5 consecutive transient gh errors by default, classified from typed
  facts. `codexReviewer()` and `codeqlReviewer({ settleMs, checkName })` port `merge-down-pr`'s
  rules, with Codex's two-check debounce and the CodeQL settle start kept in the wait's note, so
  they survive suspend and tick. Codex judges every summary row for `sha`, and CodeQL's
  `no analysis found` waits for the check and settle window instead of passing at once. `waitChecks`
  and `waitReview` read the head through a focused `pr.head` GraphQL read, so unrelated truncated
  fields such as closing issues never fail them. Grace, stale grace and settle use the wall clock,
  not `RunOptions.clock`. `github(ctx, ...)` now takes `Pick<WorkflowContext, 'exec' | 'poll'>`, so
  a caller passing a context with only `exec` must also pass `poll`. The new REST and state response
  schemas and `Raw*` types are exported.
- Built-in helpers can give a poll an internal versioned identity (`poll-identity.ts`, a registry
  symbol): its wait request's `observe` digest is then that value's, not the observer's or `done`'s
  source text (#160; ADR 0045). The request schema is unchanged and every other poll keeps its
  identity. `test/builtin-identity.test.ts` pins the three GitHub wait fingerprints.
- New `quiet-choir/github` subpath: typed, complete-or-throw GitHub reads over the installed `gh`
  (#159, slice A of #21; ADR 0044). `github(ctx, { repo })` offers `repo.info`, `pr.view` (closing
  issues and summarized head checks), `pr.list`, `pr.reviewThreads`, `issue.view` (optionally with
  every comment) and `codeScanning.alerts`. Each read is one `ctx.exec.json` over `gh api` argv with
  the caller's ID, no environment overlay or stdin, so its identity is the argv, the response schema
  and the fixed exec defaults. A connection that reports another page throws
  `IncompleteCollectionError` (branded) and is never checkpointed; code scanning that is not set up
  returns `status: 'unavailable'` as data, and every other gh failure rejects. `HOST/OWNER/REPO`
  adds `--hostname`. The response schemas, `parseGithubRepo` and `summarizeChecks` are exported.
  `examples/patterns/github-snapshot.workflow.ts` is rewritten on these reads, and
  [GitHub reads](docs/github.md) documents them.
- `ExecOptions.meta` records JSON labels on a `ctx.exec` step, like `StepDefinition.meta`, outside
  identity and policy (#159; amends ADR 0027). A callback's or observer's `context.exec` rejects
  `meta`, since it writes no step record. Compact `inspect` lines now show an integration label such
  as `github.pr.view` for a completed labelled command instead of its program name.
- Breaking: Codex has one effort option, and `reasoningEffort` is renamed to `effort` everywhere
  (#341, part of #158; amends ADR 0011). Migrate as follows:
  - Call options, profiles and defaults: Codex `reasoningEffort: X` becomes `effort: X`.
    `CodexOptions.effort` accepts
    `'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'`; Claude's `effort` keeps the
    shared levels, so `'none'` and `'minimal'` are type errors there. The "Set effort or
    reasoningEffort, never both" error is gone: a call-site Codex `effort` now replaces one
    inherited from profile defaults.
  - Policy overrides: `PolicyOverride.reasoningEffort` becomes `effort`
    (`--policy '{"kind":"codex","effort":"high"}'`). It is still Codex-only: a `claude`, `step` or
    `exec` rule rejects it and an unscoped rule never changes a Claude call. The
    `--allow-model-override` error now reads "Model and effort policy overrides require
    allowModelOverride (--allow-model-override)."
  - Attempt records: `AttemptPolicy.reasoningEffort` becomes `effort`. A Codex call-site `effort`
    now enters the policy as `call-site`, so `attempt.effort` and `sources.effort` record it;
    before, only `reasoningEffort` reached the attempt record. A delegated child role now inherits
    its parent role's Codex `effort` when it sets none.
  - A runtime `reasoningEffort` on a call, profile, defaults block or incoming policy rule fails
    before any effect with "reasoningEffort was renamed to effort; use effort (accepts
    none/minimal/low/medium/high/xhigh/max)."
  - Old data still loads: attempts, saved policy rules and capability manifests (run records and the
    definition registry) written with `reasoningEffort` read back as `effort`, and a record holding
    both keys is rejected. The checkpoint format stays 7 and new writes carry `effort`, so a runtime
    from before this change cannot read attempts written after it. Attempt `sources` keys are
    historical provenance and keep their recorded names.
  - Identity: Codex `effort` keeps the `reasoningEffort` identity slot, so Codex calls recorded with
    `reasoningEffort` resume unchanged after the source is migrated. Codex calls recorded with the
    old shared `effort` change identity once: resume reports
    `option.effort, reasoningEffort changed on a completed step`, and `--accept-code-change` cannot
    reuse them. Recover with `--fork-from RUN --reuse matching --invalidate STEP`, which re-runs
    only those calls. Claude effort identity is unchanged.
- Breaking: `worktree` is the only agent checkout selector, and `isolation` is only the native
  configuration mode (#340, part of #158; amends ADR 0023). Migrate as follows:
  - `isolation: 'worktree'` and `worktree: 'worktree'` become `worktree: true`.
  - `isolation: { kind: 'worktree', base }` and `worktree: { kind: 'worktree', base }` become
    `worktree: { base }`; `{ kind: 'worktree' }` without a base becomes `worktree: true`.
  - `isolation: handle` becomes `worktree: handle`.
  - `AgentOptions.isolation` is now `HarnessIsolation` (`'restricted' | 'inherit'`) and
    `AgentOptions.worktree` is `AgentWorktree` (`true | WorktreeCreateOptions | WorktreeHandle`).
    Steps and exec still take only a `WorktreeHandle`.
  - The old spellings are type errors but still run: they normalize to the same step identity, so an
    in-flight run recorded with one resumes after the source is migrated, even under
    `--accept-code-change`. Supplying both `worktree` and a legacy worktree `isolation` still fails
    before the harness runs, now naming the `worktree` forms.
  - `WorktreeIsolation` and `AgentIsolation` are no longer exported; use `AgentWorktree`,
    `WorktreeCreateOptions` or `HarnessIsolation`. The harness kit's `resolveIsolation` declares its
    parameter with those public types; it still normalizes the legacy values at runtime.
- Breaking: `ctx.map` has one named form, and `onError` is split into a result mode and
  `cancelSiblings` (#339, part of #158; amends ADRs 0008, 0009 and 0041). Migrate as follows:
  - Positional `ctx.map(items, n, mapper[, options])` is removed: use
    `ctx.map(id, items, { concurrency: n }, mapper)`. Named maps prefix each item's step IDs with
    `id/key/`, so a migrated workflow needs a new run or a deliberate fork. A positional call is a
    type error and fails at runtime with a message showing the named form.
  - `onError: 'settle'` is now `onError: 'return'`. Neither enters the map journal's identity, so
    journals are byte-identical and in-flight runs replay after the edit; `'settle'` is still
    accepted at runtime but is no longer typed.
  - `onError: 'drain'` is the default (omit it) and `onError: 'abort'` is `cancelSiblings: true`.
    Both old values now fail validation with a message naming `'throw'`, `'return'` and
    `cancelSiblings`. `FanOutError.policy` keeps its `'drain'`/`'abort'` values.
  - New: `onError: 'return'` with `cancelSiblings: true` cancels only that map's subtree after the
    first failure and still returns the full `Settled[]`. A sibling that resolves anyway keeps its
    value, a cancelled sibling returns `kind: 'cancelled'` with its cancelled step's ID, and an
    unstarted item returns `kind: 'cancelled'` with `attempts: 0` and a null `stepId`. A resume that
    finds a committed failure cancels the unfinished items before scheduling them.
  - A mistyped `onError` now reports the valid literals instead of "No overload matches this call".
  - `SettledMapOptions` and `SettledNamedMapOptions` are no longer exported; `MapOptions` carries
    `onError`, `cancelSiblings` and `version`.
  - Durability lint rule QC006 (positional `ctx.map`) is retired and its code reserved; the lint
    reports QC001-QC005.
- The published harness-kit declarations are complete, and the kit exports the helpers adapters
  re-implemented (#157; ADR 0043, amends ADR 0023). `dist/harness-kit.d.ts` re-exported 16 helpers
  (`attachHarnessEvidence`, `boundedResponse`, `validateAgentOptions`, `environmentEdits`,
  `checkAllowedTools`, `tomlLiteral`, `effortValues`, `codexEffortValues`, `permissionModeValues`,
  `snapshotImages`, `resolveIsolation`, `matchesStepGlob`, `knownSum`, `measurement`,
  `normalizeUsage`, `usageObject`) whose declarations `stripInternal` removed, so consumers saw
  TS2305 or `any`; they are now documented public API, `HarnessEvidence` is exported as a type, and
  the root entry no longer names the internal `lockRun` or an undeclared `BuiltinAdapter`, which is
  now exported from `quiet-choir` as a type. `test/public-types.test.ts` compiles a consumer of
  every export of `quiet-choir`, `quiet-choir/harness-kit` and `quiet-choir/decision` against
  freshly emitted declarations with `skipLibCheck: false`. New harness-kit exports: `JsonLines`
  (byte-bounded JSONL framing), `childEnvironment` and the `ScrubEnvironment` type,
  `createInvocationStream` (the `onOutput` tee, `onSession`-once and throttled `onProgress`
  contracts, now shared with the built-in adapters), `standaloneInvocation`, `outputLimitError` and
  `outputLimitCode` (the documented `QUIET_CHOIR_OUTPUT_LIMIT` contract behind the `output-limit`
  kind), and `promptedStructuredOutput`. `structuredOutput: 'prompted'` now has a defined meaning:
  the adapter prompts for and extracts the JSON, and the runtime parses and validates
  `response.text` exactly as for `'native'`, without rewriting prompts. Behavior change: the
  host-session scrub for built-in Claude and Codex children and doctor probes now matches patterns,
  removing every `CLAUDE_CODE_*` name except `CLAUDE_CODE_USE_*`, `CLAUDE_CODE_OAUTH_TOKEN`,
  `CLAUDE_CODE_EFFORT_LEVEL` and `CLAUDE_CODE_SUBAGENT_MODEL`, plus `CLAUDE_PLUGIN_*`,
  `CODEX_INTERNAL_*` and `CODEX_COMPANION_*`. Host settings such as `CLAUDE_CODE_MAX_OUTPUT_TOKENS`
  no longer reach children; restore one with `env.set`, or disable scrubbing with `scrubEnv: false`.
- Claude attempts now record the subscription rate-limit windows the CLI reports (#156). The latest
  valid stream `rate_limit_event` of an attempt is kept in `attemptHistory[].diagnostics.rateLimit`
  as `{ status, type, resetsAt, windows }`, where `windows` maps a name such as `five_hour` or
  `seven_day` to `{ utilization, resetsAt? }`; `resetsAt` stays Unix epoch seconds as reported.
  Strings are cut to 64 characters, at most 8 windows are kept, and a malformed or empty event is
  ignored without failing or changing the call. `agent.finished` carries it and the `--progress`
  line appends `rate-limit: 5h window 22%, 7d 67%`. `inspect --json --summary` gains an optional
  per-harness `rateLimits` map (absent when nothing was reported, so other runs serialize as before)
  and text inspect prints a `Rate windows claude: ...` line after the usage lines. Only Claude
  reports windows; Codex attempts are unchanged. This is observation only: no checkpoint schema
  change, and run caps still measure USD and attempts. The utilization gate and suspend-until-reset
  follow-up is #168. The new `claude-rate-limit-success` fixture is a live subscription capture
  (Claude Code 2.1.286).
- Agent attempts can enforce an output idle deadline and report their tool use (#109; ADR 0042,
  amends ADR 0007 and ADR 0010). `idleTimeoutMs` is accepted on workflow `defaults`, profiles, call
  options, `--profile name.idleTimeoutMs=N` (`profileOverrides`) and agent `--policy` rules (rules
  with `kind: 'step'` or `'exec'` reject it). It is off by default and is execution policy outside
  step identity, so a resume can raise it; children inherit the parent's value as a ceiling.
  `runProcess` (and so `CliHarness`) arms it once the prompt is written and re-arms it on every
  stdout/stderr chunk, never counting time a stream consumer holds a chunk; on expiry the group is
  stopped like `timeoutMs` with code `QUIET_CHOIR_IDLE_TIMEOUT`. The failure has the new error kind
  `idle-timeout`, which `retry.on` can name and which joins the `'transient'` set and `retryable`
  failure documents; its message suggests `--resume --profile <role>.idleTimeoutMs=<double>`.
  Request summaries record `limits.idleTimeoutMs`, and `inspect` prints `idle timeout`. Each agent
  attempt's diagnostics now include `toolUses`, counted from the parsed stream (Claude `tool_use`
  blocks by ID, excluding the `StructuredOutput` carrier of structured calls; distinct Codex
  `command_execution`, `file_change`, `mcp_tool_call` and `web_search` items). When a profile's
  `expectsToolUse` is true and a completed attempt reports zero tool calls, the step records a
  `no-tool-use: ...` warning, the completed `agent.finished` event carries the step's `warnings`,
  the CLI logs it at warn level, and `inspect --summary` agent rows gain optional `toolUses` and
  `warnings` (text: `tools N`). The `expectsToolUse` default changes: it is true when a profile
  grants more than the text baseline (any Claude tool, or a Codex sandbox beyond read-only), so the
  built-in `text` profile now resolves to false and `readonly`/`edit` to true. A Codex attempt now
  keeps the CLI version found by version discovery instead of recording `cliVersion: null`.
  `CliHarnessPlan` gains `idleTimeoutMs`, and `ProcessRequest`, `AgentOptions`, `ProfileLimits`,
  `ExecutionPolicy` and `PolicyOverride` gain an optional `idleTimeoutMs`.
- Authoring types now match runtime strictness (#155; amends ADR 0010 and ADR 0027). This is a
  source-level break: code that compiled but failed when the call ran now fails typecheck, and
  `workflow validate` (and `execute`'s check) with `load.typecheck`, even in a branch that never
  runs. Under the default `strictProfiles`, `ctx.claude`, `ctx.codex` and `ctx.agent(name)` options
  omit the capability keys strict profiles own (`isolation` keeps every value except `'inherit'`);
  only a literal `strictProfiles: false` types them. `ctx.agent(name)` profiles accept only built-in
  or declared roles. By-name `ctx.workflow(id, name, input)` checks the name and input against the
  declared `children` and infers the child's output; a workflow without children rejects it, while a
  bare `WorkflowContext` or an erased `WorkflowDeclaration` child falls back to JSON. The built-in
  `capabilityKeys` gain the keys the runtime already rejected (Claude `permissionMode`, `agent`,
  `strictMcpConfig`, `addDirs`; Codex `addDirs`) and share one list with the runtime check, exported
  as `claudeCapabilityKeys` and `codexCapabilityKeys`; runtime behavior, messages and identity are
  unchanged. New type parameters: `WorkflowContext` `TStrict` and `TChildren`, `WorkflowDefinition`
  `TStrict`, `TChildren` and `TName`, and `HarnessDefinition` `K` (inferred by `defineHarness` and
  `defineWorkflow`). New public types: `CallOptions`, `CapabilityKeysOf`, `ChildNamesOf`,
  `ChildInputOf` and `ChildOutputOf`. `defineHarness` defaults `K` to the widened key list, so an
  omitted `capabilityKeys` or explicit `<N, O, C>` type arguments forbid nothing at type level (the
  runtime check still applies). Explicit `defineWorkflow` type arguments are all-or-nothing: with a
  shorter prefix such as `defineWorkflow<Input, Output>`, the rest take the strict, childless
  defaults, so `strictProfiles: false` or a nonempty `children` list fails typecheck; drop the type
  arguments (preferred) or spell all seven. `runWorkflow` keeps its four-argument
  `<Input, Output, Profile, Harnesses>` form as an overload.
- `workflow validate` runs a static durability lint after a clean type check (#154; ADR 0041). Rules
  QC001-QC006 report a discarded effect promise, a nondeterministic read in the workflow body
  (`Date.now()`, `new Date()`, `Math.random()`, `performance.now()`, `crypto.randomUUID`,
  `process.env`, `fs` `*Sync`), a durable call inside a step `run` or poll
  `observe`/`done`/`onError` callback, `Promise.race`/`any` over durable calls, a literal effect ID
  reused or repeated in a loop on the root context, and the deprecated positional `ctx.map`.
  Receivers resolve by type, and the callback `context.exec`, `ctx.exec` with `onError: 'return'`
  and the command form of `ctx.poll` are not flagged. Any finding fails `validate` with
  `load.typecheck` (exit 4) before import, printing `path:line:col - error QCnnn: message`;
  `validate --json` failures carry `{rule, category, file, line, column, message}` entries in the
  existing `diagnostics` array, and a successful validate result now has `diagnostics: []`.
  `execute`, `resume`, `answer --resume`, `start`'s runner, `tick` and `check-resume` log the
  findings as `warning QCnnn` lines and run; `list-defs` and execution by name list and run such
  definitions and warn when they validate them. `// quiet-choir-ignore QCnnn <reason>` on the line
  before a finding silences that rule there. `WorkflowFailure.diagnostics` widens to compiler or
  durability diagnostics, and `ValidateWorkflowPlan` gains optional
  `durabilityLint: 'error' | 'warn'`. The new `npm run durability:check` (in `npm run check` and CI)
  keeps `examples/` and the Workflow Lab ports lint-clean; Batch 01's positional maps carry reasoned
  QC006 suppressions.
- `ctx.merge` can set the integration commit's message and author (#153; amends ADR 0022):
  `MergeOptions.commit` (new public type `MergeCommitOptions`) takes `{ message, author? }`, where
  `author` is `'quiet-choir'` (default), `'git-config'` (`git var GIT_AUTHOR_IDENT` and
  `GIT_COMMITTER_IDENT` from git config; a failure fails the step) or `{ name, email }`. The message
  goes on the squash commit or the last clean integrate commit; the identity applies to every commit
  the merge creates. It is resolved once and recorded in the new optional `MergePreparation.commit`
  (new public type `MergeIdentity`), so a retry or resume reproduces the same commit ID. A no-op
  merge ignores it. Merges without `commit` keep the `quiet-choir <quiet-choir@localhost>` identity,
  their generated messages and their step identity digest. docs/worktrees.md has a new "Open a PR
  from an isolated change" recipe that pushes `result.commit` with `--force-with-lease`.
- Worktree policy can be declared on the root workflow definition (#152; amends ADR 0022 and ADR
  0035): `defineWorkflow({ worktrees: { setup, keep, root, captureExclude } })`, validated when the
  workflow loads (`workflow validate`), outside step identity, and ignored on child definitions.
  `RunOptions.worktrees` overrides it field by field. `workflow execute`, `start` and `resume`
  accept `--worktree-keep all|failed|none` and `--worktree-root DIR`; both are recorded in the
  launch policy (`LaunchPolicy.worktrees`), inherited per field by `resume`, `answer --resume` and
  `tick`, and repeated on emitted resume commands. Capture now leaves out the untracked paths that
  `setup` created (recorded as `setupPaths` on the ledger cache entry, so a resume excludes them
  too) and the new `captureExclude` glob pathspecs, so a setup-created `node_modules` symlink is no
  longer committed or merged. A captured symlink pointing outside the repository adds a worktree
  warning, and a resume requesting a different cache root than the pinned one warns instead of
  silently keeping the old root. New public fields `WorktreePolicy.captureExclude` and
  `WorkflowDefinition.worktrees`; `WorktreeLedger` cache entries gain optional `setupPaths`.
- `ctx.poll` (and `ctx.wait`'s `poll` source) has a command form (#151; amends ADR 0020):
  `{ input, schema, every, timeoutMs | deadline, command, output, done, commandOptions?, live? }`.
  Each check runs `command` through the run's process runner like an observer's `context.exec.json`,
  owned by the wait for orphan recovery and stopped with the observation's signal, with
  `observeTimeoutMs` as its timeout; `done(output, previous)` decides the outcome and must be pure.
  A failing command is an `ExecError` (`process`, `output-limit` or `schema`) that the poll's
  `onError` may tolerate. Under `--dry-run` each check is synthesized from `output` or answered by
  an exec fixture rule, listed in `commands` under the wait ID, and `live: true` runs it for real.
  New public types `CommandPollSource`, `CommandPollOptions` and `PollCommandExecOptions`;
  `WaitSources.poll` accepts either form; `PollSource` gains `command?: never`; `PollRequest` gains
  optional `command` (the prepared `ExecSummary` and the `output` JSON Schema, with `observe`
  holding `done`'s digest); `PendingWait` and `workflow pending` rows gain `command`. The command
  and its options are validated when the wait opens. Observer-form requests and identities are
  unchanged.
- Step callbacks and poll observers can run commands through `context.exec(argv, options?)` and
  `context.exec.json(argv, { schema })` (#150; amends ADR 0027 and ADR 0016). They take `ctx.exec`'s
  command and options without an ID, `worktree` or `retry`, go through `RunOptions.execRunner` (or
  `processRunner`) with the same defaults, caps, environment overlay and `QUIET_CHOIR_*` metadata,
  and register their children under the parent step or wait and attempt, so orphan recovery covers
  them. They are not durable: no checkpoint or step record is written and every rerun of the parent
  runs them again. A failure throws `ExecError` into the parent attempt; `onError: 'return'`
  resolves to an unsaved `{ ok: false, error: ExecStepError }`. A command still running when its
  callback or observation settles is terminated, and a call after that rejects. Under `--dry-run`
  they are synthesized or answered by exec fixture rules like `ctx.exec`, except an observer call
  with `live: true`, which runs for real. New public types `StepExecFunction`, `StepExecOptions` and
  `PollExecOptions`; `StepContext` gains `exec`; `PollContext` gains `exec` with `live`;
  `ProcessRunRequest` gains optional `nested`; `WorktreeSetupContext` no longer includes `exec`.
  Rehearsal `commands` entries gain `parentStepId` and the `outputSource` value `live`. Identities
  are unchanged.
- `ctx.exec`, `ctx.exec.json`, `ctx.readFile` and `ctx.writeFile` accept `onError: 'return'` (#149;
  amends ADR 0007). A final failure, after retries, is saved as `settled-failed` and replays on
  resume without running the command or touching the file, like settled local and agent calls; fork
  reuse and `--invalidate` treat it the same way. Commands return
  `Settled<ExecResult, ExecStepError>` and `Settled<T, ExecStepError>`; the new public
  `ExecStepError` adds optional `code`, `signal`, `stdoutTail` and `stderrTail` (1024 characters
  each) and, for `exec.json`, `parsed`: stdout as raw JSON when it was complete, valid and at most
  16384 UTF-8 bytes. `ExecError` gains the same optional `parsed`, and `EffectResult` gains a
  defaulted error type parameter. A command timeout settles with kind `timeout`; cancellation, a
  missing process adapter and checkpoint failures still reject. `onError` enters identity only as
  `'return'`, so existing calls keep their fingerprints. The command-verdict and guard-mutation
  recipes now use `onError: 'return'` instead of `okExitCodes: 'any'`. `workflow fixtures` exports
  settled-failed commands since #306.
- `--dry-run` synthesizes worktree-isolated agent calls and merges of their unchanged changes
  instead of failing (#148; amends ADR 0016). A fresh isolated Claude or Codex call is planned in an
  absolute placeholder directory that is never created and returns
  `{ base, commit: null, ref: null, files: [] }`; `ctx.merge` over unchanged changes returns
  `{ commit, merged: [], conflicts: [] }` with `commit` the target branch or `HEAD`. The base comes
  from a read-only `git rev-parse` (the runtime refuses every other Git command under rehearsal), an
  unresolvable base fails with the real configuration error, and outside a Git working tree a
  forty-zero placeholder base is used with a warning. No refs, worktrees or cache directories are
  created. Report calls gain `worktree` (`{ synthesized: true, base, baseSource }` or null), the
  report gains `merges`, and `RunOptions.rehearsal` gains an `onWorktree` observer. `ctx.worktree`,
  handle-isolated effects and merges of captured commits still fail with a configuration error whose
  message now names what dry-run synthesizes. The CLI passes the real process runner for that Git
  and the synthesizing runner as `RunOptions.execRunner`, so `ctx.exec` still never spawns, and it
  prints the rehearsal warnings and `Rehearsal: ...` summary on a failed dry-run too, with
  synthesized isolated-call and merge counts when nonzero.
- Fixture files can answer commands (#147; amends ADR 0016). A new optional `exec` array holds
  first-match command rules (public `FixtureExecCall` type) filtered by step glob, exact
  `argvPrefix`, `envSha256`, `inputSha256`, `attempt` and per-rule `occurrence`, each answering with
  `json` or `stdout` plus optional `stderr` and `code`. `--dry-run` uses a matching rule instead of
  synthesis, and `--harness fixture` answers matched commands without spawning through the new
  `RunOptions.execRunner` (worktree Git keeps `processRunner`). With `"commands": "fixture"` an
  unmatched command fails at its step as a configuration error naming the argv, also under
  `--dry-run`; named per-harness fixture files cannot carry `exec` or `commands`. Dry-run `commands`
  entries now carry `outputSource`, `fixtureIndex` and `error`, the report adds `staleExecFixtures`
  with a warning, and the synthesis warning appears only when a command was synthesized.
  `workflow fixtures` also exports completed command results as exec rules with environment and
  stdin digests only, and sets `commands: "fixture"` when it does; runs without commands export as
  before. A fixture `error` rule accepts an optional `kind` (an `ErrorKind`) and then rejects with a
  `HarnessError` of that kind and the same message, so `retry.on` and `StepError.kind` can be
  rehearsed.
- Settled maps name the changed fingerprint component and accept mapper-only edits under
  `--accept-code-change` (#146; amends ADR 0006, ADR 0008 and ADR 0009). A map journal now also
  saves per-component digests (`items`, `mapper`, `version`, `cwd`, and `keys` for a named map) in
  the new optional `MapRecord.components` (public `MapComponents` type); the aggregate fingerprint
  is unchanged, so existing journals still replay, and a matching one gets components backfilled. A
  change after an item committed is refused with `(changed: ...)` in the message. A mapper-only
  change suggests `--accept-code-change` and the thin-mapper idiom (`(item) => handle(ctx, item)`);
  under `acceptCodeChange` it is accepted: committed items keep their saved outcomes, unfinished
  items run with the new mapper, and `codeChanges` gains an entry with the new optional
  `CodeChange.map` field, `components: ['mapper']` and the map's old and new fingerprints. Items,
  keys, version and cwd stay strict. A journal saved before components keeps the refusal and says
  the changed component is unknown. The saved `recoveryHint` suggests `--accept-code-change` only
  for a mapper-only change, and `workflow inspect` prints the last five accepted code changes.
- Default fork reuse (`--reuse prefix`) is now causal instead of closing at the first miss (#145;
  amends ADR 0006). A matching terminal source step is copied when every source step that had
  settled before it launched was copied too, and no step that ran live in the fork settled before
  the fork requested it. Steps in sibling items of a named map never block each other. An unchanged
  12-item, 3-stage concurrent named map now reuses all 36 steps (before: 6), an edit to one stage
  re-runs only that stage, and a `Promise.all` sibling of an invalidated step (such as an
  issue-filing followups step) is reused instead of repeating its side effect. A step launched after
  a missed step settled still runs live, and a sequential chain still re-runs from its changed step.
  Sources saved without launch stamps fall back to `seq` order for each pair. `--reuse matching` is
  unchanged. The `ForkProvenance` schema is unchanged and old records load: `reuseClosed` is now set
  only when the pinned source changed or became unavailable (a target an older build closed on a
  miss stays closed), and `cursor` now counts the steps prefix reuse copied rather than a position
  in source launch order. Named-map items that share mutable state or files must be invalidated
  explicitly; with unchanged code, a concurrent multi-step chain outside a named map can still run a
  few steps live.
- A healed step (failed before, succeeds on resume) now flags only recorded steps launched at or
  after its failure settled, instead of every step with a higher `seq` (#144; amends ADR 0006 and
  ADR 0007). A `Promise.all` sibling launched with the failing step no longer produces a
  `replay.divergence` warning, and `--strict-replay` no longer fails the resume for it. Step records
  gain three optional fields on the public `StepRecord` type, from a run-level settlement counter:
  `launchStamp` (when the body last requested the effect live), `settleStamp` (after its latest
  terminal settlement) and `failureStamp` (its first terminal failure since it last completed). The
  checkpoint format is unchanged. Records without stamps, such as existing checkpoints or a failure
  saved between retries, keep the `seq` rule for that pair. The check is still a conservative
  watermark: a step launched after the failure by unrelated control flow is flagged.
  `workflow resume RUN --strict-replay` is now accepted, equivalent to
  `execute --resume --strict-replay`, and the shared flag description names healed failures.
- `configuration doctor` grades each harness version against the tested range instead of one pinned
  version, always runs the exact-argv probe once `--version` answered, and exits 1 only when blocked
  (ADR 0040; amends ADR 0011). A version inside `testedHarnessVersions` passes; an untested patch of
  the same major.minor warns (`WARN`, exit 0, verdict `usable-with-warnings`); another major.minor,
  an unparseable or prerelease version, a nonzero exit and process warnings fail. Before, any
  untested version failed and skipped the probe, so `zeroInference` was false; now the probe's own
  result and `zeroInference` are reported whatever the version grade, and a probe is skipped only
  when the binary did not answer `--version`. New public fields: `DoctorCheck.status` (`pass`,
  `warn`, `fail`), `DoctorReport.verdict` (`ok`, `usable-with-warnings`, `blocked`),
  `DoctorReport.warnings` and `DoctorOptions.strict`; code that builds a `DoctorReport` by hand must
  supply the first three. `ok` is now `verdict !== 'blocked'`. The new `--strict` flag treats an
  untested patch version as a failure (exit 1). Text output prints `PASS`/`WARN`/`FAIL` per check
  and ends with a verdict line naming the next command; the `--workflow` registry report carries the
  same fields. Probing an untested CLI is no longer gated: the Codex probe has no cost cap, which
  the docs record as a residual risk. `workflow execute` also records one `harnessWarnings` entry,
  naming `configuration doctor`, when `CliHarness` discovers a version outside the tested range.
- `workflow cancel RUN [--force] [--timeout 30s] [--json] [--state-dir DIR]` ends a live local run
  as `cancelled`, which tick observes and never resumes (ADR 0039; amends ADR 0029, under which a
  plain signal saves a resumable suspension). It signals only a lock owner on this host that is
  alive and still has its recorded OS start time: it writes `cancel.json` bound to that owner's lock
  token, re-verifies the owner, sends one SIGINT to its PID, and waits. The owner's executor turns
  that interruption into a cancellation; the owner exits 130. Success returns
  `{kind: 'workflow.cancel.result', ok, runId, stateDir, status, signalsSent, owner}`; a run that
  already ended is a no-op. A foreign, dead, released or unverifiable owner is refused with
  `run.locked` (exit 3), and an unfinished run with no live owner with the new error code
  `run.unowned` (exit 3), which also reports an owner that exited without saving `cancelled`. The
  bounded wait ends with `watch.timeout` (exit 79) and the last saved status; `--force` then sends a
  second SIGINT to the same verified owner. A stale request never cancels a later execution.
  `RunOwnership.owner` and `RunLockView.owner` (and so `inspect --json`) gain `osStartTime`; the
  `inspect` text output is unchanged. `WorkflowExecutorOptions` gains `sendSignal`.
- Run and delivery state in `workflow pending`, and structured `answer.invalid` issues (behavior
  change in the default `workflow pending` listing; no identity or checkpoint format change):
  `pending` now hides rows whose answer is already queued and rows of `failed`, `cancelled` or
  `completed` runs, and the result adds `hidden`, the count it left out; the new `--all` lists every
  row. Each row gains `runStatus`, `delivery` (`{state: 'none' | 'queued', at, by}`, null for a poll
  or deadline wait) and `next` (a `resume` entry repeating the run's launch policy for a queued row
  of a suspended or failed run, otherwise empty). Running rows stay listed, so a `--wait-mode block`
  question is visible. `listPending` still returns every row, now typed `PendingListing`
  (`PendingOperation` plus `PendingRunState`, with `PendingDelivery`); `SuspendedRun.pending` is
  unchanged. `AnswerError` gains `issues` (new public type `AnswerIssue`: `{code, path, message}`),
  and `answer.invalid` carries it as `error.details.issues`, with `path: ['approved']` for a
  non-boolean `approved` and the synthetic codes `answer_not_json`, `question_schema_invalid`,
  `answer_author` and `answer_too_large` (path `[]`) for refusals with no schema location. Its
  message is now one line.
- Recovery hints by typed cause (behavior change in `recoveryHint` and failure messages; no identity
  or checkpoint format change): the saved `recoveryHint` now follows the failure's typed cause
  instead of always advertising `--resume --accept-code-change`. A missing grant suggests
  `--resume --grant <profile>`; a replay divergence names a value computed in the body (use
  `ctx.now` or `ctx.step`), `--fork-from` and `--resume --strict-replay`; a configuration or
  authoring failure keeps the re-finalize text when all recorded work is terminal and otherwise
  suggests fixing, then resuming; an effect failure or a cancellation gets a new plain-resume hint,
  which the CLI appends to `workflow.failed` messages. A run that recorded no step or map, and any
  dry-run, gets no hint, and the CLI no longer appends a run's saved hint to a refusal such as
  `run.incompatible`. `hasTerminalOutcomes`, and so check-resume's `refinalizable`, is false for a
  failed run with nothing recorded. `RootCause` (public type) gains an optional `effect`, the root
  step's call-site effect kind, so `WorkflowRunError` names it (for example `(claude)` or
  `(read-file)`) instead of `(unknown)` when the failing step has no record; older records still
  load. See the [ADR 0006 amendment](docs/decisions/0006-code-change-recovery.md).
- `errorKind` and `retryable` in failure output (additive; no identity or checkpoint format change):
  `rootCause` gains an optional `errorKind`, the root effect's classified kind, null for a body
  failure or interruption. Failure documents add `errorKind` and `retryable` to each `failedSteps[]`
  entry, and `error.details` is `{ errorKind, retryable }` for `workflow.failed` instead of null.
  `retryable` is true for `rate-limit`, `overloaded` and `timeout`, the set
  `retry.on: ['transient']` stands for. The compact run result's `rootCause`, the
  `inspect --summary` rootCause and its step rows carry the kind, and the text view prints
  `[<kind>]` and `Root cause (step, kind)`. Records written before this change still load, inspect
  and resume; summaries fall back to the root step's last attempt, and the stored record is not
  rewritten. `RootCause` (public type) gains the optional field.
- Failure kinds and a transient retry alias (behavior change for `retry` without `on`; no identity
  or checkpoint format change): `ErrorKind` gains `invalid-request` (HTTP 400/404/422, an unknown
  model or an invalid effort or option) and `overloaded` (HTTP 500/502/503/529). `retry.on` accepts
  `'transient'`, which stands for `rate-limit`, `overloaded` and `timeout`, in code, adapter
  definitions, run options, `--policy` rules and saved policies; it is a filter, never a saved kind.
  A `retry` with `on` omitted no longer retries `invalid-request` failures (it still retries
  `unknown`, `overloaded`, `process` and the other non-fatal kinds); list `invalid-request` to keep
  retrying it. `ProtocolFailure` gains an optional adapter-owned `kind`, and `HarnessError.kind`
  takes `HarnessErrorDetails.kind`, then `failure.kind`, then the HTTP status. The built-in Codex
  protocol layer classifies Codex's own `rate limit exceeded` terminal errors and rate-limit
  reconnect notices as `rate-limit` and `invalid_request_error` as `invalid-request`; Claude Code's
  `[claude-code:unrecognized_model]` stderr tag also gives `invalid-request`. The checked-in
  captures now record their kind, plus two synthetic Claude 500/529 captures. Old records still
  validate; records with the new kinds or the alias need this runtime. See the
  [ADR 0007 amendment](docs/decisions/0007-durable-failure-outcomes.md).
- `workflow events` and the `/quiet-choir:run` Claude plugin command (additive command and plugin
  file; no identity or storage change): `workflow events RUN [--follow]` prints a run's `--events`
  lines derived from its persisted record, without importing the workflow, through the same
  formatter as `--events` (one line shape, at most 512 bytes). It covers run lifecycle, phase and
  log entries, settled attempts (`step.completed`, `step.failed`, `step.settled`) and opened
  questions; fields the record cannot supply are omitted, and `ms` is the recorded duration. Lines
  are deduplicated by identity, so the 500-event cap neither repeats nor hides newer lines, though a
  very long run can evict phase and log payloads before a slow follower reads them. `--follow`
  starts at the current end (`--from-start` replays the record first), exits with the watch codes
  (0, 1, 75, 130, 3) and accepts the watch's `--interval`, `--timeout` (79) and `--wait-created`
  (66); `--after-execution N` waits for a later execution, for following a resume. `watchRun` gains
  an optional `done` predicate. The Claude plugin adds `commands/run.md`, which rehearses, launches
  with `run_in_background`, follows with Monitor and answers questions; its manifest description now
  names the command. `skills:check` validates `commands/*.md` (frontmatter, links, fences, no
  `$ARGUMENTS` in shell fences) and lets the two manifests differ in `description` only, and the
  skills smoke runs every command shell block. The Claude skill's answer loop now lists questions
  with `workflow pending`, because the watch snapshot has no `pending[]`. See
  [ADR 0038](docs/decisions/0038-code-free-event-follower.md).
- Compact event stream (additive flag; no identity or storage change): `--events FILE|-` on
  `workflow execute`, `start`, `resume`, `tick` and `answer --resume` appends one JSON line per
  `run.*`, `step.completed`, `step.failed`, `step.settled`, `wait.opened`, `phase` and `log` event,
  shaped `{t, run, ev, step, attempt, harness, ms, costUsd, phase, msg}` with absent fields omitted,
  `msg` truncated near 200 bytes and every line at most 512 bytes. Replay echoes are dropped, so a
  resume that appends to the same file adds only new transitions. The file is created owner-only and
  flushed per line, so `tail -F | grep --line-buffered` sees a line as soon as it is emitted; an
  open or write failure is one warning and never changes the outcome or exit code. The flag is not
  saved with the run. `--events -` writes the lines to stdout and moves workflow console output and
  the human result to stderr; this redirect happens only when the flag is used. `--events -` with
  `--json`, and `workflow start --events -`, are refused with `usage.flag` (exit 2). The Claude
  skill's background section becomes "Drive a run from Claude Code": `start --events` plus a bounded
  watch under `run_in_background`, a Monitor filter on the events file, and the answer loop on
  exit 75. See [ADR 0037](docs/decisions/0037-compact-event-stream.md).
- Bounded `inspect --watch` (additive flags; two new error codes; one small contract change):
  `--timeout DURATION` stops a watch whose run is still running that long after the first successful
  read, with the new code `watch.timeout` (exit 79), the last observed `status` (`running`) and
  `details.timeoutMs`; the run keeps running. `--wait-created DURATION`, measured from the start of
  the watch, retries a missing record until the first read and then fails with the new
  `watch.record_not_created` (exit 66, `status: null`, `details.waitCreatedMs`); a record that
  disappears after it was read is still `run.not_found` (exit 3). Both take `ms`/`s`/`m`/`h`
  durations and are opt-in, so existing watches behave as before. `--final` prints only the final
  snapshot, or only the error document. The public `CliErrorCode` type gains both codes. 79 is the
  first exit after the sysexits block; 66 is `EX_NOINPUT`. Contract change: with `--summary`,
  `inspect` error documents (including an interrupted watch's) carry the compact `summary` instead
  of the whole `run`. The `--watch` help and docs now list suspended (75), and the Claude skill
  shows a background launch with `run_in_background` and a bounded `--final` watch.
- `workflow start` (additive command; two new error codes): `workflow start FILE [execute flags]`
  launches `workflow execute` as a detached runner and returns once the run's record exists and is
  owned by that runner, with
  `{kind:"workflow.start.result", ok, exitCode, runId, stateDir, pid, status, log, result, next}`.
  It generates the run ID when `--run-id` is absent. The runner's result document and log are kept
  owner-only in `<stateDir>/<runId>/launch/<n>.result.json` and `<n>.log` (and `--input -` in
  `<n>.input.json`). A failure before the record exists returns the runner's error and exit code
  with `runId: null` and a new `launch` field (`{runId, pid, log, result, exitCode, signal}`); an
  existing run is refused with `run.exists` before launching. `--start-timeout` (default 60s) bounds
  the wait: start then stops the runner and fails with the new code `start.timeout` (exit 124); a
  runner that exits without a record or a readable document is the new `start.exited` (exit 70). The
  public `CliErrorCode` type gains both. The skill golden path shrinks to `cd`, `validate`, `start`
  and `inspect`. See [ADR 0036](docs/decisions/0036-detached-start.md). Fix: in development mode
  (`npm run cli:dev`) emitted commands now carry the detected `[node, tsx flags, bin/dev.js]`
  launcher instead of falling back to `quiet-choir`, because the detected launchers are now shared
  with the command modules that oclif loads as a second module instance.
- Sticky launch policy (one contract change; additive storage field, no identity or format change):
  each execution records `launch.policy` — the harness kind, each `--harness` fixture file by
  absolute path with its SHA-256, and the wait mode — and never any `--harness-config` value.
  Contract change: `resume`, `execute --resume`, `answer --resume` and `tick` without `--harness`
  now use the run's recorded harness kind and fixtures instead of `cli`, and without `--wait-mode`
  its recorded wait mode; explicit flags replace the recorded values. A recorded fixture that is
  gone fails with `usage.flag`; a changed one is used with a warning. `resumeCommand` and every
  `resume` entry of `next` end with `--harness fixture:<abs>`, `--harness <name>=fixture:<abs>` and
  `--wait-mode block` as recorded. New flags: `workflow tick --harness` (repeatable) and
  `answer --wait-mode`. Tick still suspends waits, now without changing a run's recorded mode. Runs
  recorded by older builds resume as before. New public type `LaunchPolicy`. See
  [ADR 0035](docs/decisions/0035-sticky-launch-policy.md).
- Runnable emitted commands (one contract break and one exit-code change; no identity or
  storage-format change): `resumeCommand`, `answerCommand` and the divergence fork command in
  `error.details.next` now start with the launcher of the invocation that produced them. An
  installed `quiet-choir` on PATH stays `quiet-choir`; the no-install
  `node "$QC_CHECKOUT/bin/run.js"` mode, npx and `node_modules/.bin` shims emit
  `[node, /abs/bin/run.js, "workflow", …]`, so the commands run from any directory without
  `quiet-choir` on PATH (argv[0] changes for those modes). Embedders keep `['quiet-choir']` unless
  they pass the new public `RunOptions.commandLauncher` or `listPending({commandLauncher})`
  (`CommandLauncher` and `ListPendingOptions` types). Commands are computed per invocation and never
  saved. Additive: every failure document has a top-level `next` array of `{why, argv}` follow-ups
  (empty when there is none): resume a failed run, resume with `--kill-orphans` after `run.orphans`,
  resume with `--accept-code-change` or fork after `run.incompatible`, inspect a `run.not_found`
  candidate; `inspect --json --summary` adds `next` for failed, stale and suspended runs; text
  inspect and human failures print `Next:` lines. `run.not_found` adds `details.candidates`
  (`{stateDir, cwd}`, at most 10): registered project roots, their legacy locations and the current
  directory's ancestors that hold the run, so `inspect RUN` from a project subdirectory names the
  exact `--state-dir`; state-directory resolution is unchanged. Exit change: `workflow resume RUN`
  (or `execute --resume --run-id` without FILE) whose stored entrypoint no longer exists is now
  `run.incompatible` (exit 3, `details.reason:"entrypoint_missing"`) instead of `usage.flag` (exit
  2). `npm run skills:check` rejects a skill shell fence line that starts with bare `quiet-choir`
  unless the fence is annotated `<!-- skills-check: installed-mode -->`.
- Inspect, list and validate output (two contract breaks; no identity or storage-format change):
  `workflow list --json` rows are now compact (`id`, `workflow`, `status`, `recordedStatus`,
  `counts`, `updatedAt`, `ownership`, `nextWakeAt`, `cwd`, `stateDir`, `warnings` and a `usage` of
  `attempts`, `costUsd`, `inputTokens`, `outputTokens`, `unknownTokenAttempts` and
  `unknownCostAttempts`), about 1 KB per run instead of every step; `--full` (with `--json`)
  restores whole run summaries. `workflow validate --json` and `workflow list-defs --json` omit
  every `harnesses[].options` JSON Schema, at every depth of `children`, which was about 8.5 KB of a
  12 KB document for the golden-path workflow; `--harness-schemas` (with `--json`) restores them.
  The definition registry cache is unchanged; the schemas are dropped when printing. Additive:
  `inspect --json --summary` (and watch snapshots) gain `output`, the workflow's output for a
  completed run and null otherwise, and `agents` (`total`, a `byRequest` roll-up by requested
  harness, model, effort and profile, and the last 50 calls as `recent`; the model is the requested
  one, never assumed effective). The public `UsageTotals` type gains `unknownTokenAttempts`, the
  attempts without an input or output count. Text changes: a completed command prints as one line
  (`completed ID  git status  2s`) without cwd or absolute argv, and `-v`, failed, running and
  waiting commands keep the two-line form; the summary lists agent calls (the last 20 completed ones
  unless `-v`); and the usage headline now says
  `(tokens complete; cost unreported for K/M attempts)` when only cost is missing,
  `(partial; N/M attempts without token usage)` when tokens are missing, instead of
  `attempts missing usage` for both.
- Run command results (contract break; no identity or storage-format change): `workflow execute`,
  `resume` and `answer --resume` print a bounded result with `--json` instead of the whole run
  record. Success is
  `{kind:"workflow.run.result", ok:true, exitCode:0, runId, stateDir, status, output, usage:{costUsd, attempts, undercounted}, counts, rootCause, warnings}`
  (`warnings` capped at 20 plus an overflow note). The suspension document (exit 75) and the failure
  document carry the same projection under a new `summary` key and no longer carry `run`; the
  suspension keeps `pending[].answerCommand` and `resumeCommand`. A new `--full` flag on the three
  commands restores the earlier documents with `run`, and success as `{...run, stateDir}` with no
  `kind` or `ok`. `answer --resume` success now includes `stateDir` (and is the same
  `{...run, stateDir}` under `--full`). The `answer.invalid` document drops from about 20 KB to
  about 1 KB. Scripts that read `steps`, `executions` or `run.*` from these commands must pass
  `--full` or use the envelope or `workflow inspect`. Unchanged: `execute --dry-run` documents, the
  `workflow.answer.result` success document of `answer` without `--resume`, human output, and the
  failure documents of every other command. The failure documents of `answer` without `--resume`
  (including `answer.invalid`) are compact unless `--full` is given. See ADR 0034.
- Capability manifests (behaviour change; no identity or storage-format change): checkpoints,
  `workflow validate --json` and the record `check-resume` prints no longer contain Claude
  `settings`, `mcpServers`, `agents` (descriptions and prompts), `systemPrompt`,
  `appendSystemPrompt` or Codex `config` values. Each is listed under the profile's new optional
  `redacted` member as `{ sha256, keys? }` (top-level names for objects, digest only for prompts),
  like `env` already was. Live calls, grant pins and step identity use the raw values, so existing
  pins and resumes are unaffected and a changed value is still detected. `extraArgs`, tools, plugins
  and other reviewable controls stay plaintext; never put secrets in `extraArgs`. Older checkpoints
  keep what they saved until the run next executes, which rewrites its manifest, and the definition
  registry cache is rebuilt once. New exported type `RedactedControl`. See ADR 0033.

- Worktree administration (behaviour change; no identity or storage-format change): Git
  `worktree add`, `list` and `remove` (and the interrupted-registration repair) are now serialized
  per repository across processes, not only within one process. Each command takes a new lock
  directory, `<common Git dir>/quiet-choir/worktree-admin.lock`, inside the repository's common Git
  directory, so `workflow clean`, live runs and runs from different linked checkouts or state
  directories no longer race on Git's worktree metadata. The lock reuses the run lock's crash-atomic
  protocol: a dead owner's lock is recovered automatically and a live owner is waited on until
  cancellation. An owner on another host, or one whose liveness or metadata cannot be verified,
  fails the attempt after about 30 s with the lock path to remove. Git commands run outside
  quiet-choir are not serialized. See ADR 0032.
- Child frames (behaviour change; no identity change): a successful completion now marks every child
  frame it never reached that is still `running`, `suspended`, `failed` or `cancelled` with the new
  terminal status `superseded`, like unvisited unfinished steps. `finishedAt` is the supersession
  time and an earlier `error` is kept (a frame without one gets a supersession note). Before, such a
  frame kept its stale `failed`/`cancelled` status, or was marked `cancelled` with "Root workflow
  completed without awaiting this child frame." although the body never invoked it. That
  cancellation now applies only to frames the completing execution invoked but did not await. A new
  `child.superseded` event follows `run.completed` for each retired frame, and `inspect` shows the
  status in the workflow tree. Skipped frames that hold a completed step, and skipped completed
  frames, still fail the run unchanged. Supersession happens last and is undone if the completion
  checkpoint fails. A resume that changes the identity of a failed, cancelled or superseded frame is
  still refused, and the message now says to keep the identity and resume with
  `--accept-code-change`. Storage stays format 7; an older build cannot read a record that contains
  a superseded frame.
- Fixture export (fix; no identity change): `workflow fixtures` now exports settled agent failures
  (`onError: 'return'`) as `error` rules, interleaved with the completed outputs in execution order,
  instead of dropping them, so replaying an exported run no longer fails with
  `No fixture matches step`. The text is the recorded message (never empty; a redundant
  `Step <id>: ` prefix is stripped, so export, replay and export again are stable). On replay the
  step settles with kind `unknown`; the original kind and attempt count are not preserved. Runs with
  no settled agent failures export exactly as before.
- Codex schemas (fix; earlier local error): `checkCodexSchema` has a new rule, `untyped`, for any
  schema node with no `type`, `anyOf`, `oneOf`, `allOf`, `$ref`, `const` or `enum`, which is what
  `z.unknown()`, `z.any()`, `z.never()` and the JSON Schema `true` produce. Codex rejects these
  (probed with codex-cli 0.157.1 as an object property and as a record value). Both
  `structuredOutput` modes now reject them before launch, for properties, array items, record values
  and the root, with the original schema path and a fix (give the value a concrete type, or request
  a `z.string()` and parse it locally), instead of failing inside Codex with an opaque exit code.
  Loose and `catchall` objects are unaffected (strict reports `open-object`; compat still closes
  them), and enum-only nodes such as `z.literal(['x', 1])` and `z.json()` are not flagged. Workflows
  that already failed at Codex now fail at plan time, including in dry runs. No identity change.
- Harness configuration (fix; resume refusal): every live CLI execution now records
  `harness.configDigest`, a SHA-256 of its resolved CLI harness configuration (binary paths, output
  limits, `scrubEnv` and `harnesses.<name>`), never the values, using the same canonical digest as
  environment summaries and step identities. `workflow resume`, `execute --resume`,
  `answer --resume` and `tick` compare the configuration they supply (an omitted `--harness-config`
  means the defaults) and refuse a mismatch with `run.incompatible` before changing the checkpoint,
  with `previousConfigDigest` and `requestedConfigDigest` in the details; tick reports the run as
  `incompatible`. So a tick no longer silently resumes a run started with custom binaries under the
  defaults. The new `--allow-harness-config-change` flag on execute, resume, answer and tick accepts
  the change; on tick it applies to every resumed run. `killGraceMs`, fixtures and the harness
  selection are not digested, a kind change stays governed by `--allow-harness-change`, and dry runs
  and embedders' own harnesses supply no digest (new optional `RunOptions.harnessConfigDigest` and
  `allowHarnessConfigChange`). Records without a digest stay resumable and adopt the next one.
  Additive and optional; no `formatVersion` bump.
- Identity gate (test and diagnostics; no identity change): `test/schema-identity.test.ts` pins the
  literal `schemaJson` encodings of a schema corpus, the built-in result schemas and the
  agent-result identity wrapper (new internal `agentResultIdentitySchema`, extracted from the
  runner), plus the `agentIdentity` digests that go through it, so a zod or tsx bump that would
  strand completed steps fails CI with a message pointing at ADR 0005, ADR 0006 and the durability
  reference. Run records now also list the installed `zod` and `tsx` versions in the informational
  `record.engine` (additive and optional, outside identity and `workflow.identity.engine`; no
  `formatVersion` bump), and a completed run resumed under other versions only refreshes that
  metadata. No digest moves.
- Guard identity (fix; identity change): `guardFile` baseline and restore steps are fingerprinted on
  a versioned guard identity (`guardFile/1`, path, `maxBytes`, and the baseline blob, mode and ref)
  instead of `process.execPath` and the inline guard program text, so a Node or quiet-choir upgrade
  no longer strands a resumed run. The real argv is still executed and recorded. A resumed run whose
  `guard/baseline` completed under an earlier build refuses once with `command, helper changed` and
  needs a new run. Other exec steps keep their digests; no `formatVersion` bump.
- Built-in step identity (fix; identity change): `ctx.now` and `decision.choose` steps are
  fingerprinted on an explicit version (`now/1`, `decision/1`) instead of the text of quiet-choir's
  own callback, so refactoring quiet-choir or changing the loader no longer strands a resumed run. A
  resumed run whose `ctx.now` step completed under an earlier build refuses once with
  `callback, version changed on a completed step`, and one whose `decision.choose` completed refuses
  once with `callback changed on a completed step`; either needs a new run or a fork
  (`--fork-from RUN --reuse matching --invalidate STEP`). Unfinished steps adopt the new identity.
  User `ctx.step` identities and all other digests are unchanged, and
  `test/builtin-identity.test.ts` pins the new digests. No `formatVersion` bump.
- Harness isolation (feature; the default is unchanged): Codex calls accept
  `instructions: 'native' | 'none'` (new `CodexOptions.instructions`). `'none'` runs the child
  against a private temporary `CODEX_HOME` holding only a 0600 copy of the real `auth.json` and adds
  `--config project_doc_max_bytes=0`, so neither the user's nor the project's `AGENTS.md`, user
  skills or memories reach the request (asserted in the isolation contract on codex-cli 0.157.1). A
  token refreshed during the call is written back to the real `auth.json` atomically under a lock in
  `os.tmpdir()`, only while the real file is unchanged; otherwise the later `last_refresh` wins and
  the call warns, naming paths and never contents. The private home is removed after success,
  failure and cancellation. `'none'` is rejected with `isolation: 'inherit'`, owns the
  `project_doc_max_bytes` config key, and is rejected for Claude. It is not a capability control, so
  call sites may set it under `strictProfiles`. `'none'` enters step identity; `'native'` and unset
  fingerprint as before, so existing runs keep their identities. Plans carry the new optional
  `CliArgumentPlan.codexHome: 'private'` (shown in dry-run call plans), Codex steps record the new
  optional `RequestSummary.instructions`, and `workflow inspect` shows `no native instructions`. The
  additive record field needs no `formatVersion` bump. The run's user-level instruction warning now
  ends with a hint to set `instructions: 'none'`. See ADR 0031.

- Harness isolation (behavior change, diagnostics only): restricted Codex still loads the user's
  `CODEX_HOME/AGENTS.md` (or `AGENTS.override.md`), the descriptions of `CODEX_HOME/skills`, and
  project `AGENTS.md`/`AGENTS.override.md` from the Git root down to `cwd`, while restricted Claude
  suppresses both. Codex `HarnessMetadata` now carries the new optional
  `HarnessMetadata.instructionSources` (new public type `InstructionSource`: `scope`, `kind`,
  absolute `path` and `sha256`, never contents), recorded in the run record on the first live Codex
  call of each run whatever its isolation mode. The run records one warning in `harnessWarnings`
  naming the user-level files, and a resume adds
  `codex instruction sources changed since this run last used it` when their digests differ. This is
  diagnostics: it never enters step identity, so no completed work is invalidated.
  `workflow doctor`'s inherited-defaults check no longer says restricted calls ignore user
  configuration; it states what restricted mode skips and still loads, names the user-level files it
  finds, and stays passing. `DoctorReport.codexInstructions` lists them. The additive record field
  needs no `formatVersion` bump. `docs/harness-isolation.md` and both skill copies now state the
  Codex instruction boundary, and the opt-in isolation contract records which canaries reach the
  request. The 0.157.1 rules are modelled for defaults only; inherit-mode config keys such as
  `project_doc_max_bytes` are not.

- Waits (feature; the default is unchanged): a poll may set
  `onError: { tolerate, classify?, retryAfterMs? }` to tolerate up to `tolerate` consecutive
  observation errors (rejections and `observeTimeoutMs` expiries) instead of failing the wait. A
  tolerated error counts as a check, keeps the note, and is recorded as the new optional
  `WaitRecord.lastError` (`{ message, consecutive, at }`), shown as `PendingWait.lastError` (null
  when absent) by `workflow pending` and its `--json`. A success clears it, the count persists
  across resumes, and the deadline still wins. Run cancellation, context-operation violations, wrong
  result shapes, terminal schema failures and note errors are never tolerated. `onError` is policy,
  not wait identity, so existing polls keep their identities. Observers now receive
  `PollContext.previous` (`note`, `checks`, `openedAt`, as persisted before the check), so debounce
  state survives suspend and tick. New public types: `PollContext`, `PollErrorPolicy`, `WaitError`.
  The additive `lastError` field needs no `formatVersion` bump, following `waitWarnings` and
  `interruptedBy`: an older build that rewrites the record drops it, losing only the diagnostic and
  resetting the consecutive count. The polling recipe tolerates a briefly missing status file and is
  now version `'3'`.

- Waits (behavior change): each poll observation now gets its own `signal`, which aborts when the
  run is cancelled or interrupted, when the wait deadline passes during the observation, and when
  the new `PollSource.observeTimeoutMs` elapses (a positive integer, default 60 s, never past a
  deadline still ahead). A deadline during an observation resolves the wait by `deadline` with the
  last note; an `observeTimeoutMs` expiry before the deadline fails the wait like a thrown observer,
  with an error naming `observeTimeoutMs`. An observation slower than 60 s, with more than 60 s left
  before the deadline or in an unbounded `ctx.wait`, used to succeed and now fails; raise
  `observeTimeoutMs` for it. The final check after a missed deadline is bounded the same way and
  resolves by `deadline` if it does not finish. An observer that ignores its aborted signal is
  abandoned after a 2 s grace, also when the run closes or is interrupted, so it no longer blocks
  interruption or lock release; the run records the warning in the new optional
  `RunRecord.waitWarnings`, which the completed result's `warnings` and `inspect` include.
  `observeTimeoutMs` is policy, not wait identity: it is not persisted and may change on resume.

- CLI: `--resume --accept-code-change` (on `execute` and `resume`) no longer destroys a run when the
  edit changed a completed step. It first replays the accepted body against a disposable copy of the
  record, with fixtures disabled and every unfinished local step, file effect, poll observer and
  command stubbed. If the copy meets a completed or settled-failed step whose identity changed, the
  command refuses with `run.incompatible` (exit 3) and leaves status, fingerprint, output,
  `codeChanges` and waiting questions unchanged. `error.details.divergent` is
  `[{ stepId, components }]` and `error.details.next` holds the argv
  `quiet-choir workflow execute FILE --fork-from RUN --reuse matching --invalidate STEP --run-id <NEW_RUN_ID> --state-dir DIR`,
  also named in the message. Other preflight outcomes let the resume proceed; the workflow body (not
  its unfinished callbacks) runs one extra time. `execute --dry-run --resume --accept-code-change`
  returns the same code and details. The plain-resume and check-resume messages point at that
  preview and, for a completed run, list `--fork-from` before `--accept-code-change`. See ADR 0006.

- API: new public, branded `StepIdentityChangedError` (`stepId`, `components`, `status`) is the
  cause of the `WorkflowRunError` for a replayed completed or settled-failed step whose identity
  changed; its message now names `--fork-from RUN --reuse matching --invalidate STEP` instead of
  "start a new run". Embedded `runWorkflow({ acceptCodeChange: true })` has no preflight.

- Rehearsal (behavior change): `--stub-steps` patterns and the `RunOptions.rehearsal.localStep` hook
  now also match `ctx.poll` wait IDs. A matched poll completes with a synthesized value, parsed by
  its schema, without calling its observer.

- CLI: `workflow unlock RUN [--state-dir DIR] [--force-remote] [--json]` clears an abandoned run
  lock without importing workflow code and returns
  `{kind:"workflow.unlock.result", ok, runId, stateDir, forceRemote, locks}`. It judges the primary
  lock and the legacy guard before removing anything, and refuses with exit 3: `run.locked` for a
  locally alive or unverifiable owner or recoverer, or a foreign host without `--force-remote`;
  `run.orphans` for an alive or unverifiable child record; `run.not_found` for a run with neither a
  lock nor a checkpoint. `--force-remote` asserts that the recorded host is this machine under an
  old name or is gone, and judges it by local observations. Metadata-less older-build locks,
  unreadable markers and dead recoverers' markers are removed with a warning. Removal uses the
  tombstone rename only and never signals a process; a run with no lock is a no-op. The three
  `run.locked` refusals (incomplete metadata, locked by PID on host, lock recovery in progress) keep
  their prefixes and now print the `quiet-choir workflow unlock RUN --state-dir DIR` command (with
  `--force-remote` for a foreign host), and the docs and skills no longer describe manual cleanup.
  `OrphanProcessesError` gains an optional third constructor argument, the lock owner
  `{ pid, host, state }` or null, added to `details.owner` and the message (additive). See ADR 0030.

- Runtime: run locks change hands by rename, so a crash at any step leaves a run that a plain resume
  or tick recovers. An acquire publishes a sibling directory that already holds a fsynced
  `owner.json`, so a lock never exists without complete ownership metadata, and an empty lock left
  by an older build's interrupted acquire is taken over. Release and dead-owner recovery rename the
  verified lock to a `.gone` tombstone, check its tokens and delete it, and the next owner sweeps
  stray tombstones and dead acquirers' `.tmp` directories. Recovery is claimed with an atomically
  linked `lock/recovery.json` (`{ pid, host, osStartTime, token }`) instead of a `recovery/`
  directory: a live, unknown or remote recoverer holds the lock ("lock recovery is in progress"),
  and the next acquire reclaims a dead recoverer's marker without stealing one that replaced it. An
  older build's `recovery/` directory is ignored. See ADR 0030.

- API and CLI: `RunOwnership` (from `inspectRunOwnership` and `workflow inspect --json`) has a new
  `locks` array listing the existing primary lock and legacy guard, each as
  `{ kind, path, owner, recovery, warning? }` (new exported type `RunLockView`), and text inspection
  prints one line per lock. The top-level `locked`, `owner`, `processes` and `warning` fields are
  unchanged. Tick now skips a run as `locked` while either lock's owner, or a recoverer, is alive,
  unknown or remote, and resumes a run whose recoverer crashed.

- Runtime and CLI (breaking): an external interruption is now a resumable suspension instead of
  `cancelled`. The new public, branded `RunInterruptedError` marks it: the CLI's first
  SIGINT/SIGTERM/SIGHUP aborts with `Workflow interrupted by <SIGNAL>.` and tick's `--timeout` with
  `Tick timeout reached.`, and embedders opt in by aborting `RunOptions.signal` with it. The run
  drains as before, then saves `suspended` with `nextWakeAt` = now and a new optional
  `interruptedBy { reason, at }` field (no `error` or `rootCause`), so the next tick resumes it
  without repeating completed steps. `execute`/`resume` still exit 130 with `workflow.interrupted`,
  and the rejection is still a `WorkflowRunError`. Tick reports such a resume as `suspended` with a
  `message` (`--run` exits 75). `inspect` shows the reason, and `inspect --watch` on an interrupted
  run now ends as suspended with exit 75 instead of 130. Unmarked aborts, workflow-scoped
  cancellation and explicit failures still save `cancelled` or `failed`. See ADR 0029.

- CLI: `workflow tick --claim-margin` (ms/s/m/h; default 10% of `--timeout`; `0ms` disables it; must
  be smaller than `--timeout`) stops tick from claiming new runs near its deadline. Ready runs seen
  inside the margin are left untouched and reported as skipped `deadline` (`--run` exits 75), and
  `--watch` ends when the margin starts. See docs/waits.md.

- CLI (breaking): `workflow tick` recovers crashed runs and `--json` reports only what the tick did
  (#197, #198). A `running` run whose owner is gone (no lock, or a dead or released owner) is
  resumed through ordinary lock recovery, and a due suspended run behind a lock left by a dead owner
  is resumed instead of skipped; a stale `running` run is recovered or skipped, never reported as
  `running`. The resumed count and the `completed`, `suspended`, `failed` and `incompatible` buckets
  are replaced by `resumed` entries (`{ runId, outcome, nextWakeAt?, message? }` for each run whose
  resume started), `skipped` entries (`{ runId, reason, message?, nextWakeAt? }`) and an `observed`
  count of already-terminal runs. The skip reasons are not due, no longer due, locked, orphans,
  crash-loop, deadline, incompatible and unreadable. `nextWakeAt` goes with not due, no longer due
  and deadline (see `--claim-margin`), and `message` with orphans, crash-loop, incompatible and
  unreadable. `locked` means a live, unknown or remote owner, or incomplete lock metadata. `orphans`
  means the owner is gone but a child process is alive or unverified; tick never kills it, and
  `--run` exits 75. `crash-loop` means 3 consecutive recoveries without a new completed step;
  `--run` exits 1 and `--watch` stops retrying it until an explicit `workflow resume`. Each run
  appears in at most one entry, so a not-due or incompatible run is no longer also listed as
  suspended. A cancelled resume is reported as `cancelled`, not failed. `--run` on a run that
  already failed or was cancelled exits 1, and on one that already completed exits 0. `--max-runs`
  counts only executed resumes. See docs/waits.md.

- Runtime: `RunRecord` has an optional `staleRecovery { count, completedSteps, at }` counter. Tick
  saves it durably under ownership before each stale recovery, and the runner removes it on a clean
  suspension or completion. `inspect` and `list` still derive `stale` without writing it.

- Runtime: under `workflow execute`, errors and evidence from workflow and custom-adapter code now
  behave as they do embedded. tsx gives that code its own copy of quiet-choir, so identity checks
  failed across the boundary: a custom adapter's `HarnessError` with HTTP 429 was recorded as
  `unknown` and never retried by `retry.on: ['rate-limit']`, a `ConfigurationError` was settled or
  retried instead of rejecting, `attachHarnessEvidence` data was lost, and `e instanceof ExecError`
  was false in workflow code. Every public error class is now branded with a `Symbol.for` name chain
  checked by `Symbol.hasInstance`, and evidence is a non-enumerable symbol property. A branded
  error's unknown `kind` is recorded as `unknown`. See ADR 0028.

- CLI: piped `--json` failure documents from `workflow execute`, `resume`, `answer --resume` and
  `configuration doctor` were cut off at the pipe buffer (64 KiB on macOS), because the CLI exited
  before stdout drained. The CLI now waits for its own output before exiting on a command failure,
  so these documents arrive whole. Exit codes are unchanged; see docs/cli-contract.md.

- Workflow Lab: `comparisons:check` now fails when any upstream `originals/*.js` file or batch
  `LICENSE` differs from its SHA-256 in `source-hashes.json`, or when an original has no entry or an
  entry has no file, in every registered batch. The site build uses the same check. Both
  `source-hashes.json` files now record the `LICENSE` hash. No runtime behavior changes; see
  comparisons/README.md.

- Workflow Lab: `comparisons:check` now fails when a batch's `apiSnapshot.sha256` differs from
  `src/workflow/runtime/model.ts` and rejects a hand-written `apiSnapshot.revision`. Squash merges
  orphan the commit a PR could pin, so the site build derives the revision (the newest commit
  reachable from HEAD whose model file has that hash) and shows it in the Target API block. No
  runtime behavior changes; see comparisons/README.md, "Regression and snapshot policy".

- Development and test infrastructure: run every `test/*smoke.mjs` in CI through
  `scripts/run-cli-smokes.mjs` in a separate CLI smokes job (eight smokes never ran there), in
  parallel with a private state directory each and a guard that fails when real quiet-choir state
  gains entries. CI gates coverage on the Node 24 leg only, `resume`, `pending` and `tick` have
  in-process exit-code tests, and the dependency pin policy (`@types/node`, the TypeScript aliases,
  the `vitest` group) is encoded in Dependabot and `test/package.test.ts`. No runtime behavior
  changes; see CONTRIBUTING.md.

- Development and test infrastructure: route every in-process fsync through one internal helper and
  run the unit suite with it disabled (about 80% of summed test time on APFS), then return the
  raised test timeouts to the default or a measured, commented value. Production still syncs and no
  runtime behavior changes; see CONTRIBUTING.md, "Test timeouts and storage sync".

- Development and test infrastructure: add an internal, opt-in `TypecheckProgramCache` that reuses
  unchanged files' parsing and semantic diagnostics between type checks (#173). The replay-loader,
  registry, doctor and typecheck suites share one per suite, so only their first engine compile is a
  full check, and their timeouts come down. The CLI passes no cache, so its type-check results and
  behavior are unchanged; see CONTRIBUTING.md, "Test timeouts and storage sync".

- Development and test infrastructure: add a per-test state directory fixture,
  `test/setup/state-dir.ts` (#174). Its `runs` scope passes the test's abort signal to `runWorkflow`
  and to forked children, then waits (up to 10 s) for them to settle before the directory is
  removed, so a timed-out test no longer turns into ENOTEMPTY failures. The journal suite uses it,
  and `test/state-dir-fixture.test.ts` forces timeouts to check it. No runtime behavior changes; see
  CONTRIBUTING.md, "Per-test state directories".

- Development and test infrastructure: add a per-test CLI capture fixture,
  `test/setup/cli-capture.ts` (#249). A timed-out `test/cli.test.ts` body kept running and
  re-pointed later tests' console spies and wrote `process.exitCode`, so under load one timeout
  became several empty-stdout failures. The fixture's `cli.run` captures each call's output and exit
  code on its own, refuses calls after its test ends, and drains the call in flight at teardown;
  `test/cli.test.ts` uses it and `test/cli-capture-fixture.test.ts` forces a timeout to check it. No
  runtime behavior changes; see CONTRIBUTING.md, "CLI command capture".

- Development and test infrastructure: shorten the Node 24 coverage CI leg (#286), which took 13m57s
  on `74bf584` (Vitest 819 s, `test/tick.test.ts` alone 527 s). The tick, durability-lint-loader,
  launch-policy, loader, rehearsal, github-waits, cancel, scriptable-errors and exec-fixtures suites
  and the GitHub rehearsal helper now share one program cache per file, which cut the local Node 24
  coverage run from 268 s to 134 s (tick from 226 s to 98 s) and the run without coverage from 96 s
  to 66 s. CI runs the coverage suite in three `vitest --shard` jobs that save blob reports, and a
  coverage-gate job merges them and enforces the unchanged thresholds. On the change's CI run the
  Node 24 coverage critical path fell from 13m57s to 4m43s, 22.13 from 7m25s to 5m49s and 26 from
  5m48s to 4m09s. The coverage slowdown comes from in-process TypeScript compiles under precise
  coverage; coverage-v8 never instruments spawned children. No runtime behavior changes; see
  CONTRIBUTING.md.

- Add Workflow Lab Batch 02: six idiomatic ports with domain schemas, named roles, code-owned
  commands/writes, approved isolated setup, recoverable mutation tests, inline lifecycle children
  and settled bug panels. Record paired fixture metrics and actual SIGKILL recovery; keep model
  quality and billing claims outside those measurements.
- Recover an interrupted Git worktree registration with an empty `commondir` only when both
  ownership links match a saved planned cache. Refuse different owners, preserve fresh retry
  directories and record a repair warning. The Workflow Lab SIGKILL matrix exposed this window.
- Remove all Batch 01 TypeScript relaxations, fix its shared option construction, and regress two
  inherited null/index crash paths. Make Batch 02 the active primitive acceptance suite and reader
  default, retaining Batch 01 as its checked baseline and preserving all upstream snapshots.

- Register package harnesses with typed `ctx.agent` clients, strict option schemas and capability
  gates. Requests now name `harness` and include direct attempt identity; agent records carry a
  registration revision. Preserve preceding built-in fingerprints and normalize old names on read.
  Add per-harness CLI configuration/fixtures, workflow-aware doctor and the public harness kit.
- Keep service integrations as helpers over ordinary effects. Add inspection metadata and local
  attempt usage reporting, with a transport-injected decision helper as the reference pattern.

- Add inline `ctx.workflow` frames with validated I/O, child identity checks, delegated profiles,
  configurable depth and inspectable usage trees. Child waits suspend the shared run; settled maps
  require declared children so their identities can be checked without rerunning committed mappers.
- Publish workflow descriptions, required input/output schemas and child declarations through
  validation. Add cached directory discovery and execution by registry name; imports remain trusted.

- Normalize native usage into explicit token categories and effective-model totals; preserve raw and
  custom measurements without changing the preceding agent fingerprint schema. Inspection exposes
  public `summarizeUsage` totals, unknown counts and interrupted attempts.
- Add sticky run-wide reported-cost and attempt gates. Refusals leave no agent record, drain
  admitted calls and latch failure; higher limits on resume preserve completed work. These are
  admission gates, not hard billing ceilings.

- Stream Claude/Codex output incrementally, save early native IDs, and expose `--progress` live
  activity. Keep capped private transcripts and failed response/validation evidence per attempt,
  with CLI-settable policy limits and retention. Add extensible result diagnostics and per-call
  Claude permission-denial policy. **Agent result fingerprints change once:** in-flight runs with
  older completed agent calls require a new run or fork invalidation. See
  [streaming and attempt evidence](docs/agent-streaming.md).

- Default agent configuration to `restricted`, with explicit inherited roles and independent Git
  `worktree` selection. Scrub host-session environment, support fingerprinted `env.set`/`env.unset`,
  and retain only names/digests in environment diagnostics. Existing agent fingerprints can become
  incompatible. See [harness isolation](docs/harness-isolation.md) for native boundaries and probes.

- Add runtime-owned Git worktree isolation for Claude and Codex calls, with a pinned base, fresh
  retry directories, and captured commit results. Shared `ctx.worktree` handles serialize effects
  and restore completed snapshots; `ctx.merge` integrates changes in input order with explicit
  conflict and target policies. Inspection and source-free `workflow clean` expose and remove owned
  caches and optional refs. See [worktree isolation](docs/worktrees.md).

- Add operator-privileged durable `ctx.exec`/`ctx.exec.json` through an injected process runner,
  bounded per-stream capture, exit diagnostics, and child idempotency metadata. Add canonical cwd,
  memoized `readFile`, atomic hash-receipt `writeFile`, and raw-Git-blob `guardFile` restoration
  after one journaled body. Commands are synthesized in dry-run; files remain real unless stubbed.
  See [command and file contracts](docs/command-effects.md).

- Add recorded `ctx.now`, one-record signal/poll/deadline waits, `sleepUntil`, and bounded `poll`.
  Long sleeps suspend after active work drains; `--wait-mode block` retains live waiting.
  `workflow tick` resumes due stored entrypoints under the normal lock, with bounded watch and
  best-effort notification hooks. Existing sleep records replay. See [waits](docs/waits.md).

- **Storage revision:** new runs use format 7, per-run directories, coalesced append-only journals,
  and project-specific XDG state outside the working tree by default. Preserve observable outcomes
  before promise settlement, compact by status/size, and recover torn tails under ownership.
  `RunStore` separates orchestration from owned persistence. Original format 1 and flat format 6
  migrate with retained backups and old-binary guards; formats 2–5 remain inspectable. See
  [local storage](docs/storage.md).
- `workflow execute --resume --run-id RUN` can omit FILE. Stored launch paths are used, different
  supplied entrypoints are refused before import, and state paths appear in text/JSON output.
  `workflow list --all` discovers registered projects without loading source. New state containers
  self-ignore under Git; answers live in each run's inbox with case-distinct bounded names.

- Add durable `ctx.ask`/`ctx.approve`, quiescent suspension, and an atomic lock-free answer inbox
  with early JSON Schema and authoritative Zod validation. Started sibling work finishes before
  suspension. `runWorkflow` now returns a completed/suspended union; narrow by `status` or use
  `assertCompleted`. CLI `pending`, `answer`, and stored-entrypoint `resume RUN` support exit 75.
  Bootstrap and SDLC ports keep human decisions in one run, preserving the approved plan and binding
  redo answers to their requesting stage. See [durable questions](docs/questions.md).

- Add twelve runnable, failure/resume-tested workflow patterns and a current traps table to both
  authoring skills. `skills:check` keeps their complete fences and rehearsal fixture identical to
  `examples/patterns/`; every workflow recipe is at most 30 lines.

- Reorganize both distributed skills around cross-project setup, background operation, inspection,
  recovery, shared agent controls, and embedding recipes. The Claude package compares native
  Workflow with the implemented runtime. `skills:check` validates manifests, links, intentional
  differences, and complete TypeScript examples; CI runs the documented recipes with fake harnesses.

- Add `ctx.claude.value` / `ctx.codex.value`: schema-inferred output or plain text, with the same
  durable identities/records as `object`/`text` and normal `onError` behavior. New agent completion
  events carry detached usage/session metadata; replay does not report spend again.
- Omit undefined object members at checkpoint boundaries, including saved input passed to the body.
  Undefined array elements/holes still fail with boundary, step, and JSON path. Export `JsonInput`
  for dependency objects; persisted `JsonValue` stays strict JSON.
- **Type checking change:** schemas alone infer callback output contracts through whole-callback
  `NoInfer`. Wider returns now fail to compile; zero-parameter literal callbacks may need
  `as const`. Built-in CLI defaults add `noUncheckedIndexedAccess`, without
  `exactOptionalPropertyTypes`. An unchanged in-flight resume can now fail typechecking before
  running; use explicit code-change recovery after fixing the source. Typecheck human/JSON output
  lists effective compiler options.

- Add CLI fixture selection, config JSON/@file, fixture export, and `--dry-run` with temporary
  checkpoints, resume previews, named local-step stubs, immediate durable sleeps, and call reports.
  Local callbacks still run for real. See [workflow rehearsal](docs/rehearsal.md).
- `HarnessRequest.call` now carries durable run/step/attempt/idempotency metadata outside effect
  fingerprints. Use `HarnessRequestInput` for pure `CliHarness.plan()`/direct adapter inputs. Export
  `FixtureHarness`, fixture types/parser, and deterministic schema sampling from the root.
- New records save harness provenance; changing kinds on resume/fork requires `allowHarnessChange` /
  `--allow-harness-change`, except from a harness-less (`none`) run. Unlabelled format-6 checkpoints
  remain resumable.
- Ship repository-only real-envelope fake CLIs and an opt-in, zero-cost `test:contract` capture job.

- Persist step/attempt timing, resolved request summaries, usage, stacks, and body executions.
  `ctx.phase` and `ctx.log` provide scoped, replay-marked observations without effect identities.
  Retain 500 event payloads plus compact replay counts. Debug events include time and run ID.
- `workflow inspect` now shows a dashboard; `--json --summary`, `--watch --interval`, and
  `workflow list --status` support monitoring without imports. Watch JSON is JSONL and exits
  0/1/130/3 for completed/failed/cancelled/stale. `-v` prints saved failure stacks.
- Observability introduced format 6; the storage revision above defines current migration support.
  Step semantic fingerprints are unchanged. Existing `attemptHistory` and cancellation status are
  extended rather than duplicated. Custom contexts must forward phase/log.
- `WorkflowRunError` now exposes `runId` and names the root step/kind in its message, preserving the
  original `cause`. Prompt previews and log data are persisted; treat checkpoints as sensitive. See
  [run observability](docs/observability.md).

- Workflow CLI failures now emit one JSON document with stable error codes, a generated/requested
  run ID, root effect, and the actual saved checkpoint. Typecheck supports `--json`; workflow stdout
  is redirected to stderr in JSON mode. Input accepts inline JSON, `@file`, and `-` for stdin.
- **Breaking:** exit 1 now means a saved workflow failure. Usage, run refusals, and loading errors
  use 2, 3, and 4; storage failures use 74; interrupts use 130. Exit 75 means durable suspension.
  Check-resume incompatibility now uses exit 3 with its comparison in `error.details`.
- **Breaking:** successfully saved failed/cancelled runs reject with `WorkflowRunError`. Match the
  original error class through `.cause`; `.run` and `.stepId` carry saved context. Existing
  checkpoint aggregates retain the original primary cause. Refusals and input-schema errors now use
  `RunRefusedError` and `WorkflowInputError`. `readRun` still exposes ENOENT for missing files.
- Export `CliErrorCode`, `WorkflowRunError`, `RunRefusedError`, `WorkflowInputError`, and
  `isValidRunId`. Invalid CLI run IDs are rejected before any workflow import.

- Harness calls settle after bounded output draining and reap owned groups on every exit. Cleanup
  grace defaults to 3000ms, settable with `--kill-grace-ms`. SIGINT/SIGTERM/SIGHUP first drain; a
  second signal synchronously kills tracked groups and exits 130.
- Durable child ownership prevents abandoned-lock recovery beside live agents. Inspection reports
  owner/process liveness; `--resume --kill-orphans` stops only identity-confirmed groups. Refusals
  use exit 3 (`run.orphans`). See [process lifecycle](docs/process-lifecycle.md) for remaining gaps.
- **Harness port migration:** `invoke` and optional `metadata` now receive `HarnessInvocation` with
  `signal`, run/step/attempt IDs and `trackProcess`, replacing the bare signal parameter. Registry
  persistence failures use `CheckpointError.operation: 'process'`; they cannot retry or become
  settled workflow data. This migration originally retained format 5; the observability epoch above
  now requires format 6.

- Live agents now share a run-wide concurrency cap, defaulting to min(8, max(1, available CPUs -
  2)). Configure total/provider limits through RunOptions or CLI flags, or share a limiter across
  runs. Queueing is cancellable, visible through admission events, and outside per-call deadlines.
  See [agent concurrency](docs/agent-concurrency.md).

- Both harnesses accept shared effort and typed native controls, private role/config files,
  content-snapshotted images and fingerprinted, denylisted args/env/config. Capability controls
  compose with profiles and grants. See [harness controls](docs/harness-controls.md).
- `configuration doctor` now probes native CLI contracts without inference. Runs record CLI versions
  and warn on resumed version changes. The Workflow Lab preserves all 68 original effort settings
  and checks effort alongside prompts and outputs.

- Workflow agent defaults, named profiles, capability manifests, launch grants and sticky
  `--profile` limit overrides are available. See
  [agent profiles](docs/roster.md#requiregrants-launch-grants-and-pins).
- **Privilege change:** Claude `tools` now implies `allowedTools` when omitted. Existing calls that
  expose Edit/Write/Bash may now execute those tools without interactive approval. Workflow runs
  require write/exec grants and default to strict declared profiles. Direct `CliHarness` callers own
  authorization. Explicit allowed rules can narrow the exposed set.
- **Migration:** raw call-site tools/allowedTools/sandbox now require `strictProfiles: false`, plus
  class/all grants for elevated calls. Prefer a declared role. The text preset is now 10 Claude
  turns, $0.50 per call and a five-minute deadline; readonly/edit have larger limits. Custom
  harnesses receive resolved profile options and must enforce them.
- Default empty tool gates and read-only sandbox use canonical omitted identity components. Legacy
  implicit calls retain their format-5 semantic fingerprints; old explicitly spelled default
  components can require a new run/fork. Completed semantic checks are never bypassed.
