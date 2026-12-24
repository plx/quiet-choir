// The bundled packages under --require-grants --grant exec, as their READMEs describe it (#873):
// execute-epic-ticket lands a ticket through its merge-down child, epic-burndown runs tickets, and
// merge-down completes as its own run. The packages' roster entries have a shell, and each of their
// calls adds a directory, so only the run-wide grant covers them; a run with the named grants alone
// is refused at the first agent call. Dry runs over the fixtures of packages/rehearsals/, so
// nothing runs and nothing is paid for.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'quiet-choir-package-grants-'));

/** Dry-run a package over one of its rehearsal cases under the flags; `input` edits the case's. */
function rehearse(name, rehearsal, input, grants = ['exec']) {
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
      ...grants.flatMap((grant) => ['--grant', grant]),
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

try {
  const ticketRoot = (input) => ({ ...input, root });

  // The landing child has entries that the ticket package does not (Reviewer, Judge), and wider
  // rules for the ones that both have.
  const ticket = completes('landed', 'execute-epic-ticket', 'ready-landed', ticketRoot);
  for (const step of ['ticket/9/plan/first', 'ticket/9/impl/1', 'land/review', 'land/report'])
    assert.ok(steps(ticket.calls).includes(step), step);

  // fix-round calls every kind of merge-down agent: a reviewer, a fixer that edits and the scribe.
  const landed = completes('merged', 'merge-down', 'fix-round', ticketRoot);
  for (const step of ['review', 'fix/1/implement', 'report'])
    assert.ok(steps(landed.calls).includes(step), step);

  // The parent has no roster at all, so every entry of its children rests on the run-wide grant.
  const burndown = completes('epic-done', 'epic-burndown', 'closed-then-done', (input) => ({
    ...input,
    ticketInput: ticketRoot(input.ticketInput),
  }));
  assert.ok(steps(burndown.calls).length > 0);

  // Named grants cover the entries, but not the state directory that each call adds.
  const named = rehearse('execute-epic-ticket', 'ready-landed', ticketRoot, [
    'Planner',
    'Skeptic',
    'Mechanic',
    'Surgeon',
    'Scribe',
  ]);
  assert.notEqual(named.status, 0);
  assert.match(
    named.report.error.message,
    /: Role Planner requires exec access for call-site capability overrides, .* Retry with --grant exec or --grant all\.$/u,
  );
  assert.equal(named.report.rehearsal.calls.length, 0);
} finally {
  rmSync(root, { recursive: true, force: true });
}
