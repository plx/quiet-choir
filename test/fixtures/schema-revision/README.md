# Record schema revision fixtures

`pre-revision-checkpoint.json` was generated with the source runtime (through `tsx`) at origin/main
`91a6d2f` (extracted with `git archive 91a6d2f src`), before run records carried a `schemaRevision`
(#167). It pins how a record written by a build without the field reads and resumes.

The generator ran this embedded definition with `runWorkflow`, state in a temporary directory, run
ID `pre-revision`, canonical cwd `/` and the fixed opaque source fingerprint `schema-revision`:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.now('prepare');
    throw new Error('fixture tail');
  },
});
```

The run holds one completed local effect (`ctx.now('prepare')`) followed by a workflow-body failure
(`fixture tail`), so a resume with a body that no longer throws completes it without invoking
anything. `ctx.now` has a versioned identity (`now/1`) with no callback text, so the resume does not
depend on how a test transformer prints a callback. The journal was empty after the failure
compacted the snapshot, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...`
and the file was formatted with Prettier; nothing else was edited. The read-view digest pinned in
`test/record-schema-revision.test.ts` was computed on the same unmodified main from this scrubbed,
formatted file.

`revision-one-checkpoint.json` was generated the same way at origin/main `33b6eac`, before the
`--max-window-utilization` gate (#168) changed the nested `runBudget` and `budgetStop` shapes in
revision 2. Its run ID is `revision-one`, and it ran this definition with `maxRunAgentAttempts: 0`
and a harness that throws if invoked, so it carries `schemaRevision: 1`, a two-cap `runBudget` and a
`maxRunAgentAttempts` `budgetStop` on step `call`:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.now('prepare');
    await ctx.claude.text('call', { prompt: 'x' });
    return null;
  },
});
```

Stack paths are scrubbed to `/fixture/...` and the file was formatted with Prettier; its read-view
digest in `test/record-schema-revision.test.ts` was computed on the same unmodified main from this
file. No harness was invoked.

`revision-two-checkpoint.json` was generated the same way at origin/main `9d054b4`, before settled
child frames (#170) added the nested `onError` and `settled` fields to `children` in revision 3. Its
run ID is `revision-two`, and it ran this definition, so it carries `schemaRevision: 2`, one
completed declared child frame `child` owning the completed `child/stamp` effect, and a
workflow-body failure after the frame:

```ts
const child = defineWorkflow({
  name: 'stamp-child',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.now('stamp');
    return null;
  },
});
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  children: [child],
  async run(ctx) {
    await ctx.workflow('child', child, null);
    throw new Error('fixture tail');
  },
});
```

The journal was empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...`
and the file was formatted with Prettier; its read-view digest in
`test/record-schema-revision.test.ts` was computed on the same unmodified main from this file.

`revision-three-checkpoint.json` was generated the same way at origin/main `4c3ebf5`, before bounded
call-site Claude directories (#171) added the nested `claude.addDirRoots` profile field to
`capabilities` and the optional `addDirs` field to attempt request summaries in revision 4. Its run
ID is `revision-three`, and it ran this definition with the launch policy `[{ transcripts: 'off' }]`
(so no transcript path enters the record) and a stub harness whose `invoke` returns
`{ text: 'ok', sessionId: null }`. It carries `schemaRevision: 3`, a declared `reader` profile with
a static `claude.addDirs`, one completed Claude call `read` with its request summary and identity,
and a workflow-body failure after it:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  profiles: { reader: { extends: 'readonly', claude: { addDirs: ['docs'] } } },
  async run(ctx) {
    await ctx.claude.text('read', { prompt: 'x', profile: 'reader' });
    throw new Error('fixture tail');
  },
});
```

The journal was empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...`
and the file was formatted with Prettier; its read-view digest in
`test/record-schema-revision.test.ts` was computed on the same unmodified main from this file. The
same main also produced the golden `profileGrantDigest` values pinned in
`test/capability-manifest.test.ts`, which computes them through `defaults` on the text role.

`revision-four-checkpoint.json` was generated the same way at origin/main `7fa2348`, before
tolerated poll errors (#223) added the event type `wait.tolerated` to the nested `events` shape in
revision 5. Its run ID is `revision-four`, and it ran this definition (`pollIdentityKey` from
`src/workflow/runtime/poll-identity.ts`, so the wait's identity does not depend on how a test
transformer prints the observer), so it carries `schemaRevision: 4`, `phase` and `log` events, and a
suspended poll wait `ready` whose first check failed and was tolerated (`lastError` with
`consecutive: 1`, no `wait.tolerated` event):

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.unknown(),
  async run(ctx) {
    ctx.phase('watch');
    ctx.log('waiting', { n: 1 });
    return ctx.wait('ready', {
      poll: {
        input: null,
        schema: z.literal('ok'),
        every: 60_000,
        onError: { tolerate: 3 },
        observe: () => Promise.reject(new Error('HTTP 502: Bad Gateway')),
        [pollIdentityKey]: { helper: 'schema-revision', version: 1 },
      },
    });
  },
});
```

The run suspended with an empty journal, so only `run.json` is checked in; it has no stack paths,
and the file was formatted with Prettier. Its read-view digest in
`test/record-schema-revision.test.ts` was computed on the same unmodified main from this file. The
resume tests pin a clock after the saved `nextCheckAt`.

`revision-five-checkpoint.json` was generated the same way at origin/main `6a05a54`, before per-cwd
project instruction detection (#226) added the top-level `projectInstructions` field in revision 6.
Its run ID is `revision-five`, and it ran this definition with the launch policy
`[{ transcripts: 'off' }]` and a custom harness whose `metadata` returns binary `codex`, version
`0.157.1` and two `instructionSources` (a user entry `/home/fixture/.codex/AGENTS.md` with digest
`a` repeated 64 times and a project entry `/AGENTS.md` with digest `b` repeated 64 times, as builds
before revision 6 recorded them), and whose `invoke` returns `{ text: 'ok', sessionId: null }` for
step `read` and rejects with `fixture call failed` for step `write`:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.codex.text('read', { prompt: 'x' });
    await ctx.codex.text('write', { prompt: 'y' });
    return null;
  },
});
```

