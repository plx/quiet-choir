// PAID, and only for a person at a terminal: do real agents use the report tool (#24, ADR 0071)?
//
//   npm run build && npm run experiment:report [-- --claude | --codex] [-- --dry-run]
//
// It makes five calls of each program with one schema whose rules the JSON Schema cannot express,
// with the login of the Claude Code and Codex installed here. It prints what this can cost at most,
// waits for `yes`, and ends with a block to paste into the issue. It is never part of npm test, npm
// run check or CI, and it refuses to start without a terminal or under a CI variable.
//
// Claude Code stops a call at the dollar limit below, and may pass it by its last request. Codex has
// no dollar limit: its calls count against your plan, and the time limit is what bounds them.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';

export const callsPerProgram = 5;
/** As for a plain text call: a smaller limit could end a call before it shows whether the tool works. */
export const claudeDollarsPerCall = 0.5;
export const minutesPerCall = 3;
/** The write-up's bar: 9 of 10 calls, so one miss of each ten. */
const neededShare = 0.9;

/** What the run can cost at most, in words. */
export function costStatement(programs) {
  const lines = [];
  if (programs.includes('claude'))
    lines.push(
      `Claude Code: ${callsPerProgram} calls, each stopped at $${claudeDollarsPerCall.toFixed(2)}. ` +
        `At most about $${(callsPerProgram * claudeDollarsPerCall).toFixed(2)}, plus what the last request of a call costs beyond its limit.`,
    );
  if (programs.includes('codex'))
    lines.push(
      `Codex: ${callsPerProgram} calls, each stopped after ${minutesPerCall} minutes. ` +
        'It has no dollar limit; the calls use your plan, or your API key if you log in with one.',
    );
  return lines.join('\n');
}

