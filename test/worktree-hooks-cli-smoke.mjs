// The CLI prepares new checkouts (#773): --worktree-files and --hook reach a run, are saved with it,
// and are used again by tick and answer --resume and in printed resume commands. A dry run only says
// what would run, inspect names the sources and the copied files, and a run with a fixture harness
// needs neither waft nor the workflow's hook. A package whose command needs an ignored dependency
// fails in a new checkout and completes after a resume with --hook. waft is a small fake on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFakeWaft, pathWithoutWaft } from './setup/fake-waft.ts';

const project = fileURLToPath(new URL('..', import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'choir-worktree-hooks-')));
const repo = join(root, 'repo');
const stateDir = join(root, 'state');
const log = join(root, 'hook.log');
const workflow = join(repo, 'prepared.ts');
let path = await installFakeWaft(join(root, 'bin'));

function git(...args) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
function cli(status, ...args) {
  const result = spawnSync(process.execPath, [join(project, 'bin/run.js'), 'workflow', ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, PATH: path, XDG_STATE_HOME: join(root, 'xdg') },
  });
  assert.equal(result.error, undefined);
  assert.equal(
    result.status,
    status,
    `${args.join(' ')}\n${result.stderr}\n${result.stdout.slice(0, 2000)}`,
  );
  return result;
}
const json = (result) => JSON.parse(result.stdout);
const hooks = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
const workflowSource = (
  settings,
) => `import { defineWorkflow, z } from ${JSON.stringify(join(project, 'dist/index.js'))};
export default defineWorkflow({ name: 'prepared', version: '1', input: z.object({}), output: z.array(z.string()),
  ${settings}
  async run(ctx) {
    const tree = await ctx.worktree('tree');
    const read = async (id: string) =>
      (await ctx.exec.json(id, ['sh', '-c', 'printf \\'"%s"\\' "$(cat .env)$(ls from-hook)"'], { worktree: tree, schema: z.string() }));
    const first = await read('first');
    await ctx.sleep('nap', 1500);
    const second = await read('second');
    await ctx.ask('gate', { prompt: 'Go?', schema: z.boolean() });
    return [first, second, await read('third')];
  } });
`;

