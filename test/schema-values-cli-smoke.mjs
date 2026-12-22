import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'choir-values-cli-'));
// Default run state goes under the temp root, never the developer's real XDG state.
const env = { ...process.env, XDG_STATE_HOME: join(root, 'xdg') };
delete env.QUIET_CHOIR_STATE_DIR;
const cli = (...args) =>
  spawnSync(process.execPath, [join(project, 'bin/run.js'), 'workflow', ...args], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
const header = `import { defineWorkflow,z } from ${JSON.stringify(join(project, 'dist/index.js'))};\n`;
try {
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const marker = join(root, 'imported');
  const negative = {
    widen: `defineWorkflow({name:'widen',version:'1',input:z.object({n:z.number().optional()}),output:z.object({n:z.number()}),async run(ctx,input){await ctx.sleep('wait',0);return {n:input.n};}})`,
    step: `defineWorkflow({name:'step',version:'1',input:z.object({}),output:z.number(),async run(ctx){return ctx.step('bad',{input:null,schema:z.number(),run:()=>Math.random()>0.5?1:undefined});}})`,
    unchecked: `defineWorkflow({name:'index',version:'1',input:z.object({files:z.array(z.string())}),output:z.string(),async run(ctx,input){await ctx.sleep('wait',0);return input.files[0].split('.')[0];}})`,
  };
  for (const [name, source] of Object.entries(negative)) {
    const path = join(root, `${name}.ts`);
    writeFileSync(
      path,
      `${header}import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)},'imported');\nexport default ${source};`,
    );
    const checked = cli('typecheck', path, '--json');
    assert.equal(checked.status, 4, checked.stderr);
    const failure = JSON.parse(checked.stdout).error;
    assert.equal(failure.code, 'load.typecheck');
    assert.equal(failure.details.compilerOptions.noUncheckedIndexedAccess, true);
    assert.equal(failure.details.compilerOptions.exactOptionalPropertyTypes, undefined);
    // A mismatch in the overloaded ctx.step reports TS2769 with each overload's TS2322 chain;
    // defineWorkflow has one signature since #707, so a definition error reports TS2322.
    assert.ok(
      JSON.parse(checked.stdout).diagnostics.some(
        (item) => item.code === (name === 'step' ? 2769 : name === 'unchecked' ? 2532 : 2322),
      ),
      checked.stdout,
    );
    assert.match(checked.stderr, /Compiler flags:.*--noUncheckedIndexedAccess true/u);
    const executed = cli('execute', path, '--input', '{}', '--json');
    assert.equal(executed.status, 4, executed.stderr);
    assert.equal(JSON.parse(executed.stdout).error.code, 'load.typecheck');
    assert.equal(existsSync(marker), false, 'Type failures must prevent import and execution');
  }
  const optional = join(root, 'optional.ts');
  writeFileSync(
    optional,
    `${header}
export default defineWorkflow({name:'optional',version:'1',input:z.object({note:z.string().optional()}),output:z.object({done:z.boolean(),note:z.string().optional(),verdict:z.enum(['pass','fail'])}),async run(ctx,input){
  if(Object.hasOwn(input,'note')) throw new Error('Input member was not omitted');
  const local = await ctx.step('local',{input:{note:input.note},schema:z.object({done:z.boolean(),note:z.string().optional()}),run:()=>({done:true,note:input.note})});
  if(Object.hasOwn(local,'note')) throw new Error('Step member was not omitted');
  const agent = await ctx.claude.value('agent',{prompt:'p',model:input.note,schema:z.object({verdict:z.enum(['pass','fail']),note:z.string().optional()})});
  const text = await ctx.codex.value('text',{prompt:'p'});
  if(text!=='ok') throw new Error('Expected text');
  return {done:local.done,note:input.note,verdict:agent.verdict};
}});`,
  );
  const checked = cli('typecheck', optional, '--json');
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).compilerOptions.noUncheckedIndexedAccess, true);
  const human = cli('typecheck', optional);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /Compiler flags:.*--strict true/u);
  const fixtures = join(root, 'fixtures.json');
  writeFileSync(
    fixtures,
    JSON.stringify({
      version: 1,
      calls: [
        { step: 'agent', output: { verdict: 'pass' }, usage: { costUsd: 0.01 } },
        { step: 'text', text: 'ok' },
      ],
    }),
  );
  const args = [
    'execute',
    optional,
    '--run-id',
    'optional',
    '--harness',
    `fixture:${fixtures}`,
    '--json',
    '--full',
  ];
  const executed = cli(...args, '--input', '{}');
  assert.equal(executed.status, 0, executed.stderr);
  const result = JSON.parse(executed.stdout);
  assert.deepEqual(result.output, { done: true, verdict: 'pass' });
  assert.deepEqual(result.steps.agent.output.output, { verdict: 'pass' });
  assert.equal(result.steps.agent.output.usage.costUsd, 0.01);
  const resumed = cli(...args, '--resume');
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(JSON.parse(resumed.stdout).steps, result.steps);

  // #829: raw 1 is saved as 2, which the schema would parse to 3, so an omitted input is refused by
  // every command alike, and resupplying the original one resumes with 2 and reuses the effect.
  const counter = join(root, 'counter.ts');
  const effects = join(root, 'effects');
  const ready = join(root, 'ready');
  writeFileSync(
    counter,
    `import { appendFileSync,existsSync } from 'node:fs';\n${header}
export default defineWorkflow({name:'counter',version:'1',input:z.object({n:z.number().overwrite((n)=>n+1)}),output:z.number(),async run(ctx,input){
  await ctx.step('effect',{input,schema:z.null(),run:()=>{appendFileSync(${JSON.stringify(effects)},String(input.n)+'\\n');return null;}});
  await ctx.step('tail',{input:null,schema:z.null(),run:()=>{if(!existsSync(${JSON.stringify(ready)})) throw new Error('tail');return null;}});
  return input.n;
}});`,
  );
  const stateDir = join(root, 'counter-state');
  const run = ['--run-id', 'counter', '--state-dir', stateDir, '--json'];
  const first = cli('execute', counter, ...run, '--input', '{"n":1}');
  assert.equal(first.status, 1, first.stderr);
  const saved = readFileSync(join(stateDir, 'counter', 'run.json'), 'utf8');
  assert.deepEqual(JSON.parse(saved).input, { n: 2 });
  writeFileSync(ready, '');
  const check = cli('check-resume', counter, ...run);
  assert.equal(check.status, 3, check.stderr);
  const report = JSON.parse(check.stdout);
  assert.equal(report.error.code, 'run.incompatible');
  assert.equal(report.error.details.reason, 'input_not_restorable');
  assert.equal(report.error.details.canResupplyInput, true);
  assert.match(report.error.message, /workflow execute --resume --run-id counter --input JSON/u);
  for (const args of [
    ['execute', counter, '--resume', ...run],
    ['resume', 'counter', '--state-dir', stateDir, '--json'],
  ]) {
    const refused = cli(...args);
    assert.equal(refused.status, 3, refused.stderr);
    const document = JSON.parse(refused.stdout);
    assert.equal(document.error.code, 'run.input_changed');
    assert.equal(document.error.message, report.error.message);
    assert.deepEqual(document.error.details, report.error.details);
    assert.deepEqual(document.next, report.next);
  }
  const forked = cli('execute', counter, '--fork-from', 'counter', ...run.with(1, 'fork'));
  assert.equal(forked.status, 3, forked.stderr);
  const { error, next } = JSON.parse(forked.stdout);
  assert.equal(error.code, 'run.input_changed');
  assert.match(error.message, /with --input JSON beside --fork-from counter/u);
  assert.deepEqual(next, []);
  assert.equal(existsSync(join(stateDir, 'fork', 'run.json')), false, 'No fork may be recorded');
  assert.equal(readFileSync(join(stateDir, 'counter', 'run.json'), 'utf8'), saved);
  const changed = cli('execute', counter, '--resume', ...run, '--input', '{"n":2}');
  assert.equal(changed.status, 3, changed.stderr);
  assert.equal(JSON.parse(changed.stdout).error.details.reason, undefined);

  // The printed commands run as they are once <INPUT_JSON> is the original input.
  const runnable = (entries, id) =>
    entries.map(({ argv }) =>
      argv
        .slice(argv.indexOf('workflow') + 1)
        .map((word) => ({ '<INPUT_JSON>': '{"n":1}', '<NEW_RUN_ID>': id })[word] ?? word),
    );
  const [resumeNext, forkNext] = runnable(report.next, 'fork');
  const fork = cli(...forkNext, '--json', '--full');
  assert.equal(fork.status, 0, fork.stderr);
  assert.deepEqual(JSON.parse(fork.stdout).forkedFrom.differences, []);
  const explicit = cli(...resumeNext, '--json', '--full');
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(JSON.parse(explicit.stdout).output, 2);
  assert.equal(readFileSync(effects, 'utf8'), '2\n', 'The completed effect must be reused');

  // After a code edit, a refusal of the supplied original input prints commands that supply it too.
  rmSync(ready);
  const edited = ['--run-id', 'edited', '--state-dir', stateDir, '--input', '{"n":1}', '--json'];
  assert.equal(cli('execute', counter, ...edited).status, 1);
  writeFileSync(ready, '');
  writeFileSync(counter, `${readFileSync(counter, 'utf8')}\n// Edited.\n`);
  const incompatible = cli('execute', counter, '--resume', ...edited);
  assert.equal(incompatible.status, 3, incompatible.stderr);
  const code = JSON.parse(incompatible.stdout);
  assert.equal(code.error.code, 'run.incompatible');
  assert.deepEqual(code.error.details.changed, ['code']);
  assert.equal(code.error.details.inputRequired, true);
  const [acceptNext, editedFork] = runnable(code.next, 'edited-fork');
  assert.ok(acceptNext.includes('--accept-code-change'));
  for (const command of [editedFork, acceptNext]) {
    const done = cli(...command, '--json', '--full');
    assert.equal(done.status, 0, done.stderr);
    assert.equal(JSON.parse(done.stdout).output, 2);
  }
  assert.equal(readFileSync(effects, 'utf8'), '2\n2\n', 'Both must reuse the completed effect');

  // Text output prints no details, so a refused fork's message names the member that failed.
  const named = join(root, 'named.ts');
  const write = (schema) =>
    writeFileSync(
      named,
      `${header}export default defineWorkflow({name:'named',version:'1',input:z.object({name:${schema}}),output:z.string(),async run(ctx,input){await ctx.sleep('wait',0);return input.name;}});`,
    );
  const at = ['--state-dir', stateDir];
  write('z.string()');
  assert.equal(
    cli('execute', named, '--run-id', 'named', ...at, '--input', '{"name":"x"}').status,
    0,
  );
  write('z.string().min(3)');
  const text = cli('execute', named, '--fork-from', 'named', '--run-id', 'named-fork', ...at);
  assert.equal(text.status, 2, text.stderr);
  assert.match(
    text.stderr.replace(/\s*›\s+/gu, ' '),
    /name: Too small: expected string to have >=3 characters\. No fork/u,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
