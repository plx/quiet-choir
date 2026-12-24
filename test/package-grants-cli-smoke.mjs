// The bundled packages under --require-grants --grant exec, as their READMEs describe it (#873):
// execute-epic-ticket lands a ticket through its merge-down child, epic-burndown runs tickets and
// lands one two children down, and merge-down completes as its own run. The packages' roster
// entries have a shell, and each of their calls adds a directory, so only the run-wide grant covers
// them; a run with the named grants alone is refused at the first agent call. Dry runs over the
// fixtures of packages/rehearsals/, so nothing runs and nothing is paid for.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('..', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'quiet-choir-package-grants-'));

const rehearsals = join(project, 'packages', 'rehearsals');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/**
 * Dry-run a package over one of its rehearsal cases, or a case at an absolute path, under the
 * flags; `input` edits the case's.
 */
function rehearse(name, rehearsal, input, { grants = ['exec'], flags = [] } = {}) {
  const base = resolve(rehearsals, name, rehearsal);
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
      JSON.stringify(input(readJson(`${base}.json`).input)),
      '--require-grants',
      ...grants.flatMap((grant) => ['--grant', grant]),
      ...flags,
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

  // The whole chain: the ticket case that lands, as the first run of a burndown. Its landing child
  // has a Reviewer, which the ticket package lacks, and the operator's limits still reach it.
  const landing = join(root, 'landing');
  const { input } = readJson(join(rehearsals, 'execute-epic-ticket', 'ready-landed.json'));
  const fixtures = readJson(join(rehearsals, 'execute-epic-ticket', 'ready-landed.fixtures.json'));
  for (const rule of [...fixtures.calls, ...fixtures.exec]) rule.step = `run/1/${rule.step}`;
  writeFileSync(
    `${landing}.json`,
    JSON.stringify({ input: { ticketInput: input, maxTickets: 1 } }),
  );
  writeFileSync(`${landing}.fixtures.json`, JSON.stringify(fixtures));
  const chain = completes(
    'max-tickets',
    'epic-burndown',
    landing,
    (value) => ({ ...value, ticketInput: ticketRoot(value.ticketInput) }),
    { flags: ['--profile', '*.maxBudgetUsd=1'] },
  );
  assert.equal(chain.run.output.runs[0].status, 'landed');
  for (const step of ['run/1/ticket/9/impl/1', 'run/1/land/review', 'run/1/land/report'])
    assert.ok(steps(chain.calls).includes(step), step);
  // Codex has no dollar limit. Its one call is the local review of the landing.
  for (const call of chain.calls)
    assert.equal(call.limits.maxBudgetUsd, call.harness === 'codex' ? undefined : 1, call.stepId);
  assert.deepEqual(
    chain.calls.filter((call) => call.harness === 'codex').map((call) => call.stepId.slice(0, 17)),
    ['run/1/land/codex/'],
  );

  // Named grants cover the entries, but not the state directory that each call adds.
  const named = rehearse('execute-epic-ticket', 'ready-landed', ticketRoot, {
    grants: ['Planner', 'Skeptic', 'Mechanic', 'Surgeon', 'Scribe'],
  });
  assert.notEqual(named.status, 0);
  assert.match(
    named.report.error.message,
    /: Role Planner requires exec access for call-site capability overrides, .* Retry with --grant exec or --grant all\.$/u,
  );
  assert.equal(named.report.rehearsal.calls.length, 0);
} finally {
  rmSync(root, { recursive: true, force: true });
}