It carries `schemaRevision: 5`, the `harnesses.codex` entry with both sources, one completed Codex
call `read` and the failed call `write`, so a resume replays `read` and runs `write` again. The
journal was empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...` and
the file was formatted with Prettier; its read-view digest in `test/record-schema-revision.test.ts`
was computed on the same unmodified main from this file.

`revision-six-checkpoint.json` was generated the same way at origin/main `2c6be06`, before
repository skill and Claude instruction detection (#227) added the instruction source kind
`claude-md` to the nested `harnesses` and `projectInstructions` shapes in revision 7. Its run ID is
`revision-six`, and it ran the revision-five definition above with the launch policy
`[{ transcripts: 'off' }]` and a custom harness whose `projectInstructions` returns two project
sources (`/AGENTS.md`, kind `agents`, digest `b` repeated 64 times, and
`/.agents/skills/review/SKILL.md`, kind `skill`, digest `d` repeated 64 times), and whose `invoke`
returns `{ text: 'ok', sessionId: null }` for step `read` and rejects with `fixture call failed` for
step `write`. It carries `schemaRevision: 6`, a `projectInstructions` entry for harness `codex` and
cwd `/` with both sources, one completed Codex call `read` and the failed call `write`. The journal
was empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...` and the file
was formatted with Prettier; its read-view digest in `test/record-schema-revision.test.ts` was
computed on the same unmodified main from this file.

`revision-seven-checkpoint.json` was generated the same way at origin/main `61fb951`, before child
frame redefinition (#240) added the nested `redefinitions` history to `children` in revision 8. Its
run ID is `revision-seven`, and it ran this definition, so it carries `schemaRevision: 7`, one
completed local effect `prepare` and one failed declared child frame `kid` (`kid@1`, no effects)
that failed the run:

```ts
const child = defineWorkflow({
  name: 'kid',
  version: '1',
  input: z.null(),
  output: z.null(),
  run: () => Promise.reject<null>(new Error('fixture tail')),
});
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  children: [child],
  async run(ctx) {
    await ctx.now('prepare');
    await ctx.workflow('kid', child, null);
    return null;
  },
});
```

The journal was empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...`
and the file was formatted with Prettier; its read-view digest in
`test/record-schema-revision.test.ts` was computed on the same unmodified main from this file.

`revision-eight-checkpoint.json` was generated the same way at origin/main `b707169`, before
registered harness `sensitiveOptions` (#247) added the nested `redacted.harnesses` profile field to
`capabilities` in revision 9. Its run ID is `revision-eight`, and it ran this definition with the
launch policy `[{ transcripts: 'off' }]` and `adapters: { vault }`, whose `invoke` returns
`{ text: 'ok', sessionId: null }`:

```ts
const vault = defineHarness({
  name: 'vault',
  revision: 1,
  options: z.object({ prompt: z.string(), token: z.string().optional() }),
  capabilities: { structuredOutput: 'none' },
  access: () => 'none',
});
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  harnesses: [vault],
  profiles: { keeper: { harnesses: { vault: { token: 'fixture-token' } } } },
  async run(ctx) {
    await ctx.agent('vault').text('read', { prompt: 'x', profile: 'keeper' });
    throw new Error('fixture tail');
  },
});
```

It carries `schemaRevision: 8`, the plaintext `token` under
`capabilities.profiles.keeper.harnesses`, one completed `vault` call `read` and a workflow-body
failure after it; `fixture-token` appears nowhere else in the record. The journal was empty, so only
`run.json` is checked in. Stack paths are scrubbed to `/fixture/...` and the file was formatted with
Prettier; its read-view digest in `test/record-schema-revision.test.ts` was computed on the same
unmodified main from this file.

`revision-nine-checkpoint.json` was generated the same way at origin/main `8acf024`, before
cause-aware next entries (#284) added the top-level `recoveryCause` in revision 10. Its run ID is
`revision-nine`, and it ran this definition with the launch policy `[{ transcripts: 'off' }]` and a
harness whose `invoke` throws if called:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.now('prepare');
    await ctx.claude.text('edit', { prompt: 'x', profile: 'edit' });
    return null;
  },
});
```

It carries `schemaRevision: 9`, one completed local effect `prepare`, a grant failure on `edit` (the
built-in `edit` profile requires a write grant, so no harness was invoked) and the grant
`recoveryHint`, but no `recoveryCause`. The journal was empty, so only `run.json` is checked in.
Stack paths are scrubbed to `/fixture/...` and the file was formatted with Prettier; its read-view
digest in `test/record-schema-revision.test.ts` was computed on the same unmodified main from this
file.