/** The first line of an attempt's error, cut to 200 characters. */
export function firstLine(error) {
  const line = (error ?? '').trim().split('\n')[0];
  if (line === '') return 'no reason given';
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * One line per call and the verdict, from `{ program, outcome, error, rejected, seconds, costUsd,
 * tokens }`. A call that was not accepted also says why, so that nobody pays again to learn it. Fewer
 * calls than `planned` are never a pass, however good they were: the run stopped early.
 */
export function resultBlock(results, versions, planned) {
  const accepted = results.filter(({ outcome }) => outcome === 'accepted').length;
  const verdict =
    results.length < planned
      ? `INCOMPLETE, ${results.length} of ${planned} calls were started`
      : accepted >= Math.ceil(planned * neededShare)
        ? 'PASS'
        : 'FAIL';
  const spent = results.reduce((sum, { costUsd }) => sum + (costUsd ?? 0), 0);
  return [
    '--- report experiment, paste from here ---',
    `accepted ${accepted} of ${planned}: ${verdict}`,
    ...Object.entries(versions).map(([program, version]) => `${program} ${version ?? 'unknown'}`),
    ...results.flatMap(({ program, outcome, error, rejected, seconds, costUsd, tokens }, index) => [
      `${index + 1}. ${program}: ${outcome}, ${rejected} refused, ${seconds} s, ${costUsd === null ? 'cost unknown' : `$${costUsd.toFixed(3)}`}, ${tokens ?? 'unknown'} tokens`,
      ...(outcome === 'accepted' ? [] : [`   why: ${firstLine(error)}`]),
    ]),
    `Claude Code reported $${spent.toFixed(2)} in all`,
    // Phase 4 adds one session per program here that is killed and continued.
    'killed and continued session: not part of this version',
    '--- to here ---',
  ].join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const known = ['--claude', '--codex', '--dry-run'];
  if (args.some((arg) => !known.includes(arg)))
    throw new Error(`Use ${known.join(', ')} or nothing.`);
  const programs = ['claude', 'codex'].filter(
    (name) =>
      args.includes(`--${name}`) || !(args.includes('--claude') || args.includes('--codex')),
  );
  const planned = callsPerProgram * programs.length;
  console.log(
    `This asks real models for ${planned} short answers, with your own login. It costs money.\n\n${costStatement(programs)}\n`,
  );
  if (args.includes('--dry-run')) {
    console.log('Dry run: nothing was called.');
    return;
  }
  if (process.env['CI'] || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('This experiment costs money, so it needs a person at a terminal.');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question('Type yes to start: ');
  terminal.close();
  if (answer.trim() !== 'yes') {
    console.log('Nothing was called.');
    return;
  }

  const { CliHarness, defineWorkflow, runWorkflow, z } = await import('../dist/index.js');
  // Each rule below is a refinement, so the agent does not know it before a report is refused. The
  // prompt says nothing of the tool either: whether the agent finds and uses it is the question.
  const Plan = z
    .object({
      tickets: z.array(
        z.object({ id: z.string(), title: z.string(), dependsOn: z.array(z.string()) }),
      ),
    })
    .superRefine(({ tickets }, context) => {
      tickets.forEach((ticket, index) => {
        const id = `QC-${String(index + 1).padStart(3, '0')}`;
        if (ticket.id !== id)
          context.addIssue({
            code: 'custom',
            path: ['tickets', index, 'id'],
            message: `${ticket.id} should be ${id}: ids are QC-001, QC-002 and so on, in order`,
          });
        const earlier = tickets.slice(0, index).map(({ id: known }) => known);
        ticket.dependsOn.forEach((other, position) => {
          if (!earlier.includes(other))
            context.addIssue({
              code: 'custom',
              path: ['tickets', index, 'dependsOn', position],
              message: `${other} is not an earlier ticket`,
            });
        });
      });
      if (tickets.length !== 4)
        context.addIssue({ code: 'custom', path: ['tickets'], message: 'There must be 4 tickets' });
    });
  const options = {
    prompt:
      'Split this work into tickets, with the tickets that each one depends on: add a login page to a small web shop that has none yet.',
    schema: Plan,
    answerBy: 'report',
    onError: 'return',
    timeoutMs: minutesPerCall * 60_000,
  };
  const workflow = defineWorkflow({
    name: 'report-experiment',
    version: '1',
    input: z.null(),
    output: z.null(),
    async run(ctx) {
      for (const program of programs)
        for (let call = 1; call <= callsPerProgram; call++) {
          console.log(`${program} ${call} of ${callsPerProgram} …`);
          await (program === 'claude'
            ? ctx.claude.value(`claude/${call}`, {
                ...options,
                maxTurns: 8,
                maxBudgetUsd: claudeDollarsPerCall,
              })
            : ctx.codex.value(`codex/${call}`, { ...options, skipGitRepoCheck: true }));
        }
      return null;
    },
  });
  const directory = await mkdtemp(join(tmpdir(), 'quiet-choir-report-experiment-'));
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort(new Error('interrupted')));
  const run = await runWorkflow(workflow, {
    input: null,
    runId: 'experiment',
    stateDir: join(directory, 'state'),
    cwd: directory,
    harness: new CliHarness(),
    // No session beyond the ones that were announced, whatever happens.
    maxRunAgentAttempts: planned,
    signal: stop.signal,
  }).catch((error) => {
    console.error(`The run stopped early: ${error.message}`);
    if (error.run) return error.run;
    throw new Error(`Whatever was saved is in ${directory}`);
  });
  const results = Object.entries(run.steps).flatMap(([id, step]) =>
    (step.attemptHistory ?? []).map((attempt) => ({
      program: id.split('/')[0],
      outcome: attempt.report?.accepted ? 'accepted' : (attempt.errorKind ?? attempt.status),
      error: attempt.error,
      rejected: attempt.report?.rejected ?? 0,
      seconds: Math.round((attempt.durationMs ?? 0) / 1000),
      costUsd: attempt.usage?.costUsd ?? null,
      tokens:
        attempt.usage?.inputTokens == null
          ? null
          : attempt.usage.inputTokens + (attempt.usage.outputTokens ?? 0),
    })),
  );
  const versions = Object.fromEntries(
    programs.map((program) => [program, run.harnesses?.[program]?.version]),
  );
  console.log(`\n${resultBlock(results, versions, planned)}`);
  // The answers of a call that went wrong were paid for, so they stay.
  if (results.length === planned && results.every(({ outcome }) => outcome === 'accepted'))
    await rm(directory, { recursive: true, force: true });
  else
    console.log(
      `\nNot every call was accepted. The run, with its transcripts, is kept in ${directory}`,
    );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
