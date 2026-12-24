// PAID, and only for a person at a terminal: what does a real review look like (#670, ADR 0072)?
//
//   npm run build && npm run experiment:review [-- --only=codex|claude] [--dry-run]
//
// It prepares a small change in a temporary repository and lets the Codex and the Claude Code
// installed here review it, with your logins. It prints what this can cost at most, waits for `yes`,
// and leaves a folder to send back: a short result and the captures, in the form of
// test/fixtures/harness-review/ and without what names you or this machine. It is never part of npm
// test, npm run check or CI, and it refuses to start without a terminal or under a CI variable.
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
import {
  numberedIds,
  readableSession,
  readableStream,
  recorder,
  uuid,
} from '../test/contracts/review-capture.mjs';

const minutesPerCall = 10;
/** Claude Code stops a call at this many dollars. Codex has no such limit. */
const dollarsPerCall = 3;
const names = { codex: 'Codex', claude: 'Claude Code' };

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

const findsComment = (review) =>
  findsBug(review) &&
  review.findings.some(({ title, body }) => /neighbours/u.test(`${title} ${body}`));

/** The calls, each with what a good answer must show. */
export const calls = [
  {
    harness: 'codex',
    id: 'codex-planted-bug',
    options: { target: { base: 'main' } },
    branch: 'bug',
    expect: 'rejects the change and finds the planted mistake',
    met: findsBug,
  },
  {
    harness: 'codex',
    id: 'codex-clean',
    options: { target: { commit: 'HEAD' } },
    branch: 'clean',
    expect: 'accepts the change with an empty list',
    met: ({ verdict, findings }) => verdict === 'pass' && findings.length === 0,
  },
  {
    harness: 'codex',
    id: 'codex-focus',
    options: {
      target: { base: 'main' },
      focus:
        'Also check that every exported function has a doc comment. Report each one that has none as a finding.',
    },
    branch: 'bug',
    expect: 'finds the planted mistake and the function without a comment',
    met: findsComment,
  },
  {
    harness: 'claude',
    id: 'claude-planted-bug',
    options: { target: { base: 'main' } },
    branch: 'bug',
    expect: 'rejects the change and finds the planted mistake',
    met: findsBug,
  },
  {
    harness: 'claude',
    id: 'claude-clean',
    options: { target: { commit: 'HEAD' } },
    branch: 'clean',
    // It is asked for minor issues too, and a real reviewer can always find one.
    expect: 'accepts the change, with an empty list or only minor findings',
    met: ({ verdict, complete }) => verdict === 'pass' && complete,
  },
  {
    harness: 'claude',
    id: 'claude-low',
    // The lowest level answers in lines instead of JSON.
    bind: { effort: 'low' },
    options: { target: { base: 'main' } },
    branch: 'bug',
    expect: 'rejects the change and finds the planted mistake',
    met: findsBug,
  },
  {
    harness: 'claude',
    id: 'claude-focus',
    options: {
      target: { base: 'main' },
      // Claude Code would take a bare --fix as its own flag.
      focus:
        'Our linter with --fix adds no doc comments. So report every exported function that has none as a finding.',
    },
    branch: 'bug',
    expect: 'finds the planted mistake and the function without a comment',
    met: findsComment,
  },
];
const callsOf = (harness) => calls.filter((call) => call.harness === harness);

