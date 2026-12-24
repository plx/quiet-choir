// The paid experiment of the report tool (#24) is for a person: without a terminal, or with --dry-run,
// it calls nobody and says so. What it costs and prints is tested here without a call.
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect } from 'vitest';
import { it } from './setup/state-dir.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const script = join(root, 'scripts/report-experiment.mjs');
// A plain script without declarations.
const { costStatement, firstLine, resultBlock } = (await import(pathToFileURL(script).href)) as {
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
