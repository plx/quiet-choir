// The repository's quiet-choir.json through the real CLI (#773, ADR 0073). A run says that nobody
// approved the command and stops before its first new checkout; `configuration approve` refuses
// without a terminal; after an approval, tick and resume go on; `inspect`, `workflow start` and a dry
// run show the source; --skip-config and a revoke take it away; a broken file is a usage error.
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
import { pathWithoutWaft } from './setup/fake-waft.ts';

const project = fileURLToPath(new URL('..', import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'choir-project-file-')));
const repo = join(root, 'repo');
const state = ['--state-dir', join(root, 'state')];
const log = join(root, 'hook.log');
const file = join(repo, 'quiet-choir.json');
// The approvals of this process and of the CLI are in the same temporary place.
process.env.XDG_STATE_HOME = join(root, 'xdg');
const { saveApproval } = await import('../dist/workflow/loader/approvals.js');

function git(...args) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
}
function run(status, topic, ...args) {
  const result = spawnSync(process.execPath, [join(project, 'bin/run.js'), topic, ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, PATH: pathWithoutWaft() },
  });
  assert.equal(result.error, undefined);
  assert.equal(
    result.status,
    status,
    `${topic} ${args.join(' ')}\n${result.stderr}\n${result.stdout.slice(0, 2000)}`,
  );
  return result;
}
const cli = (status, ...args) => run(status, 'workflow', ...args);
const json = (result) => JSON.parse(result.stdout);
const hooks = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
const command = `echo "$QUIET_CHOIR_STEP_ID" >> '${log}'`;
const flag = `'worktree.created=${command.replaceAll("'", "'\\''")}'`;
const configure = (value) => writeFileSync(file, JSON.stringify(value));
const inspect = (id) => cli(0, 'inspect', id, ...state).stdout;

try {
  mkdirSync(repo);
  git('init', '-q');
  configure({ version: 1, hooks: { 'worktree.created': command } });
  writeFileSync(
    join(repo, 'flow.ts'),
    `import { defineWorkflow, z } from ${JSON.stringify(join(project, 'dist/index.js'))};
export default defineWorkflow({ name: 'flow', version: '1', input: z.object({}), output: z.boolean(),
  async run(ctx) {
    const isolated = (id: string) => ctx.exec(id, ['git', 'status'], { worktree: true });
    await ctx.now('begin');
    await isolated('one');
    await ctx.sleep('nap', 1500);
    await isolated('two');
    return true;
  } });
`,
  );
  git('add', '.');
  git('commit', '-qm', 'base');

  const dry = json(cli(0, 'execute', 'flow.ts', '--dry-run', '--json', '--stub-steps', 'nap'));
  assert.ok(
    dry.warnings.includes(
      `The real run will stop at its first new checkout, until a person approves this command: ${command} (worktree.created).`,
    ),
    JSON.stringify(dry.warnings),
  );

  // It stops before the checkout, and says at the start and at the end what a person can do.
  const stopped = cli(1, 'execute', 'flow.ts', '--run-id', 'r', ...state, '--json');
  const approve = `${process.execPath} ${join(project, 'bin/run.js')} configuration approve ${repo}`;
  for (const text of [stopped.stderr, json(stopped).error.message]) {
    assert.ok(text.includes('nobody approved it on this machine'), text);
    assert.ok(text.includes(approve), text);
    assert.ok(text.includes(`--hook ${flag}`), text);
    assert.ok(text.includes('If you are an agent: do '), text);
  }
  assert.equal(JSON.stringify(json(stopped).next).includes('approve'), false);
  assert.deepEqual(hooks(), []);
  assert.ok(inspect('r').includes(`Hook worktree.created: ${command} (${file}, not approved)`));

  // The advice of the message does not help an agent: there is no terminal.
  const refused = run(1, 'configuration', 'approve', repo);
  assert.match(refused.stderr, /^Nothing was approved: there is no terminal to ask in\.\n/u);
  assert.equal(existsSync(join(root, 'xdg/quiet-choir/approvals.json')), false);

  await saveApproval(join(repo, '.git'), command);
  assert.match(run(0, 'configuration', 'approve').stdout, /^Already approved on /u);
  assert.match(
    run(0, 'configuration', 'approvals').stdout,
    /repo: echo .* \(worktree\.created, approved \d{4}-\d\d-\d\d\)/u,
  );
  const waiting = cli(75, 'resume', 'r', ...state);
  assert.match(
    waiting.stderr,
    /one: started worktree\.created: echo .*\/quiet-choir\.json, approved \d{4}-\d\d-\d\d\)/u,
  );
  assert.deepEqual(hooks(), ['one']);
  assert.match(inspect('r'), /quiet-choir\.json, approved \d{4}-\d\d-\d\d\)/u);

  // After a revoke tick leaves the run waiting, and after the approval it completes it.
  assert.match(run(0, 'configuration', 'revoke', repo).stdout, /^Removed the approval for /u);
  spawnSync('sleep', ['1.6']);
  const skipped = json(cli(75, 'tick', '--run', 'r', ...state, '--json')).skipped;
  assert.equal(skipped[0].reason, 'configuration');
  assert.ok(skipped[0].message.includes(approve), skipped[0].message);
  assert.ok(skipped[0].message.includes(join(root, 'xdg/quiet-choir/approvals.json')));

  // The notice of a run in the background is also the one of its start, with the same cause.
  await saveApproval(join(repo, '.git'), 'echo given up');
  const started = cli(0, 'start', 'flow.ts', '--run-id', 's', ...state, '--json');
  const { notices, log: runnerLog } = json(started);
  assert.equal(notices.length, 1);
  assert.ok(notices[0].includes(approve), notices[0]);
  assert.match(notices[0], /you approved another one on this machine \(echo given up, on /u);
  assert.ok(readFileSync(runnerLog, 'utf8').includes(notices[0]), notices[0]);
  assert.ok(started.stderr.includes(notices[0]), started.stderr);
  cli(1, 'inspect', 's', ...state, '--watch');

  await saveApproval(join(repo, '.git'), command);
  assert.equal(
    json(cli(0, 'tick', '--run', 'r', ...state, '--json')).resumed[0].outcome,
    'completed',
  );
  assert.deepEqual(hooks(), ['one', 'two']);

  // Without the file, for this run and its resumes.
  const skip = cli(75, 'execute', 'flow.ts', '--run-id', 'k', '--skip-config', 'project', ...state);
  assert.doesNotMatch(skip.stderr, /quiet-choir\.json/u);
  assert.ok(inspect('k').includes('Project file: skipped (--skip-config project)'));
  assert.deepEqual(
    json(cli(0, 'inspect', 'k', ...state, '--json', '--summary')).next[0].argv.slice(-2),
    ['--skip-config', 'project'],
  );
  assert.deepEqual(hooks(), ['one', 'two']);

  configure({ version: 1, '\u001b[2J': 'x' });
  const broken = cli(2, 'execute', 'flow.ts', '--run-id', 'b', ...state, '--json');
  assert.equal(json(broken).error.code, 'usage.project_config');
  assert.deepEqual(json(broken).error.details, { path: file });
  assert.ok(json(broken).error.message.includes('has the unknown key "\\u001b[2J"'));
  assert.doesNotMatch(broken.stderr, /[^\x20-\x7e\n]/u);
  assert.equal(existsSync(join(root, 'state', 'b')), false);
  console.log(
    'PASS a project command runs only with an approval, across execute, resume, tick, start, dry run and inspect',
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
