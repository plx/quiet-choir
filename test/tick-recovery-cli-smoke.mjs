import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readRun } from '../dist/index.js';
import { formatArgv } from '../dist/workflow/runtime/commands.js';
import { lifetimeCap } from './setup/hang.ts';

// Tick recovers runs whose owner process died, and stops after three recoveries without progress.
const repository = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'choir-tick-recovery-cli-'));
const stateDir = join(root, 'state');
const cliPath = join(repository, 'bin/run.js');
const dist = JSON.stringify(join(repository, 'dist/index.js'));
const cliArgs = (args) => [cliPath, 'workflow', ...args, '--state-dir', stateDir];
function command(...args) {
  const result = spawnSync(process.execPath, cliArgs(args), {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(result.error, undefined);
  return result;
}
function document(expected, ...args) {
  const result = command(...args);
  assert.equal(result.status, expected, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}
/** A CLI invocation that must die by SIGKILL, from the test or from its own workflow step. */
function killed(...args) {
  const result = command(...args);
  assert.equal(result.signal, 'SIGKILL', result.stderr || result.stdout);
}
async function until(condition, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await delay(25);
  }
}
const marker = (name, kind) => join(root, `${name}-${kind}`);
/**
 * Tick run `runId` until a deadline passes while its long step runs, and return the output of that
 * tick. The step creates its `started` marker first. On a loaded machine the deadline can pass before
 * that. Such a tick leaves the run due, so the next one gets twice the time. With `finish`, the step
 * must go on after the deadline, and its `gate` marker then ends it.
 */
async function tickPastDeadline(runId, { finish, args = [] }) {
  for (let seconds = 5; seconds <= 80; seconds *= 2) {
    const timeout = ['--timeout', `${String(seconds)}s`, '--claim-margin', '0ms'];
    const tick = spawn(process.execPath, cliArgs(['tick', '--run', runId, ...timeout, ...args]), {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    tick.stdout.setEncoding('utf8').on('data', (chunk) => {
      out += chunk;
    });
    tick.stderr.setEncoding('utf8').on('data', (chunk) => {
      err += chunk;
    });
    const exit = once(tick, 'close');
    const exited = () => tick.exitCode !== null;
    await until(
      () => err.includes(`Tick timeout reached while run ${runId} was active.`) || exited(),
      'the tick deadline',
      seconds * 1000 + 30_000,
    );
    await until(() => existsSync(marker(runId, 'started')) || exited(), 'the step or the end');
    const started = existsSync(marker(runId, 'started'));
    if (started && finish) {
      assert.ok(!exited(), err || out);
      writeFileSync(marker(runId, 'gate'), 'go');
    }
    const [code] = await exit;
    assert.equal(code, 75, err || out);
    if (started) return out;
  }
  throw new Error('The step never started before the tick deadline.');
}
/** Every file under a run directory, to prove that a tick changed nothing. */
function runBytes(runId) {
  const base = join(stateDir, runId);
  const files = {};
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else files[relative(base, path)] = readFileSync(path, 'utf8');
    }
  };
  visit(base);
  return files;
}

try {
  // Part 1: SIGKILL the tick process while its resumed step runs; the next tick recovers the run.
  const started = join(root, 'started.txt');
  const go = join(root, 'go.txt');
  const slowFile = join(root, 'slow.mts');
  writeFileSync(
    slowFile,
    `import { defineWorkflow, z } from ${dist};
import { appendFileSync, existsSync } from 'node:fs';
export default defineWorkflow({ name: 'slow', version: '1', input: z.object({}), output: z.string(),
  async run(ctx) {
    await ctx.sleep('nap', 1500);
    return ctx.step('slow', { input: null, schema: z.string(), run: async () => {
      appendFileSync(${JSON.stringify(started)}, 'started\\n');
      const deadline = Date.now() + 60000;
      while (!existsSync(${JSON.stringify(go)})) {
        if (Date.now() > deadline) throw new Error('go file never appeared');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return 'done';
    } });
  } });`,
  );
  const suspended = document(75, 'execute', slowFile, '--run-id', 'R', '--json', '--full');
  assert.equal(suspended.kind, 'workflow.run.suspended');
  const wakeAt = suspended.run.nextWakeAt;
  assert.ok(wakeAt);
  await delay(Math.max(0, wakeAt - Date.now() + 100));
  const doomed = spawn(process.execPath, cliArgs(['tick', '--run', 'R', '--json']), {
    cwd: root,
    stdio: 'ignore',
  });
  const exited = once(doomed, 'exit');
  await until(() => existsSync(started), 'the resumed step to start');
  doomed.kill('SIGKILL');
  const [, signal] = await exited;
  assert.equal(signal, 'SIGKILL');
  assert.equal((await readRun({ stateDir, runId: 'R' })).status, 'running');
  assert.ok(statSync(join(stateDir, 'R', 'lock')).isDirectory());
  assert.equal(document(0, 'inspect', 'R', '--json', '--summary').status, 'stale');
  writeFileSync(go, 'go');
  const recovered = document(0, 'tick', '--run', 'R', '--json');
  assert.deepEqual(recovered.resumed, [{ runId: 'R', outcome: 'completed' }]);
  assert.deepEqual(recovered.skipped, []);
  const completed = await readRun({ stateDir, runId: 'R' });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.output, 'done');
  assert.equal(completed.staleRecovery, undefined);

  // Part 2: a step that SIGKILLs its own process on every attempt, across separate processes.
  const crash = join(root, 'crash.flag');
  const crashFile = join(root, 'crash.mts');
  const imports = join(root, 'imports.txt');
  writeFileSync(crash, 'crash');
  writeFileSync(
    crashFile,
    `import { defineWorkflow, z } from ${dist};
import { appendFileSync, existsSync } from 'node:fs';
appendFileSync(${JSON.stringify(imports)}, 'import\\n');
export default defineWorkflow({ name: 'crash', version: '1', input: z.object({}), output: z.null(),
  async run(ctx) {
    await ctx.step('before', { input: null, schema: z.null(), run: () => null });
    return ctx.step('crash', { input: null, schema: z.null(), run: () => {
      if (existsSync(${JSON.stringify(crash)})) process.kill(process.pid, 'SIGKILL');
      return null;
    } });
  } });`,
  );
  killed('execute', crashFile, '--run-id', 'C', '--json');
  const crashed = await readRun({ stateDir, runId: 'C' });
  assert.equal(crashed.status, 'running');
  assert.equal(crashed.staleRecovery, undefined);
  assert.equal(crashed.steps.before.status, 'completed');
  for (const count of [1, 2, 3]) {
    killed('tick', '--run', 'C', '--json');
    const saved = await readRun({ stateDir, runId: 'C' });
    assert.equal(saved.status, 'running');
    assert.equal(saved.staleRecovery?.count, count);
    assert.equal(saved.staleRecovery?.completedSteps, 1);
  }
  const before = runBytes('C');
  const importsBefore = readFileSync(imports, 'utf8');
  assert.equal(importsBefore, 'import\n'.repeat(4));
  const capped = document(1, 'tick', '--run', 'C', '--json');
  assert.deepEqual(capped.resumed, []);
  assert.equal(capped.skipped.length, 1);
  const [skipped] = capped.skipped;
  assert.equal(skipped.runId, 'C');
  assert.equal(skipped.reason, 'crash-loop');
  assert.match(skipped.message, /cap 3/u);
  const resume = formatArgv([
    process.execPath,
    realpathSync(cliPath),
    'workflow',
    'resume',
    'C',
    '--state-dir',
    stateDir,
  ]);
  assert.ok(skipped.message.includes(`run ${resume} to retry`), skipped.message);
  assert.deepEqual(runBytes('C'), before);
  assert.equal(readFileSync(imports, 'utf8'), importsBefore);

  rmSync(crash);
  const resumed = document(0, 'resume', 'C', '--json');
  assert.equal(resumed.status, 'completed');
  assert.equal((await readRun({ stateDir, runId: 'C' })).staleRecovery, undefined);

  // Parts 3 and 4 share a workflow whose `held` step honours its abort signal until a gate opens.
  const heldFile = join(root, 'held.mts');
  writeFileSync(
    heldFile,
    `import { defineWorkflow, z } from ${dist};
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const root = ${JSON.stringify(root)};
${lifetimeCap}
export default defineWorkflow({ name: 'held', version: '1',
  input: z.object({ name: z.string(), nap: z.number() }), output: z.string(),
  async run(ctx, input) {
    const file = (kind: string) => join(root, input.name + '-' + kind);
    if (input.nap > 0) await ctx.sleep('nap', input.nap);
    await ctx.step('before', { input: null, schema: z.null(), run: () => {
      appendFileSync(file('before'), 'before\\n');
      return null;
    } });
    return ctx.step('held', { input: null, schema: z.string(), run: async ({ signal }) => {
      appendFileSync(file('started'), 'started\\n');
      while (!existsSync(file('gate'))) await delay(25, undefined, { signal });
      return 'done';
    } });
  } });`,
  );

  // Part 3: a SIGTERM'd execute saves a resumable suspension and exits 130; tick completes it.
  const term = spawn(
    process.execPath,
    cliArgs([
      'execute',
      heldFile,
      '--run-id',
      'S',
      '--input',
      '{"name":"S","nap":0}',
      '--json',
      '--full',
    ]),
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let termOut = '';
  let termErr = '';
  term.stdout.setEncoding('utf8').on('data', (chunk) => {
    termOut += chunk;
  });
  term.stderr.setEncoding('utf8').on('data', (chunk) => {
    termErr += chunk;
  });
  const termExit = once(term, 'close');
  await until(
    () => existsSync(marker('S', 'started')) || term.exitCode !== null,
    'the held step to start',
  );
  assert.ok(existsSync(marker('S', 'started')), termErr || termOut);
  term.kill('SIGTERM');
  const [termCode] = await termExit;
  assert.equal(termCode, 130, termErr);
  const interrupted = JSON.parse(termOut);
  assert.equal(interrupted.error.code, 'workflow.interrupted');
  assert.equal(interrupted.run.status, 'suspended');
  assert.equal(interrupted.run.interruptedBy.reason, 'Workflow interrupted by SIGTERM.');
  assert.equal(interrupted.run.steps.before.status, 'completed');
  writeFileSync(marker('S', 'gate'), 'go');
  const afterSignal = document(0, 'tick', '--run', 'S', '--json');
  assert.deepEqual(afterSignal.resumed, [{ runId: 'S', outcome: 'completed' }]);
  assert.equal(readFileSync(marker('S', 'before'), 'utf8'), 'before\n');
  const signalled = await readRun({ stateDir, runId: 'S' });
  assert.equal(signalled.output, 'done');
  assert.equal(signalled.interruptedBy, undefined);

  // Part 4: tick's own --timeout interrupts the held step; the run stays resumable.
  const parked = document(
    75,
    'execute',
    heldFile,
    '--run-id',
    'T',
    '--input',
    '{"name":"T","nap":1500}',
    '--json',
    '--full',
  );
  await delay(Math.max(0, parked.run.nextWakeAt - Date.now() + 100));
  const timedOut = JSON.parse(await tickPastDeadline('T', { finish: false, args: ['--json'] }));
  assert.equal(timedOut.resumed.length, 1);
  const [entry] = timedOut.resumed;
  assert.equal(entry.outcome, 'suspended');
  assert.equal(entry.message, 'Tick timeout reached.');
  assert.ok(entry.nextWakeAt <= Date.now());
  const summary = document(0, 'inspect', 'T', '--json', '--summary');
  assert.equal(summary.status, 'suspended');
  assert.equal(summary.interruptedBy.reason, 'Tick timeout reached.');
  writeFileSync(marker('T', 'gate'), 'go');
  const afterTimeout = document(0, 'tick', '--run', 'T', '--json');
  assert.deepEqual(afterTimeout.resumed, [{ runId: 'T', outcome: 'completed' }]);
  assert.equal(readFileSync(marker('T', 'before'), 'utf8'), 'before\n');

  // Part 5: a command that runs at tick's --timeout finishes, and the next tick goes on after it.
  const suiteFile = join(root, 'suite.mts');
  const hold = `const fs = require('node:fs');
${lifetimeCap}
fs.appendFileSync(${JSON.stringify(marker('U', 'started'))}, 'started;');
setInterval(() => { if (fs.existsSync(${JSON.stringify(marker('U', 'gate'))})) process.exit(0); }, 25);`;
  writeFileSync(
    suiteFile,
    `import { defineWorkflow, z } from ${dist};
export default defineWorkflow({ name: 'suite', version: '1', input: z.object({}), output: z.string(),
  async run(ctx) {
    await ctx.sleep('nap', 1500);
    await ctx.exec('suite', [process.execPath, '-e', ${JSON.stringify(hold)}]);
    return ctx.step('report', { input: null, schema: z.string(), run: () => 'reported' });
  } });`,
  );
  const napping = document(75, 'execute', suiteFile, '--run-id', 'U', '--json', '--full');
  await delay(Math.max(0, napping.run.nextWakeAt - Date.now() + 100));
  const longOut = await tickPastDeadline('U', { finish: true });
  assert.match(
    longOut,
    /^U: suspended: Tick timeout reached\. \(next wake [^)]+\); ran [0-9]+m?s past --timeout to let suite finish$/mu,
  );
  const afterSuite = document(0, 'tick', '--run', 'U', '--json');
  assert.deepEqual(afterSuite.resumed, [{ runId: 'U', outcome: 'completed' }]);
  assert.equal(readFileSync(marker('U', 'started'), 'utf8'), 'started;');
  console.log(
    'Tick recovery CLI: a SIGKILLed tick is recovered by the next tick, a crash loop stops at the persisted cap until an explicit resume, signal or tick-timeout interruptions resume on the next tick, and a command that runs at the timeout finishes.',
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