`revision-ten-checkpoint.json` was generated the same way at origin/main `7d02b96`, before
owner-side inbox rejections (#289) added the nested optional `issues` list to `question.rejections`
in revision 11. Its run ID is `revision-ten`, and it ran this definition, then delivered the answer
`3` with `writeAnswer` (`by: 'agent:fixture'`; the writer's JSON Schema check cannot see the
refinement) and resumed once so the owner quarantined the delivery:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.number(),
  run: (ctx) =>
    ctx.ask('even', {
      prompt: 'Even number?',
      schema: z.number().refine((n) => n % 2 === 0, 'Must be even'),
    }),
});
```

It carries `schemaRevision: 10` and a suspended `ask` `even` with one plain-text rejection
(`{ at, error, file }`, the multi-line Zod JSON message, no `issues`). The journal was empty, so
only `run.json` is checked in. It has no stack paths, and the file was formatted with Prettier; its
read-view digest in `test/record-schema-revision.test.ts` was computed on the same unmodified main
from this file. No harness or inference was used.

`revision-eleven-checkpoint.json` was generated the same way at origin/main `943006c`, before
precise healed-divergence detection (#300) added the nested step field `failureHistory` to `steps`
in revision 12. Its run ID is `revision-eleven`, and it ran this definition twice with the launch
policy `[{ transcripts: 'off' }]`:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await Promise.all([
      ctx.codex.text('impl', { prompt: 'impl' }),
      ctx.codex.text('followups', { prompt: 'followups' }),
    ]);
    await ctx.codex.text('ship', { prompt: 'ship' });
    return null;
  },
});
```

The first run used a custom harness whose `invoke` rejects with `fixture call failed`, so both calls
failed. The second run resumed it with a custom harness whose `invoke` returns
`{ text: 'ok', sessionId: null }` for step `followups` and, for step `impl`, waits until the
`step.completed` event of `followups` and then rejects with `fixture call failed`. It carries
`schemaRevision: 11`, the completed call `followups` relaunched in the second run, and the failed
call `impl` whose `failureStamp` is still the first run's failure (stamp 1) although it failed again
(stamp 4), with no `failureHistory`; `followups` launched at stamp 2, in the same tick as the second
`impl` launch. Codex calls keep callback text out of every fingerprint. The journal was empty, so
only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...` and the file was formatted
with Prettier; its read-view digest in `test/record-schema-revision.test.ts` was computed on the
same unmodified main from this file. No inference was used.

`revision-twelve-checkpoint.json` was generated the same way at origin/main `b3ff960`, before
removed named-map keys in fork reuse (#302) added the nested step field `mapItems` to `steps` in
revision 13. Its run ID is `revision-twelve`, and it ran this definition once:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.map('review', ['a', 'gone', 'b'], { concurrency: 1, key: (key) => key }, () =>
      ctx.now('stamp'),
    );
    throw new Error('fixture tail');
  },
});
```

It carries `schemaRevision: 12`, three completed `ctx.now` effects `review/a/stamp`,
`review/gone/stamp` and `review/b/stamp`, launched in that order, without `mapItems`, and a
workflow-body failure after the map. The journal was empty, so only `run.json` is checked in. Stack
paths are scrubbed to `/fixture/...` and the file was formatted with Prettier; its read-view digest
in `test/record-schema-revision.test.ts` was computed on the same unmodified main from this file. No
harness was invoked.

`revision-thirteen-checkpoint.json` was generated the same way at origin/main `ac17712`, before the
configuration error kind (#311) widened the nested `rootCause.errorKind` and step attempt
`errorKind` shapes in revision 14. Its run ID is `revision-thirteen`, and it ran this definition
once, with no grants and a custom harness whose `invoke` throws if called:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.now('prepare');
    await ctx.claude.text('edit', { prompt: 'x', profile: 'edit' });
    return null;
  },
});
```

It carries `schemaRevision: 13`, the completed `ctx.now` effect `prepare`, no record for `edit`, and
the grant refusal raised before that call's attempt as the root cause, with `errorKind: 'unknown'`,
`effect: 'claude'` and a `grant` recovery cause. The journal was empty, so only `run.json` is
checked in. Stack paths are scrubbed to `/fixture/...` and the file was formatted with Prettier; its
read-view digest in `test/record-schema-revision.test.ts` was computed on the same unmodified main
from this file. No harness was invoked.

`revision-fourteen-checkpoint.json` was generated the same way at origin/main `d84b659`, before
exported inner commands (#317) added the nested step field `innerCommands` to `steps` in
revision 15. Its run ID is `revision-fourteen`, and it ran this definition once, with an
`execRunner` whose `run` resolves
`{ code: 0, signal: null, stdout: 'ok\n', stderr: '', truncated: false }` (so no process was
spawned):

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.now('prepare');
    await ctx.step('probe', {
      input: null,
      schema: z.null(),
      run: async (context) => {
        await context.exec(['fixture-tool', 'status']);
        throw new Error('fixture tail');
      },
    });
    return null;
  },
});
```

