import { readRunSync } from '../dist/workflow/runtime/store.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { groupState, processIdentity } from '../dist/processes/identity.js';
import { cappedHang } from './setup/hang.ts';

if (process.platform === 'win32') {
  console.log('SKIP POSIX signal/group CLI fixtures on Windows');
  process.exit(0);
}
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const directory = mkdtempSync(join(tmpdir(), 'choir-process-cli-'));
const bin = join(directory, 'bin');
const state = join(directory, 'state');
const file = join(directory, 'workflow.ts');
const runners = new Set();
const allPids = new Map();
const envFor = (runId, mode = 'hang') => ({
  ...process.env,
  PATH: `${bin}${delimiter}${process.env.PATH}`,
  QC_PROCESS_RUN: runId,
  QC_PROCESS_MODE: mode,
  QC_PROCESS_STATE: state,
});
const cli = (args, env = process.env) =>
  spawnSync(process.execPath, [join(root, 'bin/run.js'), 'workflow', ...args], {
    cwd: directory,
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
const argsFor = (runId, grace = '200') => [
  'execute',
  file,
  '--state-dir',
  state,
  '--run-id',
  runId,
  '--max-agents',
  '3',
  '--kill-grace-ms',
  grace,
  '--json',
];
const calls = (runId) => {
  const path = join(directory, `${runId}.calls`);
  return existsSync(path)
    ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
    : [];
};
async function waitFor(fn, context, budget = 40_000) {
  const until = performance.now() + budget;
  while (performance.now() < until) {
    if (fn()) return;
    await delay(25);
  }
  throw new Error(`Timed out: ${context}`);
}
function start(runId, grace = '200', extra = []) {
  const child = spawn(
    process.execPath,
    [join(root, 'bin/run.js'), 'workflow', ...argsFor(runId, grace), ...extra],
    { cwd: directory, env: envFor(runId), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return observeRunner(child);
}
function observeRunner(child) {
  runners.add(child);
  let stdout = '',
    stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (data) => {
    stdout += data;
  });
  child.stderr.on('data', (data) => {
    stderr += data;
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      runners.delete(child);
      resolve({ code, signal, stdout, stderr });
    });
  });
  return { child, done, stderr: () => stderr };
}
// 'unknown' is a failed observation (for example a slow ps under load), not a state: re-read until
// every reading is definite. A definite wrong reading fails at once, so each check stays as strict
// as a single read. The 10 s budget only bounds a host where ps keeps failing; a healthy read takes
// milliseconds.
async function expectGroups(records, expected, context, budget = 10_000) {
  const until = performance.now() + budget;
  for (;;) {
    const states = records.map(({ pid }) => groupState({ pid, pgid: pid }));
    const wrong = records.filter((_, index) => !['unknown', expected].includes(states[index]));
    const summary = records.map(({ pid }, index) => `${pid}=${states[index]}`).join(', ');
    if (wrong.length) throw new Error(`${context}: groups not ${expected} (${summary})`);
    if (!states.includes('unknown')) return;
    if (performance.now() >= until)
      throw new Error(`${context}: groups not ${expected} within ${budget} ms (${summary})`);
    await delay(25);
  }
}
// The same treatment for a live inspect: re-run it while any ownership state is 'unknown'.
async function inspectOwnership(runId, budget = 10_000) {
  const until = performance.now() + budget;
  for (;;) {
    const result = cli(['inspect', runId, '--state-dir', state, '--json']);
    assert.equal(result.status, 0, result.stderr);
    const { ownership } = JSON.parse(result.stdout);
    const states = [ownership.owner.state, ...ownership.processes.map((entry) => entry.state)];
    if (!states.includes('unknown')) return ownership;
    if (performance.now() >= until)
      throw new Error(`${runId}: inspect ownership still unknown after ${budget} ms (${states})`);
    await delay(25);
  }
}
// And for --kill-orphans: recovery refuses when it cannot observe one of the orphans, so repeat it
// while its refusal names an 'unknown' one. The others may still be 'alive' then, as they should be.
// Anything else, such as a refusal over orphans that are all 'alive', is returned at once.
async function recoverOrphans(args, env, budget = 10_000) {
  const until = performance.now() + budget;
  for (;;) {
    const result = cli(args, env);
    if (result.status !== 3 || performance.now() >= until) return result;
    const { error } = JSON.parse(result.stdout);
    if (error.code !== 'run.orphans') return result;
    if (!error.details.processes.some((entry) => entry.state === 'unknown')) return result;
    await delay(25);
  }
}
async function ready(runId) {
  await waitFor(() => calls(runId).length === 3, `${runId}: three recorded live agents`);
  const records = calls(runId);
  records.forEach(({ pid, osStartTime }) => allPids.set(pid, osStartTime));
  for (const call of records)
    assert.equal(call.registered, true, 'task input arrived before durable process registration');
  await expectGroups(records, 'alive', `${runId}: ready`);
  return records;
}
function gone(records) {
  return records.every(({ pid }) => groupState({ pid, pgid: pid }) === 'dead');
}
try {
  mkdirSync(bin);
  mkdirSync(join(directory, 'node_modules'));
  symlinkSync(root, join(directory, 'node_modules/quiet-choir'));
  symlinkSync(join(root, 'node_modules/@types'), join(directory, 'node_modules/@types'));
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}');
  writeFileSync(
    join(bin, 'claude'),
    `#!/usr/bin/env node
import fs from 'node:fs';import path from 'node:path';
import {groupState} from ${JSON.stringify(pathToFileURL(join(root, 'dist/processes/identity.js')).href)};
if(process.argv.includes('--version')){console.log('2.1.283');process.exit(0);}
process.on('SIGTERM',()=>{});
process.stdin.resume();process.stdin.on('end',()=>{
 const run=process.env.QC_PROCESS_RUN;
 const record=JSON.parse(fs.readFileSync(path.join(process.env.QC_PROCESS_STATE,run+'/lock/processes/'+process.pid+'.json'),'utf8'));
 if(process.env.QC_PROCESS_MODE==='finish'&&fs.existsSync(run+'.calls')) {
  const old=fs.readFileSync(run+'.calls','utf8').trim().split('\\n').map(JSON.parse).filter(call=>call.mode==='hang');
  // Re-read an 'unknown' (failed) observation for up to 10 s, like the smoke's expectGroups.
  const settled=(pid)=>{const until=Date.now()+10000;let state;while((state=groupState({pid,pgid:pid}))==='unknown'&&Date.now()<until)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);return state;};
  if(old.some(({pid})=>settled(pid)!=='dead'))throw Error('Replacement started before original processes stopped');
 }
 fs.appendFileSync(run+'.calls',JSON.stringify({pid:process.pid,osStartTime:record.osStartTime,mode:process.env.QC_PROCESS_MODE,registered:record.runId===run&&record.stepId.startsWith('agents/')&&record.attempt>=1})+'\\n');
 if(process.env.QC_PROCESS_MODE==='finish'){console.log(JSON.stringify({type:'result',subtype:'success',result:'ok'}));process.exit(0);}
 ${cappedHang}
});`,
    { mode: 0o700 },
  );
  writeFileSync(
    file,
    `import {defineWorkflow,z} from 'quiet-choir';import {appendFileSync} from 'node:fs';
appendFileSync('imports','import\\n');
export default defineWorkflow({name:'process-lifecycle-cli',version:'1',input:z.object({}),output:z.number(),async run(ctx){
 await ctx.map('agents',[0,1,2],{concurrency:3},()=>ctx.claude.text('ask',{prompt:'x',timeoutMs:120000}));return 3;
}});`,
  );
  for (const value of ['0', '-1', '1.5', '2147483648', 'NaN', '1e3']) {
    const bad = cli(['execute', file, '--kill-grace-ms', value]);
    assert.equal(bad.status, 2, bad.stderr);
    assert.equal(existsSync(join(directory, 'imports')), false);
  }
  const killed = start('killed');
  const original = await ready('killed');
  const active = await inspectOwnership('killed');
  assert.equal(active.owner.state, 'alive');
  assert.equal(active.processes.filter((p) => p.state === 'alive').length, 3);
  killed.child.kill('SIGKILL');
  assert.equal((await killed.done).signal, 'SIGKILL');
  const checkpoint = readFileSync(join(state, 'killed', 'run.json'), 'utf8');
  const journal = readFileSync(join(state, 'killed', 'journal.jsonl'), 'utf8');
  const committed = readRunSync({ stateDir: state, runId: 'killed' });
  const inspect = cli(['inspect', 'killed', '--state-dir', state]);
  assert.equal(inspect.status, 0, inspect.stderr);
  assert.match(inspect.stdout, /^Run killed: stale /);
  assert.match(inspect.stdout, /Owner: pid \d+ \(dead\)/);
  for (const { pid } of original)
    assert.match(inspect.stdout, new RegExp(`pid ${pid} .*step agents/`));
  const refused = cli([...argsFor('killed'), '--resume', '--full'], envFor('killed', 'finish'));
  assert.equal(refused.status, 3, refused.stderr);
  assert.equal(JSON.parse(refused.stdout).error.code, 'run.orphans');
  assert.deepEqual(JSON.parse(refused.stdout).run, committed);
  assert.match(refused.stderr, /live or unverified harness processes/);
  assert.equal(calls('killed').length, 3);
  assert.equal(readFileSync(join(state, 'killed', 'run.json'), 'utf8'), checkpoint);
  assert.equal(readFileSync(join(state, 'killed', 'journal.jsonl'), 'utf8'), journal);
  const recovered = await recoverOrphans(
    [...argsFor('killed'), '--resume', '--kill-orphans', '--full'],
    envFor('killed', 'finish'),
  );
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).output, 3);
  assert.equal(calls('killed').length, 6);
  await expectGroups(original, 'dead', 'killed: orphans after --kill-orphans');
  assert.equal(existsSync(join(state, 'killed', 'lock')), false);
  for (const step of Object.values(JSON.parse(recovered.stdout).steps))
    assert.equal(step.attemptHistory.at(-1).policy.killGraceMs, 200);

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const id = signal.toLowerCase();
    const running = start(id);
    const records = await ready(id);
    running.child.kill(signal);
    const result = await running.done;
    assert.equal(result.code, 130, result.stderr);
    assert.match(result.stderr, /Send again to force/);
    await expectGroups(records, 'dead', `${id}: after first signal exit`);
    const record = readRunSync({ stateDir: state, runId: id });
    // A first signal saves a resumable suspension; the in-flight steps are still cancelled.
    assert.equal(record.status, 'suspended');
    assert.equal(record.interruptedBy.reason, `Workflow interrupted by ${signal}.`);
    assert.ok(Object.values(record.steps).every((step) => step.status === 'cancelled'));
    assert.equal(existsSync(join(state, id, 'lock')), false);
  }

  const forced = start('forced', '20000');
  const forcing = await ready('forced');
  forced.child.kill('SIGINT');
  await waitFor(
    () => forced.stderr().includes('Send again to force'),
    'first interrupt diagnostic',
  );
  await expectGroups(forcing, 'alive', 'forced: still alive after the first signal');
  const begin = performance.now();
  forced.child.kill('SIGHUP');
  assert.equal((await forced.done).code, 130);
  await waitFor(() => gone(forcing), 'second signal kills every tracked group', 2500);
  assert.ok(performance.now() - begin < 2500);
  // Hard exit preserves ownership. A subsequent resume can clear dead records without an orphan override.
  const resumed = cli([...argsFor('forced'), '--resume'], envFor('forced', 'finish'));
  assert.equal(resumed.status, 0, resumed.stderr);

  const closed = start('closed');
  const closedRecords = await ready('closed');
  closed.child.stderr.destroy();
  closed.child.stdout.destroy();
  closed.child.kill('SIGHUP');
  assert.equal((await closed.done).code, 130);
  await expectGroups(closedRecords, 'dead', 'closed: after exit with closed pipes');
  assert.equal(existsSync(join(state, 'closed', 'lock')), false);
  const doctorBinary = join(bin, 'doctor-harness');
  writeFileSync(
    doctorBinary,
    `#!/usr/bin/env node
import fs from 'node:fs';
import {processIdentity} from ${JSON.stringify(pathToFileURL(join(root, 'dist/processes/identity.js')).href)};
process.on('SIGTERM',()=>{});
fs.appendFileSync(process.env.QC_PROCESS_RUN+'.calls',JSON.stringify({pid:process.pid,osStartTime:processIdentity(process.pid)?.start??null})+'\\n');
${cappedHang}`,
    { mode: 0o700 },
  );
  for (const forced of [false, true]) {
    const id = forced ? 'doctor-force' : 'doctor-hup';
    const doctor = observeRunner(
      spawn(
        process.execPath,
        [
          join(root, 'bin/run.js'),
          'configuration',
          'doctor',
          '--harness',
          'claude',
          '--claude-binary',
          doctorBinary,
          '--json',
        ],
        {
          cwd: directory,
          env: envFor(id),
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      ),
    );
    await waitFor(() => calls(id).length === 1, `${id}: probe startup`);
    const records = calls(id);
    records.forEach(({ pid, osStartTime }) => allPids.set(pid, osStartTime));
    doctor.child.kill('SIGHUP');
    await waitFor(() => doctor.stderr().includes('Doctor interrupted'), `${id}: first signal`);
    const begin = performance.now();
    if (forced) doctor.child.kill('SIGINT');
    assert.equal((await doctor.done).code, 130);
    await waitFor(() => gone(records), `${id}: probe reaped`, 1500);
    if (forced) assert.ok(performance.now() - begin < 1500);
  }
  console.log(
    'PASS CLI SIGKILL orphan refusal/recovery, live/stale inspection, all first signals, forced second signal, dead terminal, configurable cleanup grace, and doctor probe signals',
  );
} finally {
  for (const child of runners) child.kill('SIGKILL');
  // Read every fixture ledger, including a setup failure before ready() returned.
  for (const id of [
    'killed',
    'sigint',
    'sigterm',
    'sighup',
    'forced',
    'closed',
    'doctor-hup',
    'doctor-force',
  ])
    for (const { pid, osStartTime } of calls(id)) allPids.set(pid, osStartTime);
  for (const [pid, start] of allPids) {
    if (!start || processIdentity(pid)?.start !== start) continue;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* owned fixture already reaped */
    }
  }
  rmSync(directory, { recursive: true, force: true });
}
