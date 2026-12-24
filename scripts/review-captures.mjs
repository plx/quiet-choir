// PAID, and only for a person at a terminal: what does a real Codex review look like (#670, ADR 0072)?
//
//   npm run build && npm run experiment:review [-- --dry-run]
//
// It prepares a small change in a temporary repository and lets the Codex installed here review it
// three times, with your login. It prints what this can cost at most, waits for `yes`, and leaves a
// folder to send back: a short result and the captures, in the form of test/fixtures/harness-review/
// and without what names you or this machine. It is never part of npm test, npm run check or CI, and
// it refuses to start without a terminal or under a CI variable.
import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { numberedIds, readableSession, uuid } from '../test/contracts/review-capture.mjs';

export const minutesPerCall = 10;

/** `pages.mjs` before the change under review. */
const before = `/** How many pages of \`size\` items \`count\` items fill. */
export function pageCount(count, size) {
  return Math.ceil(count / size);
}
`;
/**
 * The change: some forty lines without a mistake, or, with `bug`, with one planted mistake and one
 * function without a comment.
 */
export function changedModule(bug) {
  return `${before}
/** The items of the existing page \`page\`, counted from 1. */
export function pageItems(items, page, size) {
  const start = ${bug ? 'page * size' : '(page - 1) * size'};
  return items.slice(start, start + size);
}

/** \`page\` when it exists, and the nearest page that does otherwise. An empty list has page 1. */
export function clampPage(page, count, size) {
  return Math.min(Math.max(1, page), Math.max(1, pageCount(count, size)));
}

${bug ? '' : '/** The pages next to the existing page `page`, or null at either end of the list. */\n'}export function neighbours(page, count, size) {
  return {
    previous: page > 1 ? page - 1 : null,
    next: page < pageCount(count, size) ? page + 1 : null,
  };
}

/** One page of a list, with what a pager under it shows. */
export function paginate(items, page, size) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer');
  if (!Number.isInteger(page)) throw new RangeError('page must be an integer');
  const shown = clampPage(page, items.length, size);
  return {
    page: shown,
    pages: Math.max(1, pageCount(items.length, size)),
    items: pageItems(items, shown, size),
    ...neighbours(shown, items.length, size),
  };
}
`;
}
const plantedLine =
  changedModule(true)
    .split('\n')
    .findIndex((line) => line.includes('page * size')) + 1;

/** Whether a review rejects the change and one of its findings covers the planted mistake. */
const findsBug = ({ verdict, findings }) =>
  verdict === 'fail' &&
  findings.some(
    ({ file, line, endLine }) =>
      file === 'pages.mjs' && line <= plantedLine + 1 && (endLine ?? line) >= plantedLine - 2,
  );

/** The calls, each with what a good answer must show. */
export const calls = [
  {
    id: 'planted-bug',
    options: { target: { base: 'main' } },
    branch: 'bug',
    expect: 'rejects the change and finds the planted mistake',
    met: findsBug,
  },
  {
    id: 'clean',
    options: { target: { commit: 'HEAD' } },
    branch: 'clean',
    expect: 'accepts the change with an empty list',
    met: ({ verdict, findings }) => verdict === 'pass' && findings.length === 0,
  },
  {
    id: 'focus',
    options: {
      target: { base: 'main' },
      focus:
        'Also check that every exported function has a doc comment. Report each one that has none as a finding.',
    },
    branch: 'bug',
    expect: 'finds the planted mistake and the function without a comment',
    met: (review) =>
      findsBug(review) &&
      review.findings.some(({ title, body }) => /neighbours/u.test(`${title} ${body}`)),
  },
];

/** What the run can cost at most, in words. */
export function costStatement() {
  return (
    `Codex: ${calls.length} calls, each stopped after ${minutesPerCall} minutes and none repeated. ` +
    `At most ${calls.length * minutesPerCall} minutes of model time.\n` +
    'It has no dollar limit and reports no dollars; the calls use your plan, or your API key if you log in with one.'
  );
}

/**
 * A program that runs the real Codex and keeps, for each review, its output and its session files:
 * quiet-choir removes the private CODEX_HOME when the call ends.
 */
const recorder = (binary, raw) => `#!${process.execPath}
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const review = args.includes('review');
// Codex gets these as well, and what it wrote until then is kept.
for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => {});
const child = spawn(${JSON.stringify(binary)}, args, { stdio: ['inherit', 'pipe', 'pipe'] });
const kept = { stdout: [], stderr: [] };
for (const name of ['stdout', 'stderr'])
  child[name].on('data', (bytes) => {
    kept[name].push(bytes);
    process[name].write(bytes);
  });
child.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 127;
});
child.on('close', (code, signal) => {
  process.exitCode = code ?? 1;
  if (!review) return;
  const directory = join(${JSON.stringify(raw)}, process.env.QUIET_CHOIR_STEP_ID);
  const home = process.env.CODEX_HOME;
  mkdirSync(directory, { recursive: true });
  const text = (name) => Buffer.concat(kept[name]).toString('utf8');
  writeFileSync(
    join(directory, 'result.json'),
    JSON.stringify({ code, signal, home, stdout: text('stdout'), stderr: text('stderr') }),
  );
  try {
    cpSync(join(home, 'sessions'), join(directory, 'sessions'), { recursive: true });
  } catch {
    // A Codex that never started a session leaves none.
  }
});
`;

