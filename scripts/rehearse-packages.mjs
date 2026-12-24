// Rehearsal gate for the workflow packages under packages/ (#589, #590). For each package in
// PACKAGES it validates the package and checks the `package` section of `workflow validate --json`,
// checks the authoring rules the ports must keep (no raw harness calls in the package, no
// multi-line literals in workflows/), and rehearses every case in its rehearsal directory with
// `execute --dry-run --harness fixture:<case>.fixtures.json`: the run must complete with the
// expected ledger subset, answer every agent call and command from the fixtures, leave no
// fixture rule unused, fail no command except the `{ step, error }` simulations a case lists in
// `failures` (each of which must happen), and start the steps a case lists in `order` in that
// order (by their first command). A case with `child: { label, workflow }` must also end with that
// inline child frame completed in the report's run summary, which has the shape of
// `workflow inspect --json --summary`. A case with `agents: [{ step, role, includes, excludes }]`
// must run those agent calls as that roster entry and send them a prompt and launch arguments that
// hold every `includes` text and no `excludes` text, and a case with `logs` must log each of those lines. A case that differs from
// another one only in its input names that case in `fixtures` instead of copying its fixture file, and
// `calls` replaces the fixture rules of the agent calls that it names.
// A case with `fails: { step, kind }` first fails that agent call with an error of this kind, in a
// durable run: the run must fail there, without a result. Then a rehearsed resume with the unchanged
// fixtures must make the call again and end as the case named in `fixtures` expects.
// The runs start in a throwaway repository where the made-up heads of the fixtures are real commits,
// because the runtime resolves the commits of a review with Git and not through a fixture.
// Run after `npm run build`; the CLI runs from dist.
//
//   node scripts/rehearse-packages.mjs [case | package/case ...]
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, devNull, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';

const run = promisify(execFile);
const repository = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(repository, 'bin', 'run.js');
// Each CLI process compiles its package and holds about 700 MB. Starting every case at once needed
// about 14 GB and shut down 16 GB CI runners, so at most this many run together, as in
// run-cli-smokes.mjs.
const concurrency = Math.min(4, availableParallelism());

/**
 * The packages and what their `package` section must say: name, entry, workflow names, roster
 * entries (`Name:harness:model`, sorted) and the names in the package's own prompt set. `input` puts
 * a case's temporary state root into its input, at the top level by default.
 */
const PACKAGES = [
  {
    dir: 'merge-down.quiet-choir',
    cases: 'merge-down',
    name: 'merge-down',
    entry: 'merge-down-pr',
    workflows: ['merge-down-pr'],
    roster: [
      'Judge:claude:opus',
      'Mechanic:claude:sonnet',
      'Reviewer:claude:opus',
      'Scribe:claude:sonnet',
      'Surgeon:claude:opus',
    ],
    prompts: [
      'DraftFollowups',
      'EscalatedReview',
      'FollowupEpicBody',
      'Implement',
      'IssueSummary',
      'ResolveConflicts',
      'ReviewChange',
      'ReviewDependency',
      'TriageLocalReview',
      'TriageThreads',
    ],
  },
  {
    dir: 'execute-epic-ticket.quiet-choir',
    cases: 'execute-epic-ticket',
    name: 'execute-epic-ticket',
    entry: 'execute-epic-ticket',
    workflows: ['execute-epic-ticket'],
    roster: [
      'Mechanic:claude:sonnet',
      'Planner:claude:opus',
      'Scribe:claude:sonnet',
      'Skeptic:claude:opus',
      'Surgeon:claude:opus',
    ],
    prompts: [
      'CloseSplitComment',
      'DecisionComment',
      'FollowupEpicBody',
      'FollowupsSection',
      'Implement',
      'Plan',
      'Skeptic',
      'SplitComment',
      'WriteFollowups',
      'WritePr',
      'WriteSlices',
    ],
  },
  {
    dir: 'epic-burndown.quiet-choir',
    cases: 'epic-burndown',
    name: 'epic-burndown',
    entry: 'epic-burndown',
    workflows: ['epic-burndown'],
    roster: [],
    prompts: [],
    // Its state root belongs to the execute-epic-ticket input it passes on.
    input: (input, root) => ({ ...input, ticketInput: { ...input.ticketInput, root } }),
  },
].map((p) => ({
  input: (input, root) => ({ ...input, root }),
  ...p,
  root: join(repository, 'packages', p.dir),
  caseDir: join(repository, 'packages', 'rehearsals', p.cases),
}));
/** The pull request heads in the fixtures that Codex reviews. */
const HEADS = [
  '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567',
  '1b2c3d4e5f60718293a4b5c6d7e8f90123456789',
];
const scratch = await mkdtemp(join(tmpdir(), 'rehearse-packages-'));
const target = join(scratch, 'repository');