try {
  mkdirSync(repo);
  git('init', '-q');
  writeFileSync(join(repo, '.gitignore'), '.env\n');
  writeFileSync(join(repo, '.worktreeinclude'), '.env\n');
  writeFileSync(workflow, workflowSource(''));
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(repo, '.env'), 'secret-value');

  for (const [flags, message] of [
    [['--hook', 'npm ci'], '--hook must be EVENT=COMMAND'],
    [['--hook', 'worktree.create=npm ci'], 'unknown event \\"worktree.create\\"'],
    [['--hook', 'worktree.created=a', '--hook', 'worktree.created=b'], 'given twice'],
    [['--worktree-files', ''], '--worktree-files must be auto, off or a command.'],
  ]) {
    const refused = cli(2, 'execute', workflow, ...flags, '--state-dir', stateDir, '--json');
    assert.equal(json(refused).error.code, 'usage.flag');
    assert.ok(refused.stdout.includes(message), refused.stdout);
  }
  assert.equal(existsSync(stateDir), false);

  const hook = `echo "$QUIET_CHOIR_STEP_ID" >> '${log}'; touch from-hook`;
  // The file may follow --hook, which takes one value although it can be repeated.
  const dry = cli(
    75,
    'execute',
    '--hook',
    `worktree.created=${hook}`,
    workflow,
    '--dry-run',
    '--json',
  );
  const report = json(dry).rehearsal;
  assert.deepEqual(report.checkoutPreparation, { files: 'waft', hook });
  assert.deepEqual(report.summary.configuration, [
    { setting: 'hooks.worktree.created', source: 'flag', value: { shell: hook }, effective: true },
  ]);
  assert.match(
    dry.stderr,
    /The real run prepares each new checkout first: copy ignored files with waft, then run echo .*from-hook\. Nothing of it ran here\./u,
  );
  assert.ok(dry.stderr.includes(`Hook worktree.created: ${hook} (--hook)`), dry.stderr);
  assert.deepEqual(hooks(), []);
  assert.equal(existsSync(join(root, 'bin/waft.log')), false);

  // The handle's checkout goes when the run waits, so each part of the run prepares it once.
  const state = ['--state-dir', stateDir];
  const run = cli(
    75,
    'execute',
    '--run-id',
    'r',
    '--hook',
    `worktree.created=${hook}`,
    workflow,
    ...state,
  );
  assert.match(run.stderr, /tree: started worktree\.created: echo .* \(--hook\)/u);
  assert.match(run.stderr, /tree: finished worktree\.created in \d+\.\ds/u);
  assert.match(
    run.stderr,
    /Copied ignored files into new checkouts with waft: \.env\. Agents there can read them\./u,
  );
  assert.deepEqual(hooks(), ['tree']);
  const saved = json(cli(0, 'inspect', 'r', ...state, '--json'));
  assert.deepEqual(saved.launch.policy.hooks, { 'worktree.created': hook });
  assert.equal(JSON.stringify(saved.worktrees).includes('secret-value'), false);
  assert.deepEqual(
    json(cli(0, 'inspect', 'r', ...state, '--json', '--summary')).next[0]?.argv.slice(-2),
    ['--hook', `worktree.created=${hook}`],
  );

  spawnSync('sleep', ['1.6']);
  cli(75, 'tick', '--run', 'r', ...state);
  assert.deepEqual(hooks(), ['tree', 'second']);
  const done = cli(
    0,
    'answer',
    'r',
    'gate',
    '--json',
    'true',
    '--resume',
    '--by',
    'human:t',
    ...state,
  );
  assert.deepEqual(hooks(), ['tree', 'second', 'third'], done.stderr);
  assert.deepEqual(
    json(cli(0, 'inspect', 'r', ...state, '--json')).output,
    Array(3).fill('secret-valuefrom-hook'),
  );
  const inspected = cli(0, 'inspect', 'r', ...state).stdout;
  assert.ok(inspected.includes(`Hook worktree.created: ${hook} (--hook)`), inspected);
  assert.ok(inspected.includes('ignored files copied into it: .env'), inspected);

  // Under a fixture harness only the flags count: no waft, no hook of the workflow file.
  path = pathWithoutWaft();
  writeFileSync(workflow, workflowSource("hooks: { 'worktree.created': 'exit 1' },"));
  writeFileSync(join(root, 'fixture.json'), '{"version":1,"calls":[]}');
  const fixture = ['--harness', `fixture:${join(root, 'fixture.json')}`, ...state];
  const first = (run) => json(cli(0, 'inspect', run, ...state, '--json')).steps.first.output;
  const named = ['--harness', `codex=fixture:${join(root, 'fixture.json')}`];
  for (const [run, more] of [
    ['f', []],
    ['n', named],
  ]) {
    const bare = cli(75, 'execute', workflow, '--run-id', run, ...fixture, ...more);
    assert.match(
      bare.stderr,
      /The workflow's hook worktree\.created \(exit 1\) does not run with a fixture harness\. Pass --hook to run it\./u,
    );
    assert.doesNotMatch(bare.stderr, /started worktree\.created/u);
    assert.equal(first(run), '');
  }
  const copied = cli(
    75,
    'execute',
    workflow,
    '--run-id',
    'g',
    ...fixture,
    '--worktree-files',
    'cp "$QUIET_CHOIR_SOURCE_CHECKOUT/.env" .',
    '--hook',
    'worktree.created=touch from-hook',
  );
  assert.match(copied.stderr, /Copied ignored files into new checkouts with cp /u);
  assert.equal(first('g'), 'secret-valuefrom-hook');

  // A finished package whose command needs a dependency that Git ignores (#773). Someone who only
  // runs it passes the hook, here on the resume of a run that already failed for that reason. The
  // hook stands in for `npm ci`, which needs a registry.
  writeFileSync(join(repo, '.gitignore'), '.env\nnode_modules/\n');
  rmSync(join(repo, '.worktreeinclude'));
  mkdirSync(join(repo, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 42;\n');
  writeFileSync(join(repo, 'a.cjs'), "console.log(require('dep'));\n");
  git('add', '.');
  git('commit', '-qm', 'needs a dependency');
  const pack = join(root, 'verify.quiet-choir');
  const engine = JSON.stringify(join(project, 'dist/index.js'));
  mkdirSync(pack);
  writeFileSync(join(pack, 'package.json'), '{"type":"module"}');
  writeFileSync(
    join(pack, 'verify.ts'),
    `import { defineWorkflow, z } from ${engine};
export default defineWorkflow({ name: 'verify', version: '1',
  input: z.object({ command: z.string() }), output: z.number(),
  run: (ctx, { command }) =>
    ctx.exec.json('verify', { shell: command }, { worktree: true, schema: z.number() }) });
`,
  );
  writeFileSync(
    join(pack, 'package.ts'),
    `import { definePackage } from ${engine};
import verify from './verify.js';
export default definePackage({ root: import.meta.dirname, name: 'verify', version: '1',
  description: 'Verify', whenToUse: 'In this smoke', workflows: [verify], entry: verify });
`,
  );
  cli(
    1,
    'execute',
    pack,
    '--run-id',
    'p',
    '--input',
    JSON.stringify({ command: `'${process.execPath}' a.cjs` }),
    ...state,
  );
  assert.match(json(cli(0, 'inspect', 'p', ...state, '--json')).error, /Cannot find module 'dep'/u);
  cli(
    0,
    'resume',
    'p',
    '--hook',
    'worktree.created=cp -R "$QUIET_CHOIR_SOURCE_CHECKOUT/node_modules" .',
    ...state,
  );
  assert.equal(json(cli(0, 'inspect', 'p', ...state, '--json')).output, 42);

  const startHelp = cli(0, 'start', '--help').stdout;
  assert.match(startHelp, /--worktree-files/u);
  assert.match(startHelp, /--hook/u);
  console.log(
    'PASS ignored files and a hook prepare new checkouts across execute, tick and answer --resume, dry run, inspect, fixture runs and a package',
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