/**
 * Replace what names the person, the machine or this run. `places` are pairs of path and name. The
 * text can be JSON, so a match may follow an escaped line break and never starts inside the escape.
 */
export function scrubber(places, ids = numberedIds()) {
  const known = [
    ...places,
    [homedir(), '/home/user'],
    [tmpdir(), '/tmp'],
    [hostname(), 'machine'],
    [userInfo().username, 'user'],
  ]
    // Text that is short, or is no more than a slash, would be found everywhere.
    .filter(([text]) => text.length > 3)
    .sort(([a], [b]) => b.length - a.length);
  return (text) =>
    known
      .reduce((all, [from, to]) => all.replaceAll(from, to), text)
      .replace(uuid, (id) => ids(id))
      .replace(/(?<!\\)[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, '<email>')
      .replace(/(?<=^|\\[nrt]|\W)eyJ[\w-]+(?:\.[\w-]+)*/gu, '<token>')
      .replace(/(?<=^|\\[nrt]|\W)sk-[\w-]{8,}/gu, '<key>');
}

const firstLine = (text) => {
  const line = (text ?? '').trim().split('\n')[0];
  return line === '' ? 'no reason given' : line.length > 200 ? `${line.slice(0, 199)}…` : line;
};

/**
 * The result to send back. `results` has `{ id, expect, outcome, met, error, seconds, tokens,
 * verdictFrom, findings, warnings }` for each call that was started.
 */
export function resultBlock(results, version) {
  const good = results.filter(({ met }) => met).length;
  return [
    '--- review captures, from here ---',
    `as expected ${good} of ${calls.length}${results.length < calls.length ? `, INCOMPLETE: ${results.length} of ${calls.length} calls were started` : ''}`,
    `codex ${version ?? 'unknown'}`,
    ...results.flatMap((result, index) => [
      `${index + 1}. ${result.id}: ${result.outcome}, ${result.met ? 'as expected' : 'LOOK'} (${result.expect}), ${result.seconds} s, ${result.tokens ?? 'unknown'} tokens`,
      ...(result.error === undefined ? [] : [`   why: ${firstLine(result.error)}`]),
      ...(result.verdictFrom === undefined ? [] : [`   verdict from: ${result.verdictFrom}`]),
      ...(result.findings ?? []).map(
        ({ severity, file, line, title }) =>
          `   ${severity} ${file}:${line ?? '?'} ${firstLine(title)}`,
      ),
      ...(result.warnings ?? []).map((warning) => `   warning: ${firstLine(warning)}`),
    ]),
    '--- to here ---',
  ].join('\n');
}

/** Git in the temporary repository, without the configuration of the person. */
function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Example', '-c', 'user.email=user@example.com', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    },
  );
}

/** Create the repository with the branches main, bug and clean. */
async function prepareRepository(repo) {
  await mkdir(repo);
  git(repo, 'init', '--quiet', '--initial-branch=main');
  const commit = async (text, message) => {
    await writeFile(join(repo, 'pages.mjs'), text);
    git(repo, 'add', '.');
    git(repo, 'commit', '--quiet', '-m', message);
  };
  await commit(before, 'Count pages');
  for (const branch of ['bug', 'clean']) {
    git(repo, 'checkout', '--quiet', '-b', branch, 'main');
    await commit(changedModule(branch === 'bug'), 'Show one page of a list');
  }
}

/**
 * Make the calls and write the folder to send back, `<directory>/send-back`. `api` is quiet-choir's
 * public API, and `binary` the Codex to run.
 */
