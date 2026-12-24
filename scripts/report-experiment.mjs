// PAID, and only for a person at a terminal: do real agents use the report tool (#24, ADR 0071), and
// do they go on where a killed session stopped (#23, ADR 0074)?
//
//   npm run build && npm run experiment:report [-- --claude | --codex] [-- --dry-run]
//   npm run build && npm run experiment:report -- --continue [--claude | --codex] [--dry-run]
//
// The first part makes five calls of each program with one schema whose rules the JSON Schema cannot
// express. The second gives each program one task of 15 small steps, kills it after ten and lets
// quiet-choir continue the session. Both use the login of the Claude Code and Codex installed here.
// Each part prints what it can cost at most, waits for a `yes` of its own, and ends with a block to
// paste into the issue. It is never part of npm test, npm run check or CI, and it refuses to start
// without a terminal or under a CI variable.
//
// Claude Code stops a call at the dollar limit below, and may pass it by its last request. Codex has
// no dollar limit: its calls count against your plan, and the time limit is what bounds them.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export const callsPerProgram = 5;
/** As for a plain text call: a smaller limit could end a call before it shows whether the tool works. */
export const claudeDollarsPerCall = 0.5;
export const minutesPerCall = 3;
/** The write-up's bar: 9 of 10 calls, so one miss of each ten. */
const neededShare = 0.9;
/** The second part: one task per program, killed once. */
export const taskSteps = 15;
export const killAfterSteps = 10;
const minutesPerStart = 10;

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

/** What the second part can cost at most, in words. */
export function continueCostStatement(programs) {
  const lines = [];
  if (programs.includes('claude'))
    lines.push(
      `Claude Code: 1 task, started twice, each start stopped at $${claudeDollarsPerCall.toFixed(2)}. ` +
        `At most about $${(2 * claudeDollarsPerCall).toFixed(2)}, plus what the last request of a start costs beyond its limit.`,
    );
  if (programs.includes('codex'))
    lines.push(
      `Codex: 1 task, started twice, each start stopped after ${minutesPerStart} minutes. ` +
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
    '--- to here ---',
  ].join('\n');
}

const spent = ({ costUsd, tokens, cached }) =>
  `${costUsd == null ? 'cost unknown' : `$${costUsd.toFixed(3)}`}, ${tokens ?? 'unknown'} tokens${cached == null ? '' : ` (${cached} from the cache)`}`;

/**
 * One line per program and the verdict of the second part, from what {@link killAndContinue} returns.
 * It is a pass only when every planned program was killed, went on with the same session, repeated no
 * step that it had finished, and gave the right answer. A program that did not get that far makes it
 * incomplete, whatever the others did.
 */
export function continueBlock(results, versions, planned) {
  const over = ({ starts }) => starts.length === 2;
  const good = ({ continued, repeated, right }) => continued && right && repeated.length === 0;
  const verdict =
    results.length < planned || !results.every(over)
      ? `INCOMPLETE, ${results.filter(over).length} of ${planned} sessions were killed and started again`
      : results.every(good)
        ? 'PASS'
        : 'FAIL';
  return [
    '--- continue experiment, paste from here ---',
    `continued ${results.filter((result) => over(result) && good(result)).length} of ${planned}: ${verdict}`,
    ...Object.entries(versions).map(([program, version]) => `${program} ${version ?? 'unknown'}`),
    ...results.flatMap(
      ({ program, killedAt, continued, newSession, repeated, right, error, starts }) => [
        `${program}: ${killedAt === null ? 'never killed' : `killed after step ${killedAt}`}, ${continued ? 'went on with the session' : `started again (${newSession ?? 'no second start'})`}, ${repeated.length ? `repeated ${repeated.join(', ')}` : 'repeated nothing'}, ${right ? 'right answer' : 'no right answer'}`,
        ...starts.map(
          (start, index) => `   start ${index + 1}: ${start.seconds} s, ${spent(start)}`,
        ),
        ...(right ? [] : [`   why: ${firstLine(error)}`]),
      ],
    ),
    '--- to here ---',
  ].join('\n');
}

/**
 * The program that the agent runs for each step. Each step needs the word that the one before it
 * printed, so the agent cannot do several at once, and the log shows which ones ran, and how often.
 */
const stepProgram = (secret) => `import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
const [step, word] = process.argv.slice(2);
const wordOf = (n) =>
  n === 0 ? 'start' : createHash('sha256').update('${secret}' + n).digest('hex').slice(0, 8);
const n = Number(step);
if (!Number.isInteger(n) || n < 1 || n > ${taskSteps} || word !== wordOf(n - 1)) {
  console.error('Usage: node step.mjs <1 to ${taskSteps}> <the word that the step before printed>');
  process.exit(1);
}
appendFileSync('steps.log', n + '\\n');
console.log(wordOf(n));
`;

/**
 * Give one program the task of the second part in a folder of its own, stop it with SIGKILL after
 * {@link killAfterSteps} steps, and resume the run. Returns one entry for {@link continueBlock}.
 */