/** What the calls of these programs can cost at most, in words. */
export function costStatement(harnesses) {
  return harnesses
    .map((harness) => {
      const { length } = callsOf(harness);
      const start = `${names[harness]}: ${length} calls, each stopped after ${minutesPerCall} minutes`;
      return harness === 'claude'
        ? `${start} or at $${dollarsPerCall}, and none repeated. At most about $${length * dollarsPerCall}: the last request of a call can go over its limit. With a subscription the calls use your plan.`
        : `${start} and none repeated. At most ${length * minutesPerCall} minutes of model time.\nIt has no dollar limit and reports no dollars; the calls use your plan, or your API key if you log in with one.`;
    })
    .join('\n');
}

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
 * dollars, verdictFrom, complete, findings, warnings }` for each call that was started. `versions`
 * has one entry for each program that was to review.
 */
export function resultBlock(results, versions) {
  const good = results.filter(({ met }) => met).length;
  const planned = Object.keys(versions).flatMap(callsOf).length;
  return [
    '--- review captures, from here ---',
    `as expected ${good} of ${planned}${results.length < planned ? `, INCOMPLETE: ${results.length} of ${planned} calls were started` : ''}`,
    ...Object.entries(versions).map(([harness, version]) => `${harness} ${version ?? 'unknown'}`),
    ...results.flatMap((result, index) => [
      `${index + 1}. ${result.id}: ${result.outcome}, ${result.met ? 'as expected' : 'LOOK'} (${result.expect}), ${result.seconds} s, ${result.tokens ?? 'unknown'} tokens${result.dollars == null ? '' : `, $${result.dollars.toFixed(2)}`}`,
      ...(result.error === undefined ? [] : [`   why: ${firstLine(result.error)}`]),
      ...(result.verdictFrom === undefined
        ? []
        : [
            `   verdict from: ${result.verdictFrom}${result.complete === false ? ', NOT COMPLETE' : ''}`,
          ]),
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
 * Make the calls of `harnesses` and write the folder to send back, `<directory>/send-back`. `api` is
 * quiet-choir's public API, and `binaries` has the programs to run when they are not on the PATH.
 */
export async function captureReviews({ api, directory, harnesses, binaries = {}, signal }) {
  const { CliHarness, defineWorkflow, NodeProcessRunner, runWorkflow, z } = api;
  const work = join(await realpath(directory), 'work');
  const out = join(directory, 'send-back');
  const [repo, raw] = ['repository', 'raw'].map((name) => join(work, name));
  const wrappers = Object.fromEntries(
    harnesses.map((harness) => [`${harness}Binary`, join(work, `${harness}.mjs`)]),
  );
  const chosen = harnesses.flatMap(callsOf);
  await mkdir(work);
  await mkdir(out);
  await prepareRepository(repo);
  for (const harness of harnesses) {
    const wrapper = wrappers[`${harness}Binary`];
    await writeFile(wrapper, recorder(binaries[harness] ?? harness, raw));
    await chmod(wrapper, 0o755);
  }
  const run = await runWorkflow(
    defineWorkflow({
      name: 'review-captures',
      version: '1',
      input: z.null(),
      output: z.null(),
      async run(ctx) {
        for (const [index, { harness, id, bind, branch, options }] of chosen.entries()) {
          console.log(`${id}, ${index + 1} of ${chosen.length} …`);
          git(repo, 'checkout', '--quiet', branch);
          const reviewer = ctx[harness].bind({
            ...(harness === 'codex' ? { sandbox: 'read-only' } : { maxBudgetUsd: dollarsPerCall }),
            effort: 'high',
            timeoutMs: minutesPerCall * 60_000,
            ...bind,
          });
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
      harness: new CliHarness(wrappers),
      // No session beyond the ones that were announced, whatever happens.
      maxRunAgentAttempts: chosen.length,
      signal,
    },
  ).catch((error) => {
    console.error(`The run stopped early: ${error.message}`);
    if (error.run) return error.run;
    throw new Error(`Whatever was saved is in ${work}`);
  });

  const versions = Object.fromEntries(
    harnesses.map((harness) => [harness, run.harnesses?.[harness]?.version]),
  );
  const results = [];
  for (const { harness, id, expect, met } of chosen) {
    const step = run.steps[id];
    const attempt = step?.attemptHistory?.at(-1);
    if (attempt === undefined) continue;
    // The capture first: it is what the call was paid for.
    const saved = await readFile(join(raw, id, 'result.json'), 'utf8').catch(() => null);
    const review = step.output?.output ?? step.output?.value?.output;
    const { inputTokens, outputTokens, costUsd } = attempt.usage ?? {};
    results.push({
      id,
      expect,
      outcome: review?.verdict ?? attempt.errorKind ?? attempt.status,
      met: review !== undefined && met(review),
      ...(review === undefined ? { error: attempt.error } : {}),
      seconds: Math.round((attempt.durationMs ?? 0) / 1000),
      tokens: inputTokens == null ? null : inputTokens + (outputTokens ?? 0),
      dollars: costUsd,
      verdictFrom: review?.verdictFrom,
      complete: review?.complete,
      findings: review?.findings,
      warnings: step.warnings,
    });
    if (saved === null) continue;
    const { home, code, signal: killedBy, stdout, stderr } = JSON.parse(saved);
    const scrub = scrubber([
      ...(home === undefined ? [] : [[home, '/fixture/codex-home']]),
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
      join(out, `${id.replace('-', '-review-real-')}.json`),
      `${JSON.stringify(
        {
          provider: harness,
          version: versions[harness],
          code,
          signal: killedBy,
          stdout: scrub(harness === 'claude' ? readableStream(stdout) : stdout),
          stderr: scrub(stderr),
          ...(harness === 'codex'
            ? {
                sessions: texts.map(({ name, text }) => ({ name: scrub(name), text: scrub(text) })),
              }
            : {}),
        },
        null,
        2,
      )}\n`,
    );
  }
  const block = scrubber([
    [repo, '/fixture'],
    [work, '/work'],
  ])(resultBlock(results, versions));
  await writeFile(join(out, 'result.txt'), `${block}\n`);
  return { block, out, work, good: results.filter(({ met }) => met).length === chosen.length };
}

async function main() {
  const args = process.argv.slice(2);
  const only = args.find((arg) => arg.startsWith('--only='))?.slice('--only='.length);
  if (
    args.some((arg) => arg !== '--dry-run' && !arg.startsWith('--only=')) ||
    (only !== undefined && !Object.hasOwn(names, only))
  )
    throw new Error('Use --only=codex, --only=claude, --dry-run or nothing.');
  const harnesses = only === undefined ? Object.keys(names) : [only];
  const chosen = harnesses.flatMap(callsOf);
  console.log(
    `This lets a real model review a change of about 40 lines ${chosen.length} times, with your own login. It uses your plan or costs money.\n\n${costStatement(harnesses)}\n\n${chosen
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
  const { block, out, work, good } = await captureReviews({
    api,
    directory,
    harnesses,
    signal: stop.signal,
  });
  console.log(`\n${block}\n\nLook at the files, then send back this folder: ${out}`);
  // What an unexpected answer was made of may still be needed, and it was paid for.
  if (good) await rm(work, { recursive: true, force: true });
  else
    console.log(
      `Not every review was as expected. That can be the model and not quiet-choir. The run, with everything the programs wrote, is kept in ${work}. It names you and this machine, so do not send it.`,
    );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