export async function captureReviews({ api, directory, binary = 'codex', signal }) {
  const { CliHarness, defineWorkflow, NodeProcessRunner, runWorkflow, z } = api;
  const work = join(await realpath(directory), 'work');
  const out = join(directory, 'send-back');
  const [repo, raw, wrapper] = ['repository', 'raw', 'codex.mjs'].map((name) => join(work, name));
  await mkdir(work);
  await mkdir(out);
  await prepareRepository(repo);
  await writeFile(wrapper, recorder(binary, raw));
  await chmod(wrapper, 0o755);
  const run = await runWorkflow(
    defineWorkflow({
      name: 'review-captures',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        const reviewer = ctx.codex.bind({
          sandbox: 'read-only',
          effort: 'high',
          timeoutMs: minutesPerCall * 60_000,
        });
        for (const [index, { id, branch, options }] of calls.entries()) {
          console.log(`${id}, ${index + 1} of ${calls.length} …`);
          git(repo, 'checkout', '--quiet', branch);
          await reviewer.review(id, { ...options, onError: 'return' });
        }
        return null;
      },
    }),
    {
      input: null,
      runId: 'captures',
      stateDir: join(work, 'state'),
      cwd: repo,
      processRunner: new NodeProcessRunner(),
      harness: new CliHarness({ codexBinary: wrapper }),
      // No session beyond the ones that were announced, whatever happens.
      maxRunAgentAttempts: calls.length,
      signal,
    },
  ).catch((error) => {
    console.error(`The run stopped early: ${error.message}`);
    if (error.run) return error.run;
    throw new Error(`Whatever was saved is in ${work}`);
  });

  const version = run.harnesses?.['codex']?.version;
  const results = [];
  for (const { id, expect, met } of calls) {
    const step = run.steps[id];
    const attempt = step?.attemptHistory?.at(-1);
    if (attempt === undefined) continue;
    // The capture first: it is what the call was paid for.
    const saved = await readFile(join(raw, id, 'result.json'), 'utf8').catch(() => null);
    const review = step.output?.output ?? step.output?.value?.output;
    results.push({
      id,
      expect,
      outcome: review?.verdict ?? attempt.errorKind ?? attempt.status,
      met: review !== undefined && met(review),
      ...(review === undefined ? { error: attempt.error } : {}),
      seconds: Math.round((attempt.durationMs ?? 0) / 1000),
      tokens:
        attempt.usage?.inputTokens == null
          ? null
          : attempt.usage.inputTokens + (attempt.usage.outputTokens ?? 0),
      verdictFrom: review?.verdictFrom,
      findings: review?.findings,
      warnings: step.warnings,
    });
    if (saved === null) continue;
    const { home, code, signal: killedBy, stdout, stderr } = JSON.parse(saved);
    const scrub = scrubber([
      [home, '/fixture/codex-home'],
      [repo, '/fixture'],
      [work, '/work'],
      [join(directory, 'work'), '/work'],
    ]);
    const sessions = join(raw, id, 'sessions');
    const files = (await readdir(sessions, { recursive: true }).catch(() => [])).filter((file) =>
      file.endsWith('.jsonl'),
    );
    const texts = await Promise.all(
      files.map(async (file) => ({
        name: basename(file),
        text: readableSession(await readFile(join(sessions, file), 'utf8')),
      })),
    );
    // The thread's own file first, then that of its reviewer.
    texts.sort(
      (a, b) => Number(a.text.includes('"subagent"')) - Number(b.text.includes('"subagent"')),
    );
    await writeFile(
      join(out, `codex-review-real-${id}.json`),
      `${JSON.stringify(
        {
          provider: 'codex',
          version,
          code,
          signal: killedBy,
          stdout: scrub(stdout),
          stderr: scrub(stderr),
          sessions: texts.map(({ name, text }) => ({ name: scrub(name), text: scrub(text) })),
        },
        null,
        2,
      )}\n`,
    );
  }
  const block = scrubber([
    [repo, '/fixture'],
    [work, '/work'],
  ])(resultBlock(results, version));
  await writeFile(join(out, 'result.txt'), `${block}\n`);
  return { block, out, work, good: results.filter(({ met }) => met).length === calls.length };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--dry-run')) throw new Error('Use --dry-run or nothing.');
  console.log(
    `This lets a real model review a change of about 40 lines ${calls.length} times, with your own login. It uses your plan or costs money.\n\n${costStatement()}\n\n${calls
      .map(({ id, expect }) => `- ${id}: a good review ${expect}.`)
      .join('\n')}\n`,
  );
  if (args.includes('--dry-run')) {
    console.log('Dry run: nothing was called.');
    return;
  }
  if (process.env['CI'] || !process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('These calls cost money, so they need a person at a terminal.');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question('Type yes to start: ');
  terminal.close();
  if (answer.trim() !== 'yes') {
    console.log('Nothing was called.');
    return;
  }
  const api = await import('../dist/index.js');
  const directory = await mkdtemp(join(tmpdir(), 'quiet-choir-review-captures-'));
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort(new Error('interrupted')));
  const { block, out, work, good } = await captureReviews({ api, directory, signal: stop.signal });
  console.log(`\n${block}\n\nLook at the files, then send back this folder: ${out}`);
  // What an unexpected answer was made of may still be needed, and it was paid for.
  if (good) await rm(work, { recursive: true, force: true });
  else
    console.log(
      `Not every review was as expected. That can be the model and not quiet-choir. The run, with everything Codex wrote, is kept in ${work}. It names you and this machine, so do not send it.`,
    );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