export async function killAndContinue(program, { library, harness, directory, signal }) {
  const { defineWorkflow, RunInterruptedError, runWorkflow, z } = library;
  const cwd = join(directory, program);
  await mkdir(cwd);
  const secret = randomBytes(8).toString('hex');
  await writeFile(join(cwd, 'step.mjs'), stepProgram(secret));
  const steps = async () =>
    (await readFile(join(cwd, 'steps.log'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const options = {
    prompt: `Do the ${taskSteps} steps of this folder in order, each with one command of its own. Step 1 is \`node step.mjs 1 start\`. It prints a word. Step 2 is \`node step.mjs 2 <that word>\`, and so on: each step needs the word that the step before it printed. The result is the list of the ${taskSteps} words.`,
    schema: z.object({ words: z.array(z.string()).length(taskSteps) }),
    answerBy: 'report',
    timeoutMs: minutesPerStart * 60_000,
  };
  const workflow = defineWorkflow({
    name: 'continue-experiment',
    version: '1',
    input: z.null(),
    output: z.json(),
    run: (ctx) =>
      program === 'claude'
        ? ctx.claude.value('task', {
            ...options,
            tools: ['Bash'],
            allowedTools: ['Bash(node step.mjs *)'],
            maxTurns: 40,
            maxBudgetUsd: claudeDollarsPerCall,
          })
        : ctx.codex.value('task', {
            ...options,
            sandbox: 'workspace-write',
            skipGitRepoCheck: true,
          }),
  });
  let killedAt = null;
  const start = async (resume) => {
    const kill = new AbortController();
    const watching = new AbortController();
    const watch = async () => {
      while (!resume && !watching.signal.aborted && killedAt === null) {
        if ((await steps()).length >= killAfterSteps) {
          killedAt = (await steps()).length;
          kill.abort(new RunInterruptedError('The experiment kills the session here.'));
        }
        await delay(50);
      }
    };
    const watched = watch();
    try {
      return await runWorkflow(workflow, {
        input: null,
        runId: 'task',
        stateDir: join(directory, `${program}-state`),
        cwd,
        harness,
        // The two starts that were announced, whatever happens.
        maxRunAgentAttempts: 2,
        signal: AbortSignal.any([signal, kill.signal]),
        ...(resume ? { resume: true } : {}),
      });
    } catch (error) {
      if (!error.run) throw error;
      return error.run;
    } finally {
      watching.abort();
      await watched;
    }
  };
  let run = await start(false);
  if (killedAt !== null && !signal.aborted) run = await start(true);
  const attempts = run.steps['task']?.attemptHistory ?? [];
  const log = await steps();
  // The agent may not have read the words of the last two steps before it was killed.
  const finished = Array.from({ length: Math.max(0, (killedAt ?? 0) - 2) }, (_, index) =>
    String(index + 1),
  );
  const words = Array.from({ length: taskSteps }, (_, index) =>
    createHash('sha256')
      .update(`${secret}${index + 1}`)
      .digest('hex')
      .slice(0, 8),
  );
  return {
    program,
    version: run.harnesses?.[program]?.version,
    killedAt,
    continued: attempts[1]?.continues?.attempt === 1,
    newSession: attempts[1]?.newSession,
    repeated: finished.filter((step) => log.filter((done) => done === step).length > 1),
    right: run.status === 'completed' && JSON.stringify(run.output.words) === JSON.stringify(words),
    error: run.status === 'completed' ? 'the words are not those of the steps' : run.error,
    starts: attempts.map(({ durationMs, usage }) => ({
      seconds: Math.round((durationMs ?? 0) / 1000),
      costUsd: usage?.costUsd ?? null,
      tokens: usage?.inputTokens == null ? null : usage.inputTokens + (usage.outputTokens ?? 0),
      cached: usage?.tokens?.cacheRead ?? null,
    })),
  };
}

/** Ask for the `yes`, or say why not. Returns whether it was given. */
async function agreed(dryRun) {
  if (dryRun) {
    console.log('Dry run: nothing was called.');
    return false;
  }
  if (process.env['CI'] || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('This experiment costs money, so it needs a person at a terminal.');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question('Type yes to start: ');
  terminal.close();
  if (answer.trim() === 'yes') return true;
  console.log('Nothing was called.');
  return false;
}

/** The second part. */
async function continuePart(programs, dryRun) {
  console.log(
    `This gives a real model of ${programs.length === 1 ? 'one program' : 'each program'} a task of ${taskSteps} small steps, kills it after ${killAfterSteps} and continues it, with your own login. It costs money.\n\n${continueCostStatement(programs)}\n`,
  );
  if (!(await agreed(dryRun))) return;
  const library = await import('../dist/index.js');
  const directory = await mkdtemp(join(tmpdir(), 'quiet-choir-continue-experiment-'));
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort(new Error('interrupted')));
  const results = [];
  for (const program of programs) {
    if (stop.signal.aborted) break;
    console.log(`${program} …`);
    try {
      results.push(
        await killAndContinue(program, {
          library,
          // Without time to end well, as after a crash.
          harness: new library.CliHarness({ killGraceMs: 1 }),
          directory,
          signal: stop.signal,
        }),
      );
    } catch (error) {
      console.error(`${program} stopped early: ${error.message}`);
    }
  }
  const block = continueBlock(
    results,
    Object.fromEntries(results.map(({ program, version }) => [program, version])),
    programs.length,
  );
  console.log(`\n${block}`);
  if (block.includes(': PASS')) await rm(directory, { recursive: true, force: true });
  else console.log(`\nThe runs, with their transcripts, are kept in ${directory}`);
}

async function main() {
  const args = process.argv.slice(2);
  const known = ['--claude', '--codex', '--dry-run', '--continue'];
  if (args.some((arg) => !known.includes(arg)))
    throw new Error(`Use ${known.join(', ')} or nothing.`);
  const programs = ['claude', 'codex'].filter(
    (name) =>
      args.includes(`--${name}`) || !(args.includes('--claude') || args.includes('--codex')),
  );
  if (args.includes('--continue')) return continuePart(programs, args.includes('--dry-run'));
  const planned = callsPerProgram * programs.length;
  console.log(
    `This asks real models for ${planned} short answers, with your own login. It costs money.\n\n${costStatement(programs)}\n`,
  );
  if (!(await agreed(args.includes('--dry-run')))) return;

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
  console.log('\nThe second part, a session that is killed and continued: add --continue.');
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
