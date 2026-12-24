// The bundled packages under --require-grants --grant exec, as their READMEs describe it (#873):
// execute-epic-ticket stops at its landing child and epic-burndown at its first ticket, while a
// ticket run that ends at the pull request (`until: 'pr'`) and merge-down as its own run complete.
// Dry runs over the fixtures of packages/rehearsals/, so nothing runs and nothing is paid for. A
// refusal that goes away is a fix of #873: rehearse the landing under the flags instead, and take
// the limit out of the two READMEs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'quiet-choir-package-grants-'));

/** Dry-run a package over one of its rehearsal cases under the flags; `input` edits the case's. */
function rehearse(name, rehearsal, input) {
  const base = join(project, 'packages', 'rehearsals', name, rehearsal);
  const { status, stdout, stderr, error } = spawnSync(
    process.execPath,
    [
      join(project, 'bin/run.js'),
      'workflow',
      'execute',
      join(project, 'packages', `${name}.quiet-choir`),
      '--dry-run',
      '--harness',
      `fixture:${base}.fixtures.json`,
      '--input',
      JSON.stringify(input(JSON.parse(readFileSync(`${base}.json`, 'utf8')).input)),
      '--require-grants',
      '--grant',
      'exec',
      '--json',
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120_000 },
  );
  assert.equal(error, undefined);
  const report = JSON.parse(stdout);
  return { status, report, stderr };
}
const steps = (calls) => calls.map((call) => call.stepId);

/** The run completes with `expected` as its output status, every agent call and command answered. */
function completes(expected, ...args) {
  const { status, report, stderr } = rehearse(...args);
  assert.equal(status, 0, JSON.stringify(report.error) + stderr);
  assert.equal(report.run.output.status, expected);
  for (const entry of [...report.calls, ...report.commands])
    assert.equal(entry.outputSource, 'fixture', entry.stepId);
  return report;
}

/** The run fails because a child's `role` has no parent roster entry. */
function refused(child, role, ...args) {
  const { status, report } = rehearse(...args);
  assert.notEqual(status, 0);
  assert.match(
    report.error.message,
    new RegExp(`^Child ${child} role ${role} has no parent roster entry ${role};`, 'u'),
  );
  return report.rehearsal;
}

try {
  const ticketRoot = (input) => ({ ...input, root });

  // Everything up to the pull request runs, and is paid for, before the landing child is refused.
  const ticket = ['ticket/9/plan/first', 'ticket/9/impl/1', 'ticket/9/followups/draft'];
  const landing = refused(
    'merge-down-pr',
    'Reviewer',
    'execute-epic-ticket',
    'ready-landed',
    ticketRoot,
  );
  assert.deepEqual(steps(landing.calls), [...ticket, 'ticket/9/pr-text']);
  assert.ok(steps(landing.commands).includes('ticket/9/pr'));

  // The way around it: stop at the pull request, then land it with merge-down as its own run.
  const opened = completes('pr-open', 'execute-epic-ticket', 'ready-landed', (input) => ({
    ...ticketRoot(input),
    until: 'pr',
  }));
  assert.deepEqual(steps(opened.calls), steps(landing.calls));
  // fix-round calls every kind of merge-down agent: a reviewer, a fixer that edits and the scribe.
  const landed = completes('merged', 'merge-down', 'fix-round', ticketRoot);
  for (const step of ['review', 'fix/1/implement', 'report'])
    assert.ok(steps(landed.calls).includes(step), step);

  const burndown = refused(
    'execute-epic-ticket',
    'Planner',
    'epic-burndown',
    'closed-then-done',
    (input) => ({ ...input, ticketInput: ticketRoot(input.ticketInput) }),
  );
  assert.deepEqual(burndown.calls, []);
} finally {
  rmSync(root, { recursive: true, force: true });
}
