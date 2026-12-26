import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { CliHarness, defineWorkflow, readRun, runWorkflow, stepId, z } from '../dist/index.js';
import { packages, repository, sourceExample } from '../scripts/check-skills.mjs';
import { createRehearsalRepository } from '../scripts/rehearsal-repository.mjs';
import { fences } from '../scripts/skill-markdown.mjs';
import { groupCap } from './setup/hang.ts';

const root = await mkdtemp(join(tmpdir(), 'qc-skill-recipes-'));
function command(binary, args, options = {}) {
  const result = spawnSync(binary, args, { encoding: 'utf8', timeout: 30_000, ...options });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
async function example(skillRoot, file, id) {
  const all = fences(await readFile(join(skillRoot, file), 'utf8'), file);
  const found = all.find((fence) => fence.id === id);
  assert.ok(found, `Missing actual documented example ${id}`);
  return found.code;
}
async function moduleExample(skillRoot, id, directory) {
  const file = join(directory, `${id}.mts`);
  await writeFile(
    file,
    sourceExample(
      await example(skillRoot, 'references/extensions.md', id),
      join(repository, 'dist/index.js'),
    ),
  );
  return tsImport(pathToFileURL(file).href, import.meta.url);
}
/** Run the claude-launch and claude-monitor fences verbatim against first.workflow.mts. */
async function claudeRecipe(skillRoot, directory, target, state, env) {
  const launched = command('sh', ['-c', await example(skillRoot, 'SKILL.md', 'claude-launch')], {
    cwd: directory,
    env,
  });
  const last = JSON.parse(launched.trim().split('\n').at(-1));
  assert.equal(last.id, 'review-42');
  assert.equal(last.status, 'completed', launched);
  assert.deepEqual(last.output, { message: 'Hello from a durable local step.' });
  const events = join(state, 'review-42.events.jsonl');
  const fence = await example(skillRoot, 'SKILL.md', 'claude-monitor');
  const monitor = spawn('sh', ['-c', groupCap + fence], {
    cwd: directory,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  monitor.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  try {
    for (let tries = 0; tries < 1200 && !output.includes('"ev":"run.completed"'); tries++)
      await delay(50);
  } finally {
    try {
      process.kill(-monitor.pid, 'SIGTERM');
    } catch {
      /* Already gone. */
    }
  }
  const matched = output
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    matched.map((line) => line.ev),
    ['run.completed'],
    output,
  );
  assert.equal(matched[0].run, 'review-42');
  assert.equal((await stat(events)).mode & 0o777, 0o600);
  const lines = (await readFile(events, 'utf8')).trim().split('\n');
  for (const line of lines) assert.ok(Buffer.byteLength(line) <= 512, line);
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).ev),
    ['run.started', 'step.completed', 'run.completed'],
  );
  assert.equal(command('git', ['status', '--porcelain'], { cwd: target }), '');
}
/** Spawn a shell fence in the background, collecting its stdout, as Monitor would run it. */
function background(code, options) {
  const child = spawn('sh', ['-c', groupCap + code], {
    ...options,
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const state = { output: '', closed: once(child, 'close') };
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    state.output += chunk;
  });
  state.stop = () => {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* Already gone. */
    }
  };
  return state;
}
/** Wait for a background fence to exit, bounded so a hang fails the smoke instead of stalling it. */
async function finished(state, label) {
  const timer = delay(120_000, 'timeout', { ref: false });
  const outcome = await Promise.race([state.closed, timer]);
  state.stop();
  assert.notEqual(outcome, 'timeout', `${label} did not exit: ${state.output}`);
  return outcome[0];
}
const matchedEvents = (output) =>
  output
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      assert.ok(Buffer.byteLength(line) <= 512, line);
      return JSON.parse(line);
    });
/**
 * A throwaway package outside the target: `hello.quiet-choir` with the entry `greet` and a second
 * workflow `farewell`, in a project that is an ES module and reaches the repository's type
 * packages. Returns the package directory.
 */
async function helloPackage(directory) {
  const base = join(directory, 'throwaway');
  const dir = join(base, 'hello.quiet-choir');
  await mkdir(join(dir, 'workflows'), { recursive: true });
  await symlink(join(repository, 'node_modules'), join(base, 'node_modules'));
  await writeFile(join(base, 'package.json'), JSON.stringify({ type: 'module' }));
  const engine = JSON.stringify(join(repository, 'dist/index.js'));
  const workflow = (name, message) => `import { defineWorkflow, z } from ${engine};
const Message = z.object({ message: z.string() });
export default defineWorkflow({
  name: ${JSON.stringify(name)},
  version: '1',
  input: z.object({}),
  output: Message,
  async run(ctx) {
    return ctx.step('say', { input: {}, schema: Message, run: () => ({ message: ${JSON.stringify(message)} }) });
  },
});
`;
  await writeFile(
    join(dir, 'workflows', 'greet.ts'),
    workflow('greet', 'Hello from the greet workflow.'),
  );
  await writeFile(
    join(dir, 'workflows', 'farewell.ts'),
    workflow('farewell', 'Goodbye from the farewell workflow.'),
  );
  await writeFile(
    join(dir, 'package.ts'),
    `import { definePackage } from ${engine};
import farewell from './workflows/farewell.js';
import greet from './workflows/greet.js';

export default definePackage({
  root: import.meta.dirname,
  name: 'hello',
  version: '1',
  workflows: [greet, farewell],
  entry: greet,
});
`,
  );
  return dir;
}
/**
 * Run every shell fence of the Claude package's /quiet-choir:run command verbatim, with the QC_*
 * values the command tells Claude to export. first.workflow.mts has no question, so the answer
 * loop runs against a local ask workflow written here.
 */
