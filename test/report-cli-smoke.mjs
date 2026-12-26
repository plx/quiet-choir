// The packaged CLI ships the helper of the report tool, which a typed call answers through by default,
// and a dry run rehearses a correction (#24).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const agent = join(project, 'test/bin/report-agent.mjs');
const root = mkdtempSync(join(tmpdir(), 'choir-report-cli-'));
const stateDir = join(root, 'state');
const file = join(root, 'plan.mts');
const good = { ids: ['T1', 'T2'] };
const report = (result) => ({ call: 'report', input: { result } });
function document(status, env, ...args) {
  const result = spawnSync(
    process.execPath,
    [join(project, 'bin/run.js'), 'workflow', ...args, '--state-dir', stateDir, '--json'],
    { cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env } },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}
try {
  writeFileSync(
    file,
    `import { defineWorkflow, z } from ${JSON.stringify(join(project, 'dist/index.js'))};
const Plan = z.object({ ids: z.array(z.string()) }).superRefine((plan, context) => {
  plan.ids.forEach((id, index) => {
    if (id !== \`T\${index + 1}\`)
      context.addIssue({ code: 'custom', path: ['ids', index], message: \`\${id} should be T\${index + 1}\` });
  });
});
export default defineWorkflow({
  name: 'plan', version: '1', input: z.object({}), output: Plan,
  run: (ctx) => ctx.claude.value('plan', { prompt: 'Plan.', schema: Plan }),
});
`,
  );
  const session = {
    program: 'claude',
    turns: [{ text: 'All done.' }, report({ ids: ['T1', 'T3'] }), report(good)],
  };
  const done = document(
    0,
    { QUIET_CHOIR_FAKE_AGENT: JSON.stringify(session) },
    ...['execute', file, '--run-id', 'plan', '--full'],
    ...['--harness-config', JSON.stringify({ claudeBinary: agent })],
  );
  assert.deepEqual(done.output, good);
  const [attempt] = done.steps.plan.attemptHistory;
  assert.equal(attempt.report.rejected, 1);
  assert.equal(typeof attempt.report.accepted.at, 'string');

  const fixtures = join(root, 'fixtures.json');
  writeFileSync(
    fixtures,
    JSON.stringify({ version: 1, calls: [{ step: 'plan', reports: [{ ids: ['x'] }, good] }] }),
  );
  const dry = document(
    0,
    {},
    ...['execute', file, '--run-id', 'dry', '--dry-run', '--harness', `fixture:${fixtures}`],
  );
  assert.deepEqual(dry.run.output, good);
  assert(!dry.calls[0].plan.argv.includes('--json-schema'));
  assert(dry.calls[0].plan.argv.includes('--mcp-config'));
  assert.equal(existsSync(join(stateDir, 'dry')), false);
  console.log('Report tool CLI smoke checks passed.');
} finally {
  rmSync(root, { recursive: true, force: true });
}
