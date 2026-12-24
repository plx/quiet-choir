// The paid review captures (#670) are for a person: without a terminal, or with --dry-run, the script
// calls nobody and says so. What it runs, keeps and prints is tested here with the fake Codex.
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
    binary: string;
    signal: AbortSignal;
  }) => Promise<{ block: string; out: string; good: boolean }>;
  changedModule: (bug: boolean) => string;
  resultBlock: (results: object[], version: string | undefined) => string;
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
// One test makes three whole reviews. measured: 2.4 s at a load average of 17 and 2.1 s at 29, on 4 cores.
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
    expect(result.stderr).toBe('These calls cost money, so they need a person at a terminal.\n');
  });

  it('prints only the plan with --dry-run', async ({ runs }) => {
    const result = await start(['--dry-run'], runs.signal);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('- clean: a good review accepts the change');
    expect(result.stdout).toContain('Dry run: nothing was called.');
    expect((await start(['--all'], runs.signal)).code).toBe(1);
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
    const met = (verdict: string, findings: object[]) =>
      calls.filter((call) => call.met({ verdict, findings })).map(({ id }) => id);
    expect(met('fail', [bug])).toEqual(['planted-bug']);
    expect(met('fail', [bug, comment])).toEqual(['planted-bug', 'focus']);
    expect(met('fail', [comment])).toEqual([]);
    expect(met('fail', [{ ...bug, line: null, endLine: null }])).toEqual([]);
    expect(met('pass', [])).toEqual(['clean']);
  });

  it('runs the three calls and leaves a result and scrubbed captures', async ({ runs, cwd }) => {
    const fake = join(root, 'test/bin/fake-codex.mjs');
    await chmod(fake, 0o755);
    const home = join(cwd, 'codex-home');
    await mkdir(home);
    await writeFile(join(home, 'auth.json'), '{"OPENAI_API_KEY":"fake"}');
    const routes = join(cwd, 'routes.json');
    await writeFile(
      routes,
      JSON.stringify({
        version: 1,
        calls: [
          { step: 'planted-bug', scenario: 'codex-review-findings' },
          { step: 'clean', scenario: 'codex-review-clean' },
          { step: 'focus', scenario: 'codex-review-usage-limit' },
        ],
      }),
    );
    const log = join(cwd, 'log.jsonl');
    vi.stubEnv('CODEX_HOME', home);
    vi.stubEnv('QUIET_CHOIR_FAKE_ROUTES', routes);
    vi.stubEnv('QUIET_CHOIR_FAKE_LOG', log);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { block, out, good } = await runs.track(
      captureReviews({ api, directory: cwd, binary: fake, signal: runs.signal }),
    );
    expect(good).toBe(false);
    expect(block.split('\n')).toEqual([
      '--- review captures, from here ---',
      'as expected 1 of 3',
      expect.stringMatching(/^codex \d+\.\d+\.\d+$/u),
      expect.stringMatching(/^1\. planted-bug: fail, LOOK \(.*\), \d+ s, 39 tokens$/u),
      '   verdict from: harness',
      '   high math.ts:1 Restore addition in add',
      '   medium math.ts:2 Guard against zero',
      expect.stringMatching(/^2\. clean: pass, as expected \(.*\), \d+ s, 13 tokens$/u),
      '   verdict from: harness',
      expect.stringMatching(/^3\. focus: rate-limit, LOOK \(.*\), \d+ s, unknown tokens$/u),
      expect.stringMatching(/^ {3}why: .*usage limit/u),
      '--- to here ---',
    ]);
    expect((await readdir(out)).sort()).toEqual([
      'codex-review-real-clean.json',
      'codex-review-real-focus.json',
      'codex-review-real-planted-bug.json',
      'result.txt',
    ]);
    expect(await readFile(join(out, 'result.txt'), 'utf8')).toBe(`${block}\n`);
    // The same shape and content as the capture that was replayed, and that the adapter tests use.
    const read = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as object;
    const replayed = await read(
      join(root, 'test/fixtures/harness-review/codex-review-findings.json'),
    );
    expect(await read(join(out, 'codex-review-real-planted-bug.json'))).toEqual({
      ...replayed,
      // What the fake program says for --version.
      version: expect.any(String) as unknown,
    });
    const sent = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
    expect(sent.map((argv) => argv.at(-2))).toEqual(['--base', '--commit', '--base']);
    expect(sent.map((argv) => argv.some((arg) => arg.includes('doc comment')))).toEqual([
      false,
      false,
      true,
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
    expect(resultBlock([one], undefined)).toContain(
      'as expected 1 of 3, INCOMPLETE: 1 of 3 calls were started\ncodex unknown',
    );
  });
});