It carries `schemaRevision: 14`, the completed `ctx.now` effect `prepare` and the failed step
`probe`, whose callback ran one inner command before it threw, with no `innerCommands`. A resume
reruns `probe`, which is unfinished and may be redefined. The journal was empty, so only `run.json`
is checked in. Stack paths are scrubbed to `/fixture/...` and the file was formatted with Prettier;
its read-view digest in `test/record-schema-revision.test.ts` was computed on the same unmodified
main from this file.

`revision-fifteen-checkpoint.json` was generated the same way at origin/main `5e1b8c0`, before the
opt-in exec environment scrub (#337) added the optional nested `scrubEnv` field to the exec summary
in `steps[].exec`, attempt history entries and command-poll wait requests in revision 16. Its run ID
is `revision-fifteen`, and it ran this definition once, with an `execRunner` whose `run` resolves
`{ code: 0, signal: null, stdout: 'ok\n', stderr: '', truncated: false, durationMs: 0 }` (so no
process was spawned):

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.now('prepare');
    await ctx.exec('probe', ['fixture-tool', 'status']);
    throw new Error('fixture tail');
  },
});
```

It carries `schemaRevision: 15`, the completed `ctx.now` effect `prepare`, the completed `ctx.exec`
effect `probe` with its exec summary and no `scrubEnv`, and a workflow-body failure after it, so a
resume with a body that no longer throws replays `probe` without a process runner. The journal was
empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...` and the file was
formatted with Prettier; its read-view digest in `test/record-schema-revision.test.ts` was computed
on the same unmodified main from this file.

`revision-sixteen-checkpoint.json` was generated the same way at origin/main `03ba2b5`, before the
random per-run generation (#371) added the top-level `generation` field in revision 17. Its run ID
is `revision-sixteen`, and it ran this definition once:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.boolean(),
  run: (ctx) => ctx.ask('gate', { prompt: 'Ship?', schema: z.boolean() }),
});
```

It carries `schemaRevision: 16`, no `generation`, and a suspended `ask` `gate` waiting for an
answer, so a delivery written to it binds to the run's `createdAt`. The journal was empty, so only
`run.json` is checked in. It has no stack paths, and the file was formatted with Prettier; its
read-view digest in `test/record-schema-revision.test.ts` was computed on the same unmodified main
from this file. No harness was invoked.

`revision-seventeen-checkpoint.json` was generated the same way at origin/main `ecebb3e`, before
opt-in grants (#577) added the top-level `requireGrants` field in revision 18 and stopped requiring
grants unless a run or its definition opts in. Its run ID is `revision-seventeen`, and it ran this
definition once with `grants: ['fixer']`:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  profiles: { fixer: { extends: 'edit' } },
  async run(ctx) {
    await ctx.now('prepare');
    throw new Error('fixture tail');
  },
});
```

It carries `schemaRevision: 17`, no `requireGrants`, the saved grant `fixer` with its pin in
`grantedProfiles`, a manifest whose `requiredGrants` lists `fixer`, the completed `ctx.now` effect
`prepare` and a workflow-body failure after it. The journal was empty, so only `run.json` is checked
in. Stack paths are scrubbed to `/fixture/...` and the file was formatted with Prettier; its
read-view digest in `test/record-schema-revision.test.ts` was computed on the same unmodified main
from this file. No harness was invoked.

`revision-eighteen-checkpoint.json` was generated the same way at origin/main `643f510`, before
roster entries (#579) added the optional nested `harness` pin to resolved profiles in `capabilities`
in revision 19. Its run ID is `revision-eighteen`, and it ran this definition once:

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  profiles: { scout: { extends: 'readonly' } },
  async run(ctx) {
    await ctx.now('prepare');
    throw new Error('fixture tail');
  },
});
```

It carries `schemaRevision: 18`, a manifest whose profiles (built-ins and `scout`) have no
`harness`, the completed `ctx.now` effect `prepare` and a workflow-body failure after it. The
journal was empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...` and
the file was formatted with Prettier; its read-view digest in `test/record-schema-revision.test.ts`
was computed on the same unmodified main from this file. No harness was invoked.