/**
 * Create the repository the runs start in: `origin/main` and one commit for each of {@link HEADS}.
 * A replacement ref gives the commit the fixture's ID, so that Git resolves it, checks it out and
 * pins it as any other.
 */
async function createTarget() {
  await mkdir(target);
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Rehearsal', '-c', 'user.email=rehearsal@example.com', ...args],
      {
        cwd: target,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
      },
    ).trim();
  const commit = async (text) => {
    await writeFile(join(target, 'widget.txt'), text);
    git('add', '.');
    git('commit', '--quiet', '-m', text);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch=main');
  git('update-ref', 'refs/remotes/origin/main', await commit('main'));
  for (const head of HEADS) git('update-ref', `refs/replace/${head}`, await commit(head));
}

const problems = [];
const fail = (message) => problems.push(message);

async function quietChoir(args) {
  try {
    const { stdout } = await run(process.execPath, [cli, ...args], {
      cwd: target,
      // Checkouts of a durable run, and nothing in the developer's own state directory.
      env: { ...process.env, XDG_STATE_HOME: join(scratch, 'state') },
      maxBuffer: 256 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (error) {
    if (typeof error?.stdout === 'string' && error.stdout.trim().startsWith('{'))
      return JSON.parse(error.stdout);
    throw error;
  }
}

/** Every `.ts` file under `directory`, recursively. */
async function sources(directory) {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

// ── The package section ──────────────────────────────────────────────────────────────────────
async function checkValidate(pkg) {
  const result = await quietChoir(['workflow', 'validate', pkg.root, '--json']);
  if (result.ok !== true) {
    fail(`${pkg.name}: validate failed: ${JSON.stringify(result.error ?? result).slice(0, 2000)}`);
    return;
  }
  const section = result.package;
  const expect = (label, actual, wanted) => {
    if (JSON.stringify(actual) !== JSON.stringify(wanted))
      fail(
        `${pkg.name}: validate package.${label}: expected ${JSON.stringify(wanted)}, got ${JSON.stringify(actual)}`,
      );
  };
  expect('name', section?.name, pkg.name);
  expect('entry', section?.entry, pkg.entry);
  expect(
    'workflows',
    section?.workflows?.map((w) => w.name),
    pkg.workflows,
  );
  expect(
    'workflows[0].roster',
    section?.workflows?.[0]?.roster?.map((r) => `${r.name}:${r.harness}:${String(r.model)}`),
    pkg.roster,
  );
  // The package's own prompt set; a child's sets (merge-down's, for execute-epic-ticket) follow it.
  const own = section?.prompts?.filter((set) => set.root === join(pkg.root, 'prompts'));
  expect('prompts', own?.flatMap((set) => set.entries.map((e) => e.name)).sort(), pkg.prompts);
  const files = section?.files;
  if (!(files?.count > 0 && files?.bytes > 0 && /^[0-9a-f]{64}$/.test(files?.sha256 ?? '')))
    fail(
      `${pkg.name}: validate package.files: expected a count, bytes and a SHA-256, got ${JSON.stringify(files)}`,
    );
}

// ── Authoring rules ──────────────────────────────────────────────────────────────────────────
async function checkSources(pkg) {
  // Every agent call goes through ctx.roster (or a team slot filled from it) with a prompts.*
  // function. The one exception is Codex's own review, whose model comes from the run's input, which
  // a roster entry cannot take; it has no prompt.
  for (const file of await sources(pkg.root)) {
    const text = await readFile(file, 'utf8');
    for (const [index, line] of text.split('\n').entries())
      if (
        /\bctx\.(claude|codex)\b|\bctx\.agent\(/.test(line) &&
        !(basename(file) === 'codex.ts' && line.trim() === 'const reviewer = ctx.codex.bind({')
      )
        fail(
          `${relative(repository, file)}:${String(index + 1)}: raw harness call; use ctx.roster`,
        );
  }
  // Prose lives in prompts/*.md: no string or template literal in workflows/ carries a newline.
  for (const file of await sources(join(pkg.root, 'workflows'))) {
    const text = await readFile(file, 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      const literal =
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node);
      if (literal && (node.text.includes('\n') || node.getText(source).includes('\n'))) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        fail(
          `${relative(repository, file)}:${String(line + 1)}: multi-line literal; move the text to prompts/`,
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
}

// ── Rehearsals ───────────────────────────────────────────────────────────────────────────────
/** Whether `actual` holds `expected`: objects by key, arrays element-wise at the same length. */
function subset(actual, expected, path, mismatches) {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      mismatches.push(
        `${path}: expected ${String(expected.length)} item(s), got ${JSON.stringify(actual)}`,
      );
      return;
    }
    expected.forEach((item, index) =>
      subset(actual[index], item, `${path}[${String(index)}]`, mismatches),
    );
  } else if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object') {
      mismatches.push(`${path}: expected an object, got ${JSON.stringify(actual)}`);
      return;
    }
    for (const [key, value] of Object.entries(expected))
      subset(actual[key], value, `${path}.${key}`, mismatches);
  } else if (actual !== expected) {
    mismatches.push(`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function rehearse(pkg, name) {
  const {
    input,
    expect,
    order = [],
    failures = [],
    agents = [],
    logs = [],
    fixtures = name,
    calls,
    child,
    fails,
  } = JSON.parse(await readFile(join(pkg.caseDir, `${name}.json`), 'utf8'));
  const root = await mkdtemp(join(tmpdir(), `${pkg.cases}-${name}-`));
  try {
    const inputFile = join(root, 'input.json');
    await writeFile(inputFile, JSON.stringify(pkg.input(input, root)));
    let fixtureFile = join(pkg.caseDir, `${fixtures}.fixtures.json`);
    if (calls) {
      const rules = JSON.parse(await readFile(fixtureFile, 'utf8'));
      const replaced = new Set(calls.map((call) => call.step));
      fixtureFile = join(root, 'replaced.fixtures.json');
      await writeFile(
        fixtureFile,
        JSON.stringify({
          ...rules,
          calls: [...calls, ...rules.calls.filter((call) => !replaced.has(call.step))],
        }),
      );
    }
    if (fails) {
      await rehearseFailure(pkg, name, { root, inputFile, fixtureFile, fixtures, fails });
      return;
    }
    const report = await quietChoir([
      'workflow',
      'execute',
      pkg.root,
      '--dry-run',
      '--harness',
      `fixture:${fixtureFile}`,
      '--input',
      `@${inputFile}`,
      '--json',
    ]);
    const where = `rehearsal ${pkg.cases}/${name}`;
    if (report.ok !== true || report.run?.status !== 'completed') {
      fail(
        `${where}: ${report.run?.status ?? 'failed'}: ${JSON.stringify(report.error ?? report.run?.error).slice(0, 2000)}`,
      );
      return;
    }
    const mismatches = [];
    subset(report.run.output, expect, 'output', mismatches);
    for (const mismatch of mismatches) fail(`${where}: ${mismatch}`);
    if (report.staleExecFixtures?.length)
      fail(`${where}: stale exec fixtures ${JSON.stringify(report.staleExecFixtures)}`);
    if (report.staleCallFixtures?.length)
      fail(`${where}: stale call fixtures ${JSON.stringify(report.staleCallFixtures)}`);
    for (const call of report.calls ?? [])
      if (call.outputSource !== 'fixture')
        fail(`${where}: agent call ${call.stepId} was ${call.outputSource}`);
    for (const { step, role, includes = [], excludes = [] } of agents) {
      const plan = report.calls?.find((call) => call.stepId === step)?.plan;
      if (!plan) {
        fail(`${where}: no agent call ${step}`);
        continue;
      }
      const recorded = report.run.steps?.[step]?.request?.profile;
      if (role !== undefined && recorded !== role)
        fail(`${where}: agent call ${step} ran as ${JSON.stringify(recorded)}, not ${role}`);
      const sent = [plan.stdin, ...plan.argv].join('\n');
      for (const text of includes)
        if (!sent.includes(text))
          fail(`${where}: agent call ${step} lacks ${JSON.stringify(text)}`);
      for (const text of excludes)
        if (sent.includes(text)) fail(`${where}: agent call ${step} has ${JSON.stringify(text)}`);
    }
    for (const line of logs)
      if (!report.run.events?.some((event) => event.type === 'log' && event.message === line))
        fail(`${where}: no log line ${JSON.stringify(line)}`);
    // A fixture error rule the case lists in `failures` simulates a failed command on purpose.
    const simulated = (command) =>
      command.fixtureIndex !== null &&
      failures.some((f) => f.step === command.stepId && f.error === command.error);
    for (const command of report.commands ?? [])
      if (command.outputSource !== 'fixture' || (command.error && !simulated(command)))
        fail(
          `${where}: command ${JSON.stringify(command.command)} of ${command.stepId}: ${command.error ?? command.outputSource}`,
        );
    for (const f of failures)
      if (!(report.commands ?? []).some((c) => c.stepId === f.step && c.error === f.error))
        fail(`${where}: step ${f.step} never failed with ${JSON.stringify(f.error)}`);
    const first = order.map((step) => (report.commands ?? []).findIndex((c) => c.stepId === step));
    order.forEach((step, index) => {
      if (first[index] === -1) fail(`${where}: step ${step} ran no command`);
      else if (index > 0 && first[index] < first[index - 1])
        fail(`${where}: step ${step} ran before ${order[index - 1]}`);
    });
    if (child) checkChild(where, report.summary, child);
    console.log(
      `Rehearsed ${pkg.cases}/${name}: ${report.run.output.status}, ${String(report.calls?.length ?? 0)} agent call(s), ${String(report.commands?.length ?? 0)} command(s).`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * A run whose agent call `fails.step` fails with `fails.kind` must fail there, and its resume must
 * end like the case whose fixtures it uses. The first run is durable, because a rehearsal keeps no
 * state to resume. `commands: 'fixture'` keeps it from running a command that no rule answers.
 */
async function rehearseFailure(pkg, name, { root, inputFile, fixtureFile, fixtures, fails }) {
  const where = `rehearsal ${pkg.cases}/${name}`;
  const rules = JSON.parse(await readFile(fixtureFile, 'utf8'));
  const failure = { step: fails.step, error: `Simulated ${fails.kind}`, kind: fails.kind };
  const failing = join(root, 'fixtures.json');
  await writeFile(
    failing,
    JSON.stringify({
      ...rules,
      commands: 'fixture',
      calls: [failure, ...rules.calls.filter((call) => call.step !== fails.step)],
    }),
  );
  const execute = (fixtureFile, ...args) =>
    quietChoir([
      'workflow',
      'execute',
      pkg.root,
      '--state-dir',
      join(root, 'state'),
      '--run-id',
      'fails',
      '--harness',
      `fixture:${fixtureFile}`,
      '--json',
      ...args,
    ]);
  const failed = await execute(failing, '--input', `@${inputFile}`);
  const { stepId, errorKind } = failed.summary?.rootCause ?? {};
  if (failed.status !== 'failed' || stepId !== fails.step || errorKind !== fails.kind) {
    fail(
      `${where}: expected a run that failed at ${fails.step} with ${fails.kind}, got ${String(failed.status)} ${JSON.stringify(failed.output ?? failed.error ?? null).slice(0, 2000)}`,
    );
    return;
  }
  const resumed = await execute(fixtureFile, '--resume', '--dry-run');
  if (resumed.run?.status !== 'completed') {
    fail(
      `${where}: resume ${resumed.run?.status ?? 'failed'}: ${JSON.stringify(resumed.error ?? resumed.run?.error).slice(0, 2000)}`,
    );
    return;
  }
  const { expect } = JSON.parse(await readFile(join(pkg.caseDir, `${fixtures}.json`), 'utf8'));
  const mismatches = [];
  subset(resumed.run.output, expect, 'output', mismatches);
  for (const mismatch of mismatches) fail(`${where}: resume ${mismatch}`);
  if (!resumed.calls?.some((call) => call.stepId === fails.step))
    fail(`${where}: the resume did not make agent call ${fails.step} again`);
  console.log(
    `Rehearsed ${pkg.cases}/${name}: failed at ${stepId} (${errorKind}), then resumed to ${resumed.run.output.status}.`,
  );
}

/** The inline child frame `child` names must have completed, as the report's run summary shows it. */
function checkChild(where, summary, child) {
  const frame = summary?.children?.find((c) => c.label === child.label);
  if (frame?.workflow?.name !== child.workflow || frame?.status !== 'completed')
    fail(
      `${where}: expected a completed child frame ${child.label} of ${child.workflow}, got ${JSON.stringify(summary?.children ?? [])}`,
    );
}

const wanted = process.argv.slice(2);
const selected = [];
for (const pkg of PACKAGES) {
  const names = (await readdir(pkg.caseDir))
    .filter((file) => file.endsWith('.json') && !file.endsWith('.fixtures.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .filter(
      (name) =>
        wanted.length === 0 || wanted.includes(name) || wanted.includes(`${pkg.cases}/${name}`),
    )
    .sort();
  if (names.length === 0 && wanted.length === 0)
    fail(`no rehearsal cases in ${relative(repository, pkg.caseDir)}`);
  selected.push(...names.map((name) => ({ pkg, name })));
}
if (selected.length === 0) fail(`no rehearsal case matches ${wanted.join(', ')}`);
for (const pkg of PACKAGES) await checkSources(pkg);
await createTarget();
// The workers share one iterator, so each takes the next task when it finishes its last.
const tasks = [
  ...PACKAGES.map((pkg) => () => checkValidate(pkg)),
  ...selected.map(
    ({ pkg, name }) =>
      () =>
        rehearse(pkg, name),
  ),
].values();
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    for (const task of tasks) await task();
  }),
);
await rm(scratch, { recursive: true, force: true });
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error(`Package rehearsals failed: ${String(problems.length)} problem(s).`);
  process.exitCode = 1;
} else {
  console.log(
    `Package rehearsals passed: ${String(selected.length)} case(s) in ${String(PACKAGES.length)} package(s).`,
  );
}
