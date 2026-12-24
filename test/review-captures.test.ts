// The paid review captures (#670) are for a person: without a terminal, or with --dry-run, the script
// calls nobody and says so. What it runs, keeps and prints is tested here with the fake programs.
import { execFile } from 'node:child_process';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, vi } from 'vitest';
import * as api from '../src/index.js';
import { it } from './setup/state-dir.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(root, 'scripts/review-captures.mjs');
// A plain script without declarations.
const { calls, captureReviews, changedModule, resultBlock, scrubber } = (await import(
  pathToFileURL(script).href
)) as {
  calls: readonly { id: string; met: (review: unknown) => boolean }[];
  captureReviews: (input: {
    api: object;
    directory: string;
    harnesses: string[];
    binaries: Record<string, string>;
    signal: AbortSignal;
  }) => Promise<{ block: string; out: string; good: boolean }>;
  changedModule: (bug: boolean) => string;
  resultBlock: (results: object[], versions: Record<string, string | undefined>) => string;
  scrubber: (places: [string, string][]) => (text: string) => string;
};
const start = (args: string[], signal: AbortSignal) =>
  new Promise<{ code: unknown; stdout: string; stderr: string }>((done) => {
    execFile(
      process.execPath,
      [script, ...args],
      // No program can be found, so a call that slipped through could not cost anything.
      { cwd: root, env: { PATH: '' }, signal, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => {
        done({ code: error?.code ?? 0, stdout, stderr });
      },
    );
  });
// One test makes seven whole reviews. measured: 3.6 s at a load average of 11 on 4 cores.
vi.setConfig({ testTimeout: 20_000 });
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('scripts/review-captures.mjs', () => {
  it('states the largest cost first, and stops without a terminal', async ({ runs }) => {
    const result = await start([], runs.signal);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(
      'Codex: 3 calls, each stopped after 10 minutes and none repeated. At most 30 minutes',
    );
    expect(result.stdout).toContain(
      'Claude Code: 4 calls, each stopped after 10 minutes or at $3, and none repeated. At most about $12',
    );
    expect(result.stderr).toBe('These calls cost money, so they need a person at a terminal.\n');
  });

  it('prints only the plan with --dry-run', async ({ runs }) => {
    const result = await start(['--dry-run'], runs.signal);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('- codex-clean: a good review accepts the change');
    expect(result.stdout).toContain('- claude-clean: a good review accepts the change');
    expect(result.stdout).toContain('Dry run: nothing was called.');
    const { stdout } = await start(['--only=claude', '--dry-run'], runs.signal);
    expect(stdout).toContain('of about 40 lines 4 times');
    expect(stdout).not.toMatch(/codex/iu);
    for (const wrong of ['--all', '--only=gemini'])
      expect((await start([wrong], runs.signal)).code).toBe(1);
  });

  it('plants one mistake that a caller sees, and none in the clean change', async ({ cwd }) => {
    const pages = async (bug: boolean) => {
      const path = join(cwd, `${String(bug)}.mjs`);
      await writeFile(path, changedModule(bug));
      const { paginate } = (await import(pathToFileURL(path).href)) as {
        paginate: (items: string[], page: number, size: number) => object;
      };
      return ['a,b,c', 'a,b,c', '']
        .map((items) => items.split(',').filter(Boolean))
        .map((items, index) => paginate(items, index + 1, 2));
    };
    expect(await pages(false)).toEqual([
      { page: 1, pages: 2, items: ['a', 'b'], previous: null, next: 2 },
      { page: 2, pages: 2, items: ['c'], previous: 1, next: null },
      { page: 1, pages: 1, items: [], previous: null, next: null },
    ]);
    expect(await pages(true)).toMatchObject([{ items: ['c'] }, { items: [] }, { items: [] }]);
  });

  it('accepts only a review that shows what each call is for', () => {
    const line = changedModule(true).split('\n').indexOf('  const start = page * size;') + 1;
    const bug = { file: 'pages.mjs', line, endLine: line, title: 'Off by one', body: '' };
    const comment = { ...bug, line: 18, endLine: 18, body: '`neighbours` has no comment.' };
    const met = (verdict: string, findings: object[], complete = true) =>
      calls.filter((call) => call.met({ verdict, findings, complete })).map(({ id }) => id);
    const planted = ['codex-planted-bug', 'claude-planted-bug', 'claude-low'];
    expect(met('fail', [bug])).toEqual(planted);
    expect(met('fail', [bug, comment]).sort()).toEqual(
      [...planted, 'codex-focus', 'claude-focus'].sort(),
    );
    expect(met('fail', [comment])).toEqual([]);
    expect(met('fail', [{ ...bug, line: null, endLine: null }])).toEqual([]);
    expect(met('pass', [])).toEqual(['codex-clean', 'claude-clean']);
    expect(met('pass', [comment])).toEqual(['claude-clean']);
    expect(met('pass', [], false)).toEqual(['codex-clean']);
  });

  it('runs every call and leaves a result and scrubbed captures', async ({ runs, cwd }) => {
    const binaries = Object.fromEntries(
      ['codex', 'claude'].map((name) => [name, join(root, `test/bin/fake-${name}.mjs`)]),
    );
    for (const fake of Object.values(binaries)) await chmod(fake, 0o755);
    const home = join(cwd, 'codex-home');
    await mkdir(home);
    await writeFile(join(home, 'auth.json'), '{"OPENAI_API_KEY":"fake"}');
    const routes = join(cwd, 'routes.json');
    await writeFile(
      routes,
      JSON.stringify({
        version: 1,
        calls: Object.entries({
          'codex-planted-bug': 'codex-review-findings',
          'codex-clean': 'codex-review-clean',
          'codex-focus': 'codex-review-usage-limit',
          'claude-planted-bug': 'claude-review-findings',
          'claude-clean': 'claude-review-clean',
          'claude-low': 'claude-review-second-look',
          'claude-focus': 'claude-review-budget',
        }).map(([step, scenario]) => ({ step, scenario })),
      }),
    );
    const log = join(cwd, 'log.jsonl');
    vi.stubEnv('CODEX_HOME', home);
    vi.stubEnv('QUIET_CHOIR_FAKE_ROUTES', routes);
    vi.stubEnv('QUIET_CHOIR_FAKE_LOG', log);
    vi.stubEnv('QUIET_CHOIR_FAKE_VERSION', '2.1.358');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { block, out, good } = await runs.track(
      captureReviews({
        api,
        directory: cwd,
        harnesses: ['codex', 'claude'],
        binaries,
        signal: runs.signal,
      }),
    );
    expect(good).toBe(false);
    const line = (start: string, end: string) =>
      expect.stringMatching(new RegExp(`^${start} \\(.*\\), \\d+ s, ${end}$`, 'u')) as unknown;
    expect(block.split('\n')).toEqual([
      '--- review captures, from here ---',
      'as expected 2 of 7',
      'codex 2.1.358',
      'claude 2.1.358',
      line('1\\. codex-planted-bug: fail, LOOK', '39 tokens'),
      '   verdict from: harness',
      '   high math.ts:1 Restore addition in add',
      '   medium math.ts:2 Guard against zero',
      line('2\\. codex-clean: pass, as expected', '13 tokens'),
      '   verdict from: harness',
      line('3\\. codex-focus: rate-limit, LOOK', 'unknown tokens'),
      expect.stringMatching(/^ {3}why: .*usage limit/u),
      line('4\\. claude-planted-bug: fail, LOOK', '70 tokens, \\$0\\.00'),
      '   verdict from: findings',
      '   high math.ts:1 add subtracts. Fix: restore the plus.',
      '   medium math.ts:2 No check for zero. Fix: throw.',
      '   low math.ts:3 div has no comment. Fix: add one.',
      expect.stringMatching(/^ {3}warning: REVIEW\.md wasn't followed/u),
      '   warning: Role text: 1 permission denials reported (Bash).',
      line('5\\. claude-clean: pass, as expected', '60 tokens, \\$0\\.00'),
      '   verdict from: findings',
      line('6\\. claude-low: pass, LOOK', '40 tokens, \\$0\\.00'),
      '   verdict from: findings, NOT COMPLETE',
      '   warning: The review is not complete. Claude did not finish its second look at the change.',
      line('7\\. claude-focus: budget-limit, LOOK', '10 tokens, \\$0\\.00'),
      expect.stringMatching(/^ {3}why: .*maximum budget/u),
      '--- to here ---',
    ]);
    expect((await readdir(out)).sort()).toEqual([
      'claude-review-real-clean.json',
      'claude-review-real-focus.json',
      'claude-review-real-low.json',
      'claude-review-real-planted-bug.json',
      'codex-review-real-clean.json',
      'codex-review-real-focus.json',
      'codex-review-real-planted-bug.json',
      'result.txt',
    ]);
    expect(await readFile(join(out, 'result.txt'), 'utf8')).toBe(`${block}\n`);
    // The same shape and content as the capture that was replayed, and that the adapter tests use.
    const read = async (path: string) =>
      JSON.parse(await readFile(path, 'utf8')) as { stdout: string };
    for (const name of ['codex', 'claude']) {
      const replayed = await read(
        join(root, `test/fixtures/harness-review/${name}-review-findings.json`),
      );
      const args = /"args":"[^"]*"/u;
      const kept = await read(join(out, `${name}-review-real-planted-bug.json`));
      expect({ ...kept, stdout: kept.stdout.replace(args, '') }).toEqual({
        ...replayed,
        stdout: replayed.stdout.replace(args, ''),
        // What the fake program says for --version.
        version: '2.1.358',
      });
    }
    const sent = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((text) => JSON.parse(text) as { argv: string[]; stdin: string });
    expect(sent.slice(0, 3).map(({ argv }) => argv.at(-2))).toEqual([
      '--base',
      '--commit',
      '--base',
    ]);
    expect(
      sent.map(({ argv, stdin }) => `${argv.join(' ')}${stdin}`.includes('doc comment')),
    ).toEqual([false, false, true, false, false, false, true]);
    const claude = sent.slice(3);
    expect(claude.map(({ argv }) => argv[argv.indexOf('--max-budget-usd') + 1])).toEqual(
      Array(4).fill('3'),
    );
    expect(claude.map(({ stdin }) => /"args":"(\w+) \w{40}(\.+)/u.exec(stdin)?.slice(1))).toEqual([
      ['high', '...'],
      ['high', '..'],
      ['low', '...'],
      ['high', '...'],
    ]);
  });

  it('takes out what names the person, the machine or an account', () => {
    const id = '0198f000-1111-7222-8333-444455556666';
    const scrub = scrubber([['/tmp/x/repository', '/fixture']]);
    expect(scrub(`/tmp/x/repository/a.ts ${homedir()}/notes ${id} ${id}`)).toBe(
      '/fixture/a.ts /home/user/notes 00000000-0000-4000-8000-000000000001 00000000-0000-4000-8000-000000000001',
    );
    expect(
      scrub('for jo.doe+x@mail.example.com with sk-proj-abcdefgh_1 and eyJhbGci.eyJz.c-_1'),
    ).toBe('for <email> with <key> and <token>');
    // In a line of JSON the same text can follow an escaped line break.
    const line = JSON.stringify({
      out: 'user\njo@example.com\nsk-abcdefgh1\neyJhbGci.x disk-usage-x',
    });
    expect(JSON.parse(scrub(line))).toEqual({
      out: 'user\n<email>\n<key>\n<token> disk-usage-x',
    });
  });

  it('never calls a run that stopped early complete', () => {
    const one = { id: 'clean', expect: 'x', outcome: 'pass', met: true, seconds: 1, tokens: 2 };
    expect(resultBlock([one], { codex: undefined })).toContain(
      'as expected 1 of 3, INCOMPLETE: 1 of 3 calls were started\ncodex unknown',
    );
    expect(resultBlock([one], { codex: '1.2.3', claude: '2.1.358' })).toContain(
      'as expected 1 of 7, INCOMPLETE: 1 of 7 calls were started\ncodex 1.2.3\nclaude 2.1.358',
    );
  });
});