`revision-nineteen-checkpoint.json` was generated the same way at origin/main `85eb381`, before
prompt template fingerprinting (#582) added the optional nested `promptTemplate` to the request
summary in `steps[].request` and attempt history entries in revision 20. Its run ID is
`revision-nineteen`, and it ran this definition once, with a custom harness whose `invoke` resolves
`{ text: 'ok', sessionId: null }` (so no harness process was spawned):

```ts
defineWorkflow({
  name: 'schema-revision',
  version: '1',
  input: z.null(),
  output: z.null(),
  async run(ctx) {
    await ctx.now('prepare');
    await ctx.claude.text('review', { prompt: 'Review the change.' });
    throw new Error('fixture tail');
  },
});
```

It carries `schemaRevision: 19`, the completed `ctx.now` effect `prepare`, the completed agent step
`review` whose step and attempt request summaries have no `promptTemplate`, and a workflow-body
failure after it, so a resume with a body that no longer throws replays `review` without invoking a
harness. The journal was empty and the empty attempt transcript is not checked in, so only
`run.json` is. Stack and transcript paths are scrubbed to `/fixture/...` and the file was formatted
with Prettier; its read-view digest in `test/record-schema-revision.test.ts` was computed on the
same unmodified main from this file. No inference was used.

`revision-twenty-checkpoint.json` was generated the same way at origin/main `a3a9d6b`, before
package-aware loading (#584) added the optional nested `package` to `launch` in revision 21. Its run
ID is `revision-twenty`, and it ran the pre-revision definition above (`ctx.now('prepare')`, then
`throw new Error('fixture tail')`) once with this `RunOptions.launch`, so the record carries a
launch (no fixture before it did):

```ts
{
  entrypoint: '/fixture/workflows/main.ts',
  tsconfig: null,
  sources: { '/fixture/workflows/main.ts': 'a'.repeat(64) },
  policy: { harness: { kind: 'cli' }, waitMode: 'suspend' },
}
```

It carries `schemaRevision: 20`, a `launch` without `package`, the completed `ctx.now` effect
`prepare` and a workflow-body failure after it, so a resume with a body that no longer throws
completes without invoking anything. The journal was empty, so only `run.json` is checked in. Stack
paths are scrubbed to `/fixture/...` and the file was formatted with Prettier; its read-view digest
in `test/record-schema-revision.test.ts` was computed on the same unmodified main from this file. No
harness was invoked.

`revision-twenty-one-checkpoint.json` was generated the same way at origin/main `a67092f`, before
failure origins (#831) added the optional nested `failureOrigin` to attempt history entries in
revision 22. Its run ID is `revision-twenty-one`, and it is the one fixture whose run completed,
because fixture export needs a completed run. It ran the definition that the `revision-twenty-one`
tests in `test/record-schema-revision.test.ts` still run (`failingSteps` there), once, with an
`execRunner` that answers from a table, so no process was spawned and no decision provider was
contacted.

It carries `schemaRevision: 21`, the completed `ctx.now` effect `prepare` and ten failed or settled
steps, none with a `failureOrigin`. Together they reach the three message rules that export applies
to such a record and the `ConfigurationError` stack heading:

- `refused` (absorbed): a decision whose transport factory threw, so a `ConfigurationError`.
- `sdk` (absorbed): a decision whose transport rejected with another library's error class, also
  named `ConfigurationError`, so its stack starts with the same text.
- `plain` (settled): a decision whose transport rejected with an ordinary `Error`.
- `rejected` (settled after two attempts) and `absorbed`: exit codes 4 and 2 outside `okExitCodes`.
- `no-json` (settled): an accepted exit code 1 without JSON on stdout.
- `malformed` and `mismatch` (settled): exit 0 with stdout that is not JSON, or does not match the
  schema.
- `spawn` (settled): a runner that rejected with a spawn error.
- `lookalike` (absorbed): a runner that rejected with its own `ExecError`, whose message has the
  text of an exit failure.

The fixture does not reach the rest of those rules: the `GrantRequiredError` heading, the last
attempt's stack for a step without one, and the conditions beside the messages.
`test/decision-fixtures.test.ts` and `test/exec-fixtures.test.ts` cover them by removing the origin
from new records.

The journal was empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...`
and the file was formatted with Prettier; nothing else was edited. Its read-view digest and the
fixture file it exports, both pinned in `test/record-schema-revision.test.ts`, were computed on the
same unmodified main from this file.

`revision-twenty-two-checkpoint.json` was generated the same way at origin/main `8858350`, before
command failures gained `started`, `stdoutHead` and `stderrHead`, their settled form `truncated` and
`durationMs`, inner command errors `started`, and exec summaries `passEnv` (#760, #761, #762, #792)
in revision 23. Its run ID is `revision-twenty-two`, and its run completed, because fixture export
needs a completed run. It ran the definition that the `revision-twenty-two` tests in
`test/record-schema-revision.test.ts` still run (`failingCommands` there), once, with an
`execRunner` that answers from a table, so no process was spawned.

It carries `schemaRevision: 22` and none of the new fields. Its steps are the completed `ctx.now`
effect `prepare` and these commands:

- `exit` (settled): exit 4 with 2721 characters of stderr, of which the record keeps the last 1024.
- `cut` (settled): exit 3 with a truncated capture.
- `tail` (settled `exec.json`): exit 1 with the same long text on stdout, so its start is lost.
- `spawn` (settled): an `ExecError` for a command that could not start.
- `timeout` (settled): an `ExecError` of kind `timeout` with signal SIGTERM and partial output.
- `plain` (settled): a runner that rejected with an ordinary `Error`.
- `killed` (absorbed): a command that ended by SIGKILL.
- `unmatched` (absorbed): a runner that rejected with a `ConfigurationError`.
- `log` (completed): a truncated `std.exec.git` read, whose helper then threw.
- `inner` (completed): a callback that settled a command that could not start, and caught a
  `ConfigurationError` from another one.

The journal was empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...`
and the file was formatted with Prettier; nothing else was edited. Its read-view digest and the
fixture file it exports, both pinned in `test/record-schema-revision.test.ts`, were computed on the
same unmodified main from this file.

`revision-twenty-three-checkpoint.json` was generated the same way at origin/main `a4fd4a2`, before
settled file failures gained `reason`, `path` and `foundSha256` (#755) and `run.failed` events
gained `errorKind` (#515) in revision 24. Its run ID is `revision-twenty-three`. It ran the
definition that the `revision-twenty-three` tests in `test/record-schema-revision.test.ts` still run
(`failingFiles` there), twice, with `requireGrants` and an `execRunner` that answers every command
with a timeout, so no process was spawned and no harness was invoked. The first execution was
refused at the ungranted call `edit`, before an attempt; the second was a resume whose body threw
`fixture tail` instead, which replaced the saved root cause.

It carries `schemaRevision: 23` and none of the new fields. Its steps are the completed `ctx.now`
effect `prepare`, three settled file failures and one command:

- `missing`: a read of `/quiet-choir-fixture/none.md`, which must not exist, with kind `process` and
  Node's own message.
- `directory`: a read of `/`.
- `baseline`: a write of the missing file that expects a SHA-256, so nothing was written.
- `frame/items/0/slow`: a command that timed out in a map whose mapper wrapped the error, inside the
  settled child frame `frame`, whose saved kind is `unknown` (#599).

The journal was empty, so only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...`
and the file was formatted with Prettier; nothing else was edited. Its read-view digest, pinned in
`test/record-schema-revision.test.ts`, was computed on the same unmodified main from this file.

`settled-merges-checkpoint.json` was generated at origin/main `effb37c`, before a settled
`ctx.merge` failure gained `reason`, `conflicts`, `target`, `expected` and `actual` (#796) and a
merge result gained `base` (#768). It is named for its content, because several changes were in
flight when it was made. Its run ID is `settled-merges`. It ran the definition that the
`settled merges` tests in `test/record-schema-revision.test.ts` still run (`settledMerges` there)
once, against a temporary Git repository with three small commits, and then failed with
`throw new Error('fixture tail')`. The run's cwd was `/`, and the runner answered its one repository
lookup from the temporary repository.

It carries `schemaRevision: 22`, a completed merge whose recorded result has no `base`, and four
settled merges with only `message`, `kind` and `attempts`:

- `conflict`: a second input that conflicts under `onConflict: 'fail'`.
- `dirty`: a `checkout` target with an untracked file.
- `occupied`: a `branch` target that is checked out.
- `invalid`: a `branch` target whose name Git refuses, of kind `process`.

The journal was empty, so only `run.json` is checked in. The temporary paths are scrubbed to
`/fixture/...` and the file was formatted with Prettier; nothing else was edited. Its read-view
digest, pinned in `test/record-schema-revision.test.ts`, was computed on the same unmodified main
from this file.

`instruction-sources-checkpoint.json` was generated the same way at origin/main `2ffd18f`, before
the instruction source kinds `rule`, `command` and `memory` (#436) extended the nested `harnesses`
and `projectInstructions` shapes in revision 26. It is named for its content, because several
changes were in flight when it was made. Its run ID is `revision-twenty-two`, it carries
`schemaRevision: 22`, and it ran a workflow `schema-revision` with two text calls,
`ctx.claude.text('read', { prompt: 'x' })` and `ctx.claude.text('write', { prompt: 'y' })`, with the
launch policy `[{ transcripts: 'off' }]` and a custom harness whose `projectInstructions` returns
the user source `/home/fixture/.claude/CLAUDE.md` (kind `claude-md`, digest `e` repeated 64 times),
and whose `invoke` returns `{ text: 'ok', sessionId: null }` for step `read` and rejects with
`fixture call failed` for step `write`. The journal was empty, so only `run.json` is checked in.
Stack paths are scrubbed to `/fixture/...` and the file was formatted with Prettier; its read-view
digest in `test/record-schema-revision.test.ts` was computed on the same unmodified main from this
file.

`codex-roles-checkpoint.json` was generated the same way at origin/main `dacd93b`, before the Codex
role option `webSearch` (#781) entered `capabilities` and `unrecognizedTools` (#780) entered
`recoveryCause` in revision 27. It is named for its content, because several changes were in flight
when it was made. Its run ID is `revision-twenty-three`. It ran the definition that the tests of
Codex roles in `test/record-schema-revision.test.ts` still run, with `grants: ['Mechanic']`,
transcripts off and a harness that answers `ok`. It carries `schemaRevision: 23`, a `requireGrants`
definition, the completed steps `prepare`, `fix` (a `workspace-write` Codex entry with network
access, admitted by a named grant whose pin is saved) and `read` (a read-only Codex entry), and the
grant failure of a raw Claude call `look` that exposes a misspelled tool. The journal was empty, so
only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...` and the file was formatted
with Prettier; nothing else was edited. Its read-view digest was computed on the same unmodified
main from this file.

`agent-definitions-checkpoint.json` was generated the same way at `d75d88c`, before the instruction
source kind `agent-definition` (#883) extended the nested `harnesses` and `projectInstructions`
shapes in revision 28. Its run ID is `revision-twenty-seven`, it carries `schemaRevision: 27`, and
it ran the workflow of `instruction-sources-checkpoint.json`. The `projectInstructions` of its
harness return the user source `/home/fixture/.claude/CLAUDE.md` (kind `claude-md`) and the project
sources `/added/.claude/skills/one/SKILL.md` (`skill`) and `/added/.claude/commands/run.md`
(`command`), each with the digest `e` repeated 64 times. The journal was empty, so only `run.json`
is checked in. Stack paths are scrubbed to `/fixture/...` and the file was formatted with Prettier;
its read-view digest was computed on the same unmodified source from this file.

`prepared-worktree-checkpoint.json` was generated at origin/main `5645dc3`, before a shared checkout
in `worktrees.caches` gained `preparedPaths` (#913) in revision 29. Its run ID is
`prepared-worktree` and it carries `schemaRevision: 28`. It ran a workflow `schema-revision` in a
temporary Git repository that ignores `.env`, with `worktrees.keep: 'all'` and a `worktrees.setup`
that links `node_modules` and writes `.env`. The body made the handle `tree`, ran the local step
`edit` on it, which added `b.txt`, and then failed with `throw new Error('fixture tail')`. Its cache
entry therefore holds `setupPaths: ["node_modules"]` and says nothing about `.env`. The journal was
empty, so only `run.json` is checked in. The temporary paths are scrubbed to `/fixture/...`, so the
key of the cache entry is not the digest of its path. The file was formatted with Prettier; nothing
else was edited. Its read-view digest was computed on the same unmodified main from this file.

`checkout-without-hooks-checkpoint.json` was generated the same way at base `5785f0c`, before new
checkouts were prepared by copied files and a hook (#773) in revision 34. Its run ID is
`checkout-without-hooks` and it carries `schemaRevision: 31`. It ran the workflow described above
once more, with a launch policy that has `worktrees.keep: 'all'` and a root. Its cache entry holds
`setupPaths` and `preparedPaths`, but does not say that files or a hook were done. The journal was
empty, so only `run.json` is checked in. The temporary paths are scrubbed to `/fixture/...`, and the
file was formatted with Prettier; nothing else was edited. Its read-view digest was computed on the
same unmodified base from this file.

`launch-without-skip-checkpoint.json` was generated at base `e4ce510`, before the launch policy
gained `skipConfig` (#773) in revision 36. Its run ID is `launch-without-skip` and it carries
`schemaRevision: 34`: the base called that revision 32, and the number was edited when its change
was merged after two others. It ran a workflow `schema-revision` that has the hook `make deps`,
makes the completed `ctx.now` effect `prepare`, and fails with `throw new Error('fixture tail')`.
Its launch policy has `worktrees.keep: 'all'`, `worktrees.files: 'off'` and the hook `npm ci`, and
the flags were passed as a configuration layer too, so `configuration` has three entries. The
journal was empty, so only `run.json` is checked in. The temporary paths are scrubbed to
`/fixture/...`, and the file was formatted with Prettier; nothing else was edited. Its read-view
digest was computed on unmodified main `2b99a79` from this file.

`network-roles-checkpoint.json` was generated the same way at origin/main `5645dc3`, before the
access classes `read+network` and `write+network` (#779) entered `capabilities` in revision 30. Its
run ID is `revision-twenty-eight`, and it carries `schemaRevision: 28`. It ran the definition of the
network class tests in `test/record-schema-revision.test.ts`, whose body then threw `fixture tail`,
with `grants: ['Mechanic']`, transcripts off and a harness that answers `ok`. It holds the completed
steps `prepare`, `look` (a Claude entry with WebFetch, saved as `read` and not in `requiredGrants`)
and `fix` (a `workspace-write` Codex entry with network access, saved as `exec` and admitted by a
named grant). The journal was empty, so only `run.json` is checked in. Stack paths are scrubbed to
`/fixture/...` and the file was formatted with Prettier; its read-view digest was computed on the
same unmodified main from this file.

`cut-output-checkpoint.json` was generated the same way at origin/main `5645dc3`, before a cut
stream kept its ends apart and a failure said how many bytes were missing (#764) in revision 31. It
is named for its content, because several changes were in flight when it was made. Its run ID is
`cut-output`, and its run completed, because fixture export needs a completed run. It ran the
definition that the tests of cut output in `test/record-schema-revision.test.ts` still run
(`cutOutput` there), once, with an `execRunner` that answers every command with the 2400 characters
`A…B…` and `truncated: true`, so no process was spawned.

It carries `schemaRevision: 28`, the completed `ctx.now` effect `prepare`, and three uses of that
output as one string: the completed command `cut`, the settled command `failed` (exit 3) and the
callback `inner`, which ran one command. The journal was empty, so only `run.json` is checked in.
Stack paths are scrubbed to `/fixture/...` and the file was formatted with Prettier; nothing else
was edited. Its read-view digest and the fixture file it exports, both pinned in
`test/record-schema-revision.test.ts`, were computed on the same unmodified main from this file.

`written-files-checkpoint.json` was generated the same way at origin/main `5645dc3`, before a new
file in the workspace followed the umask (#798). That change added no field, so it has no revision
of its own. Its run ID is `written-files`. It ran the definition that the tests of completed writes
in `test/record-schema-revision.test.ts` still run (`writtenFiles` there), once, and then failed
with `throw new Error('fixture tail')`.

It carries `schemaRevision: 28`, the completed `ctx.now` effect `prepare` and two completed writes:
`inside`, without options, and `allowed`, with `ifMatch: null`, `allowOutsideCwd` and
`onError: 'return'`. The generator created `/quiet-choir-fixture/written/` for them; the tests need
neither file, because a replay does not look at it. The journal was empty, so only `run.json` is
checked in. Stack paths are scrubbed to `/fixture/...` and the file was formatted with Prettier;
nothing else was edited. Its read-view digest was computed on the same unmodified main from this
file.

`typed-answers-checkpoint.json` was generated the same way at the base `02f8fbb` of its change,
before an attempt could hold reports (#24) in revision 32 and before a schema failure read as one
line per broken rule (#757). Its run ID is `typed-answers`. It ran the definition that the tests of
typed answers in `test/record-schema-revision.test.ts` still run (`typedAnswers` there, without
`answerBy`), once, with an in-process harness, and then failed with
`throw new Error('fixture tail')`.

It carries `schemaRevision: 31`, the completed `ctx.now` effect `prepare`, the Claude step `kept`,
whose first attempt broke a refinement and whose second completed, and the Codex step `refused`, a
settled schema failure whose message is Zod's JSON dump. The journal was empty, so only `run.json`
is checked in. Stack paths and the state directory are scrubbed to `/fixture/...` and the file was
formatted with Prettier; nothing else was edited. Its read-view digest was computed on the same
unmodified base from this file.

`failed-sessions-checkpoint.json` was generated the same way at `02f8fbb`, before `runBudget` gained
`maxStepAgentAttempts` and an agent attempt gained `endedBy` (#23) in revision 33. It is named for
its content. Its run ID is `failed-sessions`, and it carries `schemaRevision: 31`. It ran the
definition that the tests of failed sessions in `test/record-schema-revision.test.ts` still run
(`failedSessions` there), once and then once more as a resume, with transcripts off. The harness
answered `{"id":"T9"}` for `plan`, at a cost of 4.7, and waited for its signal for `stopped`. So it
holds two equal schema failures of `work/0/plan`, and two attempts of `work/1/stopped` that the map
cancelled and that do not say why. The journal was empty, so only `run.json` is checked in. Stack
paths are scrubbed to `/fixture/...` and the file was formatted with Prettier; nothing else was
edited. Its read-view digest was computed on the same unmodified source from this file.

`cancelled-item-checkpoint.json` was generated the same way at the base `855379f` of its change,
before settled maps, child frames and steps recorded the items that launched them (#939) in
revision 35. Its run ID is `cancelled-item`. It ran the definition that the tests of interrupted map
items in `test/record-schema-revision.test.ts` still run, with `concurrency: 2` on both maps and
this mapper. Item 0 waited, and item 1 did its work and then aborted the run's signal with
`new Error('Workflow interrupted.')`:

- `ctx.now('first')`;
- a settled map `inner` with one item, which ran `ctx.now('deep')`;
- the child frame `kid`, which ran `ctx.now('leaf')`;
- the same child under an ID of 100 characters, which is saved as a hash.

It carries `schemaRevision: 32` and has two running map items. The journal was empty, so only
`run.json` is checked in. Stack paths are scrubbed to `/fixture/...` and the file was formatted with
Prettier; nothing else was edited. Its read-view digest was computed on the same unmodified base
from this file.

`saved-reports-checkpoint.json` was generated the same way at the base `9861072` of its change,
before a resume used saved reports and a checkout had `readTree` (#23) in revision 37. Its run ID is
`saved-reports`. It ran the definition that the tests of saved reports in
`test/record-schema-revision.test.ts` still run, with a refinement on the schema: item 1 had to be
`T1`. The body caught the failure of `refused`. The in-process harness reported `T9` for `refused`
and ended, then reported `T1` for `accepted` and killed its own process with SIGKILL.

It carries `schemaRevision: 35`, the completed `ctx.now` effect `prepare`, the failed Claude step
`refused`, whose `response` is the refused report, and the Codex step `accepted`, still running,
with the accepted answer. The killed process had left a journal. The same source read the record and
wrote it back as one snapshot, so only `run.json` is checked in. Stack paths and the state directory
are scrubbed to `/fixture/...` and the file was formatted with Prettier; nothing else was edited.
Its read-view digest was computed on the same unmodified base from this file.

`lost-network-checkpoint.json` was generated the same way at the base `9861072` of its change,
before a lost connection had a kind of its own (#950) in revision 38. Its run ID is `lost-network`,
and it carries `schemaRevision: 35`. It ran the definition that the tests of a lost connection in
`test/record-schema-revision.test.ts` still run, with transcripts off. The harness rejected every
call with the `HarnessError` that the Claude adapter made of `terminal_reason: "api_error"` and
`API Error: No internet route — check your connection or VPN (ENETUNREACH)`. So it holds a settled
call and a settled map item of kind `unknown`, and the failed step `open`. The journal was empty, so
only `run.json` is checked in. Stack paths are scrubbed to `/fixture/...` and the file was formatted
with Prettier; nothing else was edited. Its read-view digest was computed on the same unmodified
base from this file.

`fresh-sessions-checkpoint.json` was generated the same way at the base `d5b3819` of its change,
before an attempt could go on with an earlier session (#23) in revision 39. Its run ID is
`fresh-sessions`. It ran the definition that the tests of older sessions in
`test/record-schema-revision.test.ts` still run. It carries `schemaRevision: 37` and no attempt has
`conversation`, `continues` or `newSession`. Stack paths and the state directory are scrubbed to
`/fixture/...` and the file was formatted with Prettier; nothing else was edited. Its read-view
digest was computed on the same unmodified base from this file.

`record-keys.json` lists the top-level run-record keys of each schema revision. Adding or changing a
persisted run-level field adds a revision there and bumps `SUPPORTED_SCHEMA_REVISION`; a revision
that only changes a nested shape repeats the previous key list. See `docs/storage.md`.

No inference was used and no test contacts an upstream model service.