async function runCommandRecipe(pkg, directory, target, env) {
  const file = join(repository, pkg, 'commands/run.md');
  const all = fences(await readFile(file, 'utf8'), file);
  const shell = all.filter((fence) => ['sh', 'bash', 'shell', 'zsh'].includes(fence.language));
  for (const fence of shell)
    assert.ok(fence.id, `${file}:${fence.line}: shell fence without an ID`);
  const executed = new Set();
  const fence = (id) => {
    const found = shell.find((candidate) => candidate.id === id);
    assert.ok(found, `Missing command fence ${id}`);
    executed.add(id);
    return found.code;
  };
  const run = (id, values, expected = 0, interpreter = 'sh') => {
    const result = spawnSync(interpreter, ['-c', fence(id)], {
      cwd: directory,
      env: { ...env, ...values },
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, expected, `${id}: ${result.stdout}\n${result.stderr}`);
    return result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  };

  // The workflow-name and fixtures expansions are empty for a single workflow file.
  const first = {
    QC_RUN: 'command-first',
    QC_INPUT: '{}',
    QC_REHEARSAL_INPUT: '{}',
    QC_WORKFLOW_NAME: '',
    QC_FIXTURES: '',
  };
  const [validated] = run('run-validate', first);
  assert.equal(validated.kind, 'workflow.validate.result');
  assert.equal(validated.ok, true);
  const [rehearsed] = run('run-rehearse', first);
  assert.equal(rehearsed.kind, 'workflow.rehearsal');
  assert.equal(rehearsed.ok, true);
  // The follower starts alongside the launch and waits for the record to appear.
  const follow = background(fence('run-follow'), { cwd: directory, env: { ...env, ...first } });
  const launched = run('run-launch', first);
  const snapshot = launched.at(-1);
  assert.equal(snapshot.id, 'command-first');
  assert.equal(snapshot.status, 'completed');
  assert.deepEqual(snapshot.output, { message: 'Hello from a durable local step.' });
  assert.equal(await finished(follow, 'run-follow'), 0);
  assert.deepEqual(
    matchedEvents(follow.output).map((line) => `${line.run} ${line.ev}`),
    ['command-first run.completed'],
  );

  // A package, selecting its non-entry workflow with --workflow. Without a name the entry runs.
  const hello = {
    QC_WORKFLOW: await helloPackage(directory),
    QC_INPUT: '{}',
    QC_REHEARSAL_INPUT: '{}',
    QC_FIXTURES: '',
  };
  const [entry] = run('run-validate', { ...hello, QC_WORKFLOW_NAME: '' });
  assert.equal(entry.ok, true);
  assert.equal(entry.package.name, 'hello');
  assert.equal(entry.workflow.name, 'greet');
  const [selected] = run('run-validate', { ...hello, QC_WORKFLOW_NAME: 'farewell' });
  assert.equal(selected.package.name, 'hello');
  assert.equal(selected.workflow.name, 'farewell');
  // The default run ID the command derives: package name, workflow name and a UTC timestamp.
  const stamp = new Date().toISOString().replace(/[-:]/gu, '').slice(0, 13).replace('T', '-');
  const chosen = {
    ...hello,
    QC_WORKFLOW_NAME: 'farewell',
    QC_RUN: `${selected.package.name}-${selected.workflow.name}-${stamp}`,
  };
  assert.match(chosen.QC_RUN, /^hello-farewell-\d{8}-\d{4}$/u);
  const [packageRehearsal] = run('run-rehearse', chosen);
  assert.equal(packageRehearsal.ok, true);
  assert.equal(packageRehearsal.run.workflow.name, 'farewell');
  const packageFollow = background(fence('run-follow'), {
    cwd: directory,
    env: { ...env, ...chosen },
  });
  const packageLaunch = run('run-launch', chosen).at(-1);
  assert.equal(packageLaunch.id, chosen.QC_RUN);
  assert.equal(packageLaunch.status, 'completed');
  assert.deepEqual(packageLaunch.output, { message: 'Goodbye from the farewell workflow.' });
  assert.equal(await finished(packageFollow, 'run-follow'), 0);
  assert.deepEqual(
    matchedEvents(packageFollow.output).map((line) => line.ev),
    ['run.completed'],
  );
  // Claude Code runs the user's shell, often zsh, which does not word-split an unquoted expansion.
  if (spawnSync('zsh', ['-c', 'true']).status === 0) {
    const [viaZsh] = run('run-validate', { ...hello, QC_WORKFLOW_NAME: 'farewell' }, 0, 'zsh');
    assert.equal(viaZsh.workflow.name, 'farewell');
  }

  // merge-down rehearsed from its clean-land fixtures, for a target that has their pull request head.
  // The rehearsal input points `root` at a temporary directory for its state files; the live input's
  // root stays untouched.
  const cases = join(repository, 'packages/rehearsals/merge-down');
  const clean = JSON.parse(await readFile(join(cases, 'clean-land.json'), 'utf8'));
  const liveRoot = join(root, 'merge-down-live');
  const rehearsalRoot = await mkdtemp(join(root, 'merge-down-'));
  const mergeTarget = join(directory, 'rehearsal-repository');
  await createRehearsalRepository(mergeTarget);
  const mergeDown = {
    QC_TARGET: mergeTarget,
    QC_WORKFLOW: join(repository, 'packages/merge-down.quiet-choir'),
    QC_WORKFLOW_NAME: 'merge-down-pr',
    QC_FIXTURES: join(cases, 'clean-land.fixtures.json'),
    QC_INPUT: JSON.stringify({ ...clean.input, root: liveRoot }),
    QC_REHEARSAL_INPUT: JSON.stringify({ ...clean.input, root: rehearsalRoot }),
    QC_RUN: 'command-merge-down',
  };
  const [mergeValidated] = run('run-validate', mergeDown);
  assert.equal(mergeValidated.package.name, 'merge-down');
  assert.equal(mergeValidated.workflow.name, 'merge-down-pr');
  const [mergeRehearsal] = run('run-rehearse', mergeDown);
  assert.equal(mergeRehearsal.ok, true);
  assert.equal(mergeRehearsal.run.status, 'completed');
  assert.equal(mergeRehearsal.run.output.status, 'merged');
  assert.notDeepEqual(await readdir(rehearsalRoot), []);
  await assert.rejects(stat(liveRoot), { code: 'ENOENT' });

  const askWorkflow = join(directory, 'ask.workflow.mts');
  await writeFile(
    askWorkflow,
    `import { defineWorkflow, z } from ${JSON.stringify(join(repository, 'dist/index.js'))};
export default defineWorkflow({ name: 'ask', version: '1', input: z.object({}), output: z.boolean(),
  async run(ctx) {
    return ctx.ask('gate', { prompt: 'Ship?', schema: z.boolean() });
  },
});
`,
  );
  const ask = {
    QC_WORKFLOW: askWorkflow,
    QC_WORKFLOW_NAME: '',
    QC_FIXTURES: '',
    QC_RUN: 'command-ask',
    QC_INPUT: '{}',
  };
  const suspended = run('run-launch', ask, 75).at(-1);
  assert.equal(suspended.status, 'suspended');
  const [listed] = run('run-pending', ask);
  assert.equal(listed.kind, 'workflow.pending.result');
  const open = listed.pending;
  assert.equal(open.length, 1);
  assert.equal(open[0].runId, 'command-ask');
  assert.equal(open[0].prompt, 'Ship?');
  const answer = {
    ...ask,
    QC_STEP: open[0].stepId,
    QC_ANSWER: 'true',
    QC_BY: 'agent:skills-smoke',
    QC_EXECUTION: String(suspended.execution),
  };
  assert.equal(answer.QC_STEP, 'gate');
  const again = background(fence('run-follow-again'), {
    cwd: directory,
    env: { ...env, ...answer },
  });
  const answered = run('run-answer', answer).at(-1);
  assert.equal(answered.status, 'completed');
  assert.equal(answered.output, true);
  assert.equal(await finished(again, 'run-follow-again'), 0);
  assert.deepEqual(
    matchedEvents(again.output).map((line) => `${line.run} ${line.ev}`),
    ['command-ask run.completed'],
  );
  // A new shell block must be added to this smoke, not left unexecuted.
  assert.deepEqual([...executed].sort(), shell.map((candidate) => candidate.id).sort());
  assert.equal(command('git', ['status', '--porcelain'], { cwd: target }), '');
}
const recorded = async (name) =>
  JSON.parse(await readFile(join(repository, 'test/fixtures/github', name), 'utf8'));
/** Run a shell fence; return its exit status and parsed stdout lines. */
function shell(code, options) {
  const result = spawnSync('sh', ['-c', code], { encoding: 'utf8', timeout: 120_000, ...options });
  assert.equal(result.error, undefined, result.error?.message);
  const lines = result.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { status: result.status, lines, output: `${result.stdout}\n${result.stderr}` };
}
/** The recorded pull request #329 as `pr.head` reads it, at `sha`, with a "Tests" check. */
async function prHeadAt(sha, conclusion) {
  const pr = (await recorded('pr-view.json')).data.repository.pullRequest;
  const nodes = [
    ...pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes,
    {
      __typename: 'CheckRun',
      name: 'Tests',
      status: 'COMPLETED',
      conclusion,
      detailsUrl: 'https://github.com/octo-org/quiet-choir/actions/runs/37078499704/job/1',
      checkSuite: { workflowRun: { databaseId: 37078499704 } },
    },
  ];
  const statusCheckRollup = {
    state: 'PENDING',
    contexts: { pageInfo: { hasNextPage: false }, nodes },
  };
  return {
    data: {
      repository: {
        pullRequest: {
          number: pr.number,
          state: 'OPEN',
          headRefOid: sha,
          commits: { nodes: [{ commit: { oid: sha, statusCheckRollup } }] },
        },
      },
    },
  };
}
/**
 * Run the GitHub recipes of patterns.md and the porting reference's fences once, against
 * fixture files written here from the recorded gh responses. `commands: 'fixture'` refuses any
 * command no rule answers, so no gh or git runs and nothing reaches github.com.
 */
async function portingRecipes(skillRoot) {
  const directory = join(root, 'porting'),
    target = join(directory, 'target'),
    state = join(directory, 'state');
  await mkdir(target, { recursive: true });
  command('git', ['init', '--quiet'], { cwd: target });
  const write = async (name, data) => {
    const file = join(directory, name);
    await writeFile(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  };
  const workflowFile = async (name, file, id) =>
    write(
      name,
      sourceExample(await example(skillRoot, file, id), join(repository, 'dist/index.js')),
    );
  // The pattern recipes import ./roster.js, so the documented support module sits beside them.
  await write(
    'roster.ts',
    sourceExample(
      await example(skillRoot, 'references/patterns.md', 'pattern-roster'),
      join(repository, 'dist/index.js'),
    ),
  );
  const env = { ...process.env, QC_CHECKOUT: repository, QC_TARGET: target, QC_RUNS: state };
  const cli = (args) =>
    shell(`node "$QC_CHECKOUT/bin/run.js" workflow ${args}`, { cwd: target, env });

  // CI-gated fix loop: the first head fails "Tests", one fix and push, the new head passes.
  const first = (await recorded('pr-view.json')).data.repository.pullRequest.headRefOid;
  const second = '5b4b02c0e1f2a3b4c5d6e7f8091a2b3c4d5e6f70';
  const gate = await workflowFile(
    'ci-gate.workflow.mts',
    'references/patterns.md',
    'pattern-ci-gate',
  );
  const gateFixtures = await write('ci-gate.fixtures.json', {
    version: 1,
    calls: [{ step: stepId('fix', first), text: 'Fixed the failing test.' }],
    exec: [
      { step: 'head', json: await recorded('pr-view.json') },
      { step: stepId('ci', first), json: await prHeadAt(first, 'FAILURE') },
      { step: stepId('push', first), stdout: `${second}\n` },
      { step: stepId('ci', second), json: await prHeadAt(second, 'SUCCESS') },
    ],
    commands: 'fixture',
  });
  const gated = cli(
    `execute "${gate}" --run-id ci-gate --state-dir "$QC_RUNS" --harness fixture:"${gateFixtures}" --grant write --input '{"repo":"octo-org/quiet-choir","pr":329,"rounds":2}' --json`,
  );
  assert.equal(gated.status, 0, gated.output);
  assert.equal(gated.lines.at(-1).status, 'completed');
  assert.deepEqual(gated.lines.at(-1).output, { status: 'success', sha: second, fixes: 1 });

  // Ticket loop: the documented driver, with only a fixture harness added to its launch.
  const epic = await recorded('epic-snapshot.json');
  const closed = structuredClone(epic);
  closed.data.repository.issue.subIssues.nodes.find((item) => item.number === 163).state = 'CLOSED';
  const pages = await recorded('issue-view-comments.json');
  for (const page of pages) page.data.repository.issue.number = 163;
  const ticketFixtures = await write('ticket.fixtures.json', {
    version: 1,
    calls: [{ step: 'implement', text: 'Implemented.' }],
    exec: [
      { step: 'before', json: epic },
      { step: 'after', json: closed },
      { step: 'issue', json: pages },
      {
        step: 'close',
        argvPrefix: ['gh', 'api', 'graphql'],
        json: {
          data: { repository: { issue: { number: 163, state: 'OPEN', stateReason: null } } },
        },
      },
      { step: 'close', argvPrefix: ['gh', 'api', '-X', 'PATCH'], json: { number: 163 } },
    ],
    commands: 'fixture',
  });
  const driverFence = await example(skillRoot, 'references/patterns.md', 'ticket-driver');
  const driver = driverFence.replace(
    '--run-id "ticket-$n"',
    `--run-id "ticket-$n" --harness fixture:"${ticketFixtures}"`,
  );
  assert.notEqual(driver, driverFence);
  const ticketEnv = {
    ...env,
    QC_WORKFLOW: await workflowFile(
      'ticket-loop.workflow.mts',
      'references/patterns.md',
      'pattern-ticket-loop',
    ),
    QC_REPO: 'octo-org/quiet-choir',
    QC_EPIC: '99',
    QC_TICKET: '163',
  };
  const last = async (n) =>
    JSON.parse((await readFile(join(state, `ticket-${n}.out`), 'utf8')).trim().split('\n').at(-1));
  // A second pass resumes the saved runs instead of starting them again.
  for (const pass of [1, 2]) {
    const driven = shell(driver, { cwd: target, env: ticketEnv });
    assert.equal(driven.status, 0, `pass ${String(pass)}: ${driven.output}`);
    // ticket-163 closes and names #164; ticket-164 sees #163 still picked in the recording and skips.
    // Pass 2 resumes ticket-163, and removes and re-executes the saved skip of ticket-164.
    assert.deepEqual((await last(163)).output, { status: 'closed', next: 164 });
    assert.deepEqual((await last(164)).output, { status: 'skipped', next: 163 });
  }

  // A retry: ticket-164 was saved as skipped, then the epic picks 164. The driver removes the saved
  // skip and runs the ticket afresh instead of replaying it.
  const retryRuns = join(directory, 'retry-state');
  const pages164 = structuredClone(pages);
  for (const page of pages164) page.data.repository.issue.number = 164;
  const allClosed = structuredClone(closed);
  for (const item of allClosed.data.repository.issue.subIssues.nodes) item.state = 'CLOSED';
  const retryFixtures = await write('ticket-retry.fixtures.json', {
    ...JSON.parse(await readFile(ticketFixtures, 'utf8')),
    exec: [
      { step: 'before', json: closed },
      { step: 'after', json: allClosed },
      { step: 'issue', json: pages164 },
      {
        step: 'close',
        argvPrefix: ['gh', 'api', 'graphql'],
        json: {
          data: { repository: { issue: { number: 164, state: 'OPEN', stateReason: null } } },
        },
      },
      { step: 'close', argvPrefix: ['gh', 'api', '-X', 'PATCH'], json: { number: 164 } },
    ],
  });
  const skipped = cli(
    `execute "${ticketEnv.QC_WORKFLOW}" --run-id ticket-164 --state-dir "${retryRuns}" --grant write --harness fixture:"${ticketFixtures}" --input '{"repo":"octo-org/quiet-choir","epic":99,"ticket":164}' --json`,
  );
  assert.equal(skipped.status, 0, skipped.output);
  assert.deepEqual(skipped.lines.at(-1).output, { status: 'skipped', next: 163 });

  // A lagging read: the recorded `after` snapshot still lists ticket 163 open, so the driver stops.
  const lagging = await write('ticket-lag.fixtures.json', {
    ...JSON.parse(await readFile(ticketFixtures, 'utf8')),
    exec: [
      { step: 'before', json: epic },
      { step: 'after', json: epic },
      { step: 'issue', json: pages },
      {
        step: 'close',
        argvPrefix: ['gh', 'api', 'graphql'],
        json: {
          data: { repository: { issue: { number: 163, state: 'OPEN', stateReason: null } } },
        },
      },
      { step: 'close', argvPrefix: ['gh', 'api', '-X', 'PATCH'], json: { number: 163 } },
    ],
  });
  // Nonexistent: the driver itself must create it.
  const lagRuns = join(directory, 'lag-state');
  // A shim in front of the CLI records each subcommand the driver runs.
  const shim = join(directory, 'shim');
  const calls = join(directory, 'shim-calls.log');
  await mkdir(join(shim, 'bin'), { recursive: true });
  await writeFile(
    join(shim, 'bin/run.js'),
    `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)}, process.argv[3] + '\\n');
const { status } = require('node:child_process').spawnSync(
  process.execPath,
  [${JSON.stringify(join(repository, 'bin/run.js'))}, ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
process.exit(status ?? 1);
`,
  );
  const stale = shell(driver.replace(ticketFixtures, lagging), {
    cwd: target,
    env: { ...ticketEnv, QC_RUNS: lagRuns, QC_CHECKOUT: shim },
  });
  assert.equal(stale.status, 1, stale.output);
  assert.equal((await stat(lagRuns)).mode & 0o777, 0o700);
  assert.match(stale.output, /The epic points back to #163, which this pass already ran/u);
  // One inspect and one execute, then the stop: no resume and no run for another ticket.
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), ['inspect', 'execute']);
  assert.deepEqual((await readdir(lagRuns)).filter((entry) => entry.startsWith('ticket-')).sort(), [
    'ticket-163',
    'ticket-163.out',
  ]);

  // Another epic in the same state directory: refused before any workflow command runs.
  const records = async (directory) => {
    const files = {};
    for (const entry of (await readdir(directory, { recursive: true })).sort()) {
      const file = join(directory, entry);
      if ((await stat(file)).isFile()) files[entry] = await readFile(file, 'utf8');
    }
    return files;
  };
  const saved = await records(state);
  assert.equal(saved.scope, 'octo-org/quiet-choir#99\n');
  await writeFile(calls, '');
  const other = shell(driver, {
    cwd: target,
    env: { ...ticketEnv, QC_EPIC: '100', QC_CHECKOUT: shim },
  });
  assert.equal(other.status, 1, other.output);
  assert.match(
    other.output,
    /holds runs for octo-org\/quiet-choir#99; use a separate state directory per epic\./u,
  );
  assert.equal(await readFile(calls, 'utf8'), '');
  assert.deepEqual(await records(state), saved);

  // The retry: inspect, rm, execute, with ticket-164 closing and no ticket left.
  await writeFile(calls, '');
  const retried = shell(driver.replace(ticketFixtures, retryFixtures), {
    cwd: target,
    env: { ...ticketEnv, QC_RUNS: retryRuns, QC_CHECKOUT: shim, QC_TICKET: '164' },
  });
  assert.equal(retried.status, 0, retried.output);
  assert.deepEqual(
    JSON.parse(
      (await readFile(join(retryRuns, 'ticket-164.out'), 'utf8')).trim().split('\n').at(-1),
    ).output,
    { status: 'closed', next: null },
  );
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), [
    'inspect',
    'rm',
    'execute',
  ]);

  // A cycle across completed runs: ticket-163 names #164 and ticket-164, run after #163 reopened,
  // names #163 again. The driver resumes each once and stops instead of alternating forever.
  const cycleRuns = join(directory, 'cycle-state');
  const reopened = await write('ticket-164.fixtures.json', {
    ...JSON.parse(await readFile(ticketFixtures, 'utf8')),
    exec: [
      { step: 'before', json: closed },
      { step: 'after', json: epic },
      { step: 'issue', json: pages164 },
      {
        step: 'close',
        argvPrefix: ['gh', 'api', 'graphql'],
        json: {
          data: { repository: { issue: { number: 164, state: 'OPEN', stateReason: null } } },
        },
      },
      { step: 'close', argvPrefix: ['gh', 'api', '-X', 'PATCH'], json: { number: 164 } },
    ],
  });
  for (const [n, fixtures, next] of [
    [163, ticketFixtures, 164],
    [164, reopened, 163],
  ]) {
    const seeded = cli(
      `execute "${ticketEnv.QC_WORKFLOW}" --run-id ticket-${String(n)} --state-dir "${cycleRuns}" --grant write --harness fixture:"${fixtures}" --input '{"repo":"octo-org/quiet-choir","epic":99,"ticket":${String(n)}}' --json`,
    );
    assert.equal(seeded.status, 0, seeded.output);
    assert.deepEqual(seeded.lines.at(-1).output, { status: 'closed', next });
  }
  await writeFile(calls, '');
  const cycle = shell(driver, {
    cwd: target,
    env: { ...ticketEnv, QC_RUNS: cycleRuns, QC_CHECKOUT: shim },
  });
  assert.equal(cycle.status, 1, cycle.output);
  assert.match(cycle.output, /The epic points back to #163, which this pass already ran/u);
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), [
    'inspect',
    'resume',
    'inspect',
    'resume',
  ]);

  // The porting reference's exec role: its --require-grants --grant fence verbatim, then refused
  // without the grant, and run by default without either flag (#577).
  const roleEnv = {
    ...env,
    QC_WORKFLOW: await workflowFile(
      'fix.workflow.mts',
      'references/porting-native-workflows.md',
      'porting-exec-roster',
    ),
  };
  const grantFence = await example(
    skillRoot,
    'references/porting-native-workflows.md',
    'porting-exec-grant',
  );
  const granted = shell(grantFence, { cwd: target, env: roleEnv });
  assert.equal(granted.status, 0, granted.output);
  assert.equal(granted.lines.at(-1).ok, true);
  const refused = shell(grantFence.replace(' --grant Fixer', ''), { cwd: target, env: roleEnv });
  assert.equal(refused.status, 2, refused.output);
  assert.match(refused.lines.at(-1).error.message, /Role Fixer requires exec access/u);
  const ungated = grantFence.replace(' --require-grants --grant Fixer', '');
  assert.notEqual(ungated, grantFence);
  const open = shell(ungated, { cwd: target, env: roleEnv });
  assert.equal(open.status, 0, open.output);
  assert.equal(open.lines.at(-1).ok, true);

  // The bounded loop: its run-cap fence with a fixture harness and an attempt cap of 2, then a resume.
  const huntEnv = {
    ...env,
    QC_WORKFLOW: await workflowFile(
      'hunt.workflow.mts',
      'references/porting-native-workflows.md',
      'porting-budget-loop',
    ),
  };
  const huntFixtures = await write('hunt.fixtures.json', {
    version: 1,
    calls: [
      { step: 'find/1', output: { findings: ['a'] } },
      { step: 'find/2', output: { findings: ['b'] } },
      { step: 'find/*', output: { findings: [] } },
    ],
  });
  const capsFence = await example(
    skillRoot,
    'references/porting-native-workflows.md',
    'porting-budget-caps',
  );
  const capped = capsFence.replace(
    '--max-run-agent-attempts 8',
    `--max-run-agent-attempts 2 --harness fixture:"${huntFixtures}"`,
  );
  assert.notEqual(capped, capsFence);
  const stopped = shell(capped, { cwd: target, env: huntEnv });
  assert.equal(stopped.status, 1, stopped.output);
  assert.match(stopped.lines.at(-1).error.message, /maxRunAgentAttempts limit 2 reached/u);
  const resumed = cli('resume hunt-1 --state-dir "$QC_RUNS" --max-run-agent-attempts 16 --json');
  assert.equal(resumed.status, 0, resumed.output);
  assert.deepEqual(resumed.lines.at(-1).output, ['a', 'b']);
  assert.equal(resumed.lines.at(-1).usage.attempts, 3);
  assert.equal(command('git', ['status', '--porcelain'], { cwd: target }), '');
  console.log('porting reference and GitHub recipes passed');
}
try {
  for (const [index, pkg] of packages.entries()) {
    const skillRoot = join(repository, pkg, 'skills/quiet-choir');
    const directory = join(root, String(index)),
      target = join(directory, 'target'),
      state = join(directory, 'state');
    await mkdir(target, { recursive: true });
    command('git', ['init', '--quiet'], { cwd: target });
    const workflow = join(directory, 'first.workflow.mts');
    await writeFile(
      workflow,
      sourceExample(
        await example(skillRoot, 'SKILL.md', 'first-workflow'),
        join(repository, 'dist/index.js'),
      ),
    );
    const env = {
      ...process.env,
      QC_CHECKOUT: repository,
      QC_TARGET: target,
      QC_WORKFLOW: workflow,
      QC_RUNS: state,
    };
    const launch = command('sh', ['-c', await example(skillRoot, 'SKILL.md', 'golden-path')], {
      cwd: directory,
      env,
    });
    const [validatedLine] = launch.trim().split('\n');
    // The golden-path validate document stays under 3 KB (measured about 2.7 KB).
    assert.ok(
      Buffer.byteLength(validatedLine) < 3072,
      `golden-path validate --json should stay under 3 KB, was ${String(Buffer.byteLength(validatedLine))}`,
    );
    const [validated, started, inspected] = launch
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(started.kind, 'workflow.start.result');
    assert.equal(started.ok, true);
    assert.equal(started.runId, 'first');
    // inspect ran right after start and read the record (the golden path exits 0 only then).
    assert.equal(inspected.id, 'first');
    // start creates the missing state directory and its launch files owner-only.
    const launchDir = join(state, 'first', 'launch');
    assert.equal((await stat(state)).mode & 0o777, 0o700);
    assert.equal((await stat(launchDir)).mode & 0o777, 0o700);
    assert.equal(started.result, join(launchDir, '1.result.json'));
    assert.equal(started.log, join(launchDir, '1.log'));
    assert.equal((await stat(started.result)).mode & 0o777, 0o600);
    assert.equal((await stat(started.log)).mode & 0o777, 0o600);
    let saved;
    for (let tries = 0; tries < 300; tries++) {
      saved = JSON.parse(await readFile(join(state, 'first', 'run.json'), 'utf8'));
      if (saved.status !== 'running') break;
      await delay(100);
    }
    assert.equal(saved?.status, 'completed', await readFile(started.log, 'utf8'));
    assert.equal(
      saved.cwd,
      await import('node:fs/promises').then(({ realpath }) => realpath(target)),
    );
    assert.equal(validated.workflow.fingerprint, saved.workflow.fingerprint);
    assert.equal(saved.output.message, 'Hello from a durable local step.');
    assert.equal(command('git', ['status', '--porcelain'], { cwd: target }), '');
    const summary = command(
      'sh',
      ['-c', await example(skillRoot, 'references/operating-runs.md', 'jq-summary')],
      { cwd: target, env },
    );
    assert.deepEqual(JSON.parse(summary), {
      status: 'completed',
      error: null,
      counts: { completed: 1 },
      open: [],
    });
    // Only the Claude package documents the run_in_background launch and its Monitor filter.
    if (pkg === packages[1]) {
      await claudeRecipe(skillRoot, directory, target, state, env);
      await runCommandRecipe(pkg, directory, target, env);
    }

    const { loggingHarness } = await moduleExample(skillRoot, 'logging-harness', directory);
    const { resumeOrStart } = await moduleExample(skillRoot, 'resume-or-start', directory);
    const log = join(directory, 'responses.jsonl');
    const native = new CliHarness({ claudeBinary: join(repository, 'test/bin/fake-claude.mjs') });
    const harness = loggingHarness(log, native);
    assert.equal(harness.kind, native.kind);
    assert.deepEqual(harness.policyDefaults('claude'), native.policyDefaults('claude'));
    const mismatch = defineWorkflow({
      name: 'invalid-response',
      version: '1',
      input: z.object({}),
      output: z.object({ missing: z.string() }),
      async run(ctx) {
        return ctx.claude.value('ask', {
          prompt: 'Return structured data.',
          schema: z.object({ missing: z.string() }),
          // The recipe logs the text of a response, which has the answer only in this way.
          answerBy: 'native',
        });
      },
    });
    await assert.rejects(
      runWorkflow(mismatch, {
        runId: 'invalid-response',
        cwd: target,
        stateDir: state,
        input: {},
        harness,
        fingerprint: 'v1',
      }),
    );
    const raw = JSON.parse((await readFile(log, 'utf8')).trim());
    assert.equal(raw.harness, 'claude');
    assert.deepEqual(JSON.parse(raw.text), { answer: 'captured answer' });
    assert.equal(raw.usage.inputTokens, 7);
    assert.equal(raw.call.stepId, 'ask');
    assert.equal((await stat(log)).mode & 0o777, 0o600);
    const failed = await readRun({ runId: 'invalid-response', cwd: target, stateDir: state });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.steps.ask.attemptHistory[0].usage.inputTokens, 7);
    assert.equal(failed.harnesses.claude.version, '2.1.283');

    let calls = 0;
    const fake = {
      kind: 'recipe-fixture',
      async invoke(_request, { signal }) {
        signal.throwIfAborted();
        calls++;
        return {
          text: 'fixture',
          sessionId: null,
          usage: { inputTokens: null, outputTokens: null, costUsd: null },
        };
      },
    };
    let failTail = true;
    const resumable = defineWorkflow({
      name: 'resume-example',
      version: '1',
      input: z.object({ topic: z.string() }),
      output: z.string(),
      async run(ctx, input) {
        const value = await ctx.codex.value('answer', { prompt: input.topic });
        if (failTail) throw new Error('temporary tail failure');
        return value;
      },
    });
    const options = {
      runId: 'resume-example',
      cwd: target,
      stateDir: state,
      input: { topic: 'saved prompt' },
      harness: fake,
      fingerprint: 'v1',
    };
    await assert.rejects(resumeOrStart(resumable, options), /temporary tail failure/u);
    failTail = false;
    const resumed = await resumeOrStart(resumable, {
      ...options,
      input: { topic: 'must not replace saved input' },
    });
    assert.equal(resumed.output, 'fixture');
    assert.deepEqual(resumed.input, { topic: 'saved prompt' });
    assert.equal(calls, 1, 'Resume must reuse the completed agent effect');
    await resumeOrStart(resumable, options);
    assert.equal(calls, 1);
    await writeFile(join(state, 'corrupt.json'), '{broken');
    await assert.rejects(resumeOrStart(resumable, { ...options, runId: 'corrupt' }));
    assert.equal(await readFile(join(state, 'corrupt.json'), 'utf8'), '{broken');
    assert.equal(calls, 1, 'Corruption must not become a fresh run');

    // Logging failure is deliberately best effort, including after an external response succeeds.
    const noLog = loggingHarness(join(directory, 'absent-parent', 'responses.jsonl'), fake);
    const original = console.error;
    const warnings = [];
    console.error = (...args) => warnings.push(args);
    try {
      const response = await noLog.invoke(
        {
          harness: 'codex',
          options: { prompt: 'p' },
          cwd: target,
          outputSchema: null,
          call: { runId: 'r', stepId: 's', attempt: 1, idempotencyKey: 'r/s' },
        },
        { signal: new AbortController().signal },
      );
      assert.equal(response.text, 'fixture');
    } finally {
      console.error = original;
    }
    assert.equal(warnings.length, 1);
    assert.equal(command('git', ['status', '--porcelain'], { cwd: target }), '');
    console.log(
      `${pkg}: documented golden path, ${pkg === packages[1] ? 'Claude launch and Monitor, /quiet-choir:run blocks (workflow file, package with --workflow, merge-down rehearsal), ' : ''}jq, logging, and resume recipes passed`,
    );
  }
  // Both copies carry the same references (skills:check), so run these recipes once.
  await portingRecipes(join(repository, packages[1], 'skills/quiet-choir'));
} finally {
  await rm(root, { recursive: true, force: true });
}
