// The paid experiments of the report tool (#24) and of continued sessions (#23) are for a person:
// without a terminal, or with --dry-run, they call nobody and say so. What they cost and print is
// tested here without a call, and the second one also runs with an agent that is no model.
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect } from 'vitest';
import * as library from '../src/index.js';
import type { Harness, JsonValue } from '../src/index.js';
import { it } from './setup/state-dir.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(root, 'scripts/report-experiment.mjs');
// A plain script without declarations.
/** What the second part finds out about one program. */
interface Continued {
  readonly program: string;
  readonly killedAt: number | null;
  readonly continued: boolean;
  readonly newSession?: string;
  readonly repeated: string[];
  readonly right: boolean;
  readonly error?: string;
  readonly starts: { seconds: number; costUsd: number | null; tokens: number | null }[];
}
const { continueBlock, costStatement, firstLine, killAndContinue, resultBlock } = (await import(
  pathToFileURL(script).href
)) as {
  continueBlock: (
    results: Continued[],
    versions: Record<string, string | undefined>,
    planned: number,
  ) => string;
  killAndContinue: (
    program: string,
    options: {
      library: typeof library;
      harness: Harness;
      directory: string;
      signal: AbortSignal;
    },
  ) => Promise<Continued>;
  costStatement: (programs: string[]) => string;
  firstLine: (error: string | undefined) => string;
  resultBlock: (
    results: object[],
    versions: Record<string, string | undefined>,
    planned: number,
  ) => string;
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

describe('scripts/report-experiment.mjs', () => {
  it('states the largest cost first, and stops without a terminal', async ({ runs }) => {
    const result = await start([], runs.signal);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('At most about $2.50');
    expect(result.stdout).toContain('Codex: 5 calls, each stopped after 3 minutes.');
    expect(result.stderr).toBe(
      'This experiment costs money, so it needs a person at a terminal.\n',
    );
  });

  it('prints only the plan with --dry-run, for one program', async ({ runs }) => {
    const result = await start(['--claude', '--dry-run'], runs.signal);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('5 short answers');
    expect(result.stdout).not.toContain('Codex:');
    expect(result.stdout).toContain('Dry run: nothing was called.');
    expect((await start(['--all'], runs.signal)).code).toBe(1);
  });

  it('gives a block to paste, which passes from nine of ten calls on', () => {
    expect(costStatement(['codex'])).not.toContain('$');
    const call = (outcome: string, program = 'claude') => ({
      program,
      outcome,
      ...(outcome === 'accepted' ? {} : { error: `It was ${outcome}.\nAnd more.` }),
      rejected: 1,
      seconds: 12,
      costUsd: program === 'claude' ? 0.02 : null,
      tokens: 1200,
    });
    const nine = Array.from({ length: 9 }, () => call('accepted'));
    const block = resultBlock(
      [...nine, call('no-report', 'codex')],
      { claude: '2.1.300', codex: undefined },
      10,
    );
    expect(block).toContain('accepted 9 of 10: PASS');
    // Only the call that was not accepted says why, in one line.
    expect(block).toContain(
      '10. codex: no-report, 1 refused, 12 s, cost unknown, 1200 tokens\n   why: It was no-report.\nClaude',
    );
    expect(block.match(/why:/gu)).toHaveLength(1);
    expect(firstLine('x'.repeat(201))).toBe(`${'x'.repeat(199)}…`);
    expect(firstLine(undefined)).toBe('no reason given');
    expect(block).toContain('codex unknown');
    expect(block).toContain('Claude Code reported $0.18 in all');
    expect(resultBlock(nine.slice(0, 4).concat(call('declined')), {}, 5)).toContain('4 of 5: FAIL');
    // A run that stopped early is no pass, however good its calls were.
    expect(resultBlock(nine, {}, 10)).toContain(
      'accepted 9 of 10: INCOMPLETE, 9 of 10 calls were started',
    );
    expect(resultBlock([], {}, 5)).toContain('accepted 0 of 5: INCOMPLETE');
  });
});

describe('its second part, --continue', () => {
  it('has a cost statement and a yes of its own', async ({ runs }) => {
    const result = await start(['--continue'], runs.signal);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('At most about $1.00');
    expect(result.stdout).toContain('Codex: 1 task, started twice');
    expect(result.stdout).not.toContain('short answers');
    expect(result.stderr).toBe(
      'This experiment costs money, so it needs a person at a terminal.\n',
    );
    const dry = await start(['--continue', '--claude', '--dry-run'], runs.signal);
    expect(dry).toMatchObject({ code: 0, stderr: '' });
    expect(dry.stdout).toContain('of one program a task of 15 small steps');
    expect(dry.stdout).toContain('Dry run: nothing was called.');
  });

  const good = (program: string): Continued => ({
    program,
    killedAt: 10,
    continued: true,
    repeated: [],
    right: true,
    starts: [
      { seconds: 60, costUsd: null, tokens: null },
      { seconds: 20, costUsd: 0.1, tokens: 900 },
    ],
  });

  it('passes only when every program was killed and went on without a step twice', () => {
    const both = [good('claude'), good('codex')];
    const block = continueBlock(both, { claude: '2.1.300' }, 2);
    expect(block).toContain('continued 2 of 2: PASS');
    expect(block).toContain('claude: killed after step 10, went on with the session, repeated');
    expect(block).toContain('   start 2: 20 s, $0.100, 900 tokens');
    const failed: [Partial<Continued>, string][] = [
      [{ continued: false, newSession: 'x' }, 'started again (x)'],
      [{ repeated: ['3', '4'] }, 'repeated 3, 4'],
      [{ right: false, error: 'wrong\nwords' }, '   why: wrong\n---'],
    ];
    for (const [change, text] of failed) {
      const said = continueBlock([good('claude'), { ...good('codex'), ...change }], {}, 2);
      expect(said).toContain('continued 1 of 2: FAIL');
      expect(said).toContain(text);
    }
  });

  it('is no pass for a run that stopped early, however well it went until then', () => {
    expect(continueBlock([good('claude')], {}, 2)).toContain(
      'INCOMPLETE, 1 of 2 sessions were killed and started again',
    );
    const once = { ...good('codex'), starts: good('codex').starts.slice(0, 1), killedAt: null };
    expect(continueBlock([good('claude'), once], {}, 2)).toContain('INCOMPLETE, 1 of 2');
    expect(continueBlock([], {}, 1)).toContain('continued 0 of 1: INCOMPLETE');
  });

  /** An agent that does the steps itself, and that knows after a kill what it did unless `forgets`. */
  function agent(directory: string, forgets: boolean): Harness {
    const words: string[] = [];
    const run = promisify(execFile);
    return {
      kind: 'cli',
      sessionFiles: () => ({ directory, patterns: ['{session}.jsonl'] }),
      invoke: async ({ cwd }, { continueFrom, onSession, report, signal }) => {
        await onSession?.('the-session');
        await writeFile(join(directory, 'the-session.jsonl'), 'x');
        if (forgets && continueFrom) words.length = 0;
        while (words.length < 15) {
          signal.throwIfAborted();
          const args = ['step.mjs', String(words.length + 1), words.at(-1) ?? 'start'];
          words.push((await run(process.execPath, args, { cwd })).stdout.trim());
        }
        await report?.submit({ words } satisfies JsonValue);
        return { text: 'Done.', sessionId: 'the-session' };
      },
    };
  }

  // measured: 1.0 s and 1.6 s alone (15 and 25 starts of node)
  it.for([false, true])(
    'kills the agent, resumes the run and counts what it did twice: %s',
    { timeout: 15_000 },
    async (forgets, { cwd, runs }) => {
      const result = await runs.track(
        killAndContinue('claude', {
          library,
          harness: agent(cwd, forgets),
          directory: cwd,
          signal: runs.signal,
        }),
      );
      expect(result).toMatchObject({ continued: true, right: true, starts: [{}, {}] });
      const killedAt = result.killedAt ?? 0;
      expect(killedAt).toBeGreaterThanOrEqual(10);
      expect(killedAt).toBeLessThan(15);
      expect(result.repeated).toHaveLength(forgets ? killedAt - 2 : 0);
    },
  );
});
