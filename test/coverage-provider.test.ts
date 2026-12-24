import { execFile } from 'node:child_process';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect } from 'vitest';

import vitestConfig from '../vitest.config.js';
import { transferCounts, type FileCounts } from './setup/coverage-provider.js';
import { it } from './setup/state-dir.js';

// The coverage provider that counts what ran in the modules that workflow loads import (#909, #911).

const engine = `/** The compilers drop types and comments, so their offsets differ from this text's. */
export interface Limits {
  readonly high: number;
}

export function neverCalled(limits: Limits): number {
  return limits.high * 2;
}

const level = (value: number, limits: Limits): string => {
  if (value > limits.high) {
    return 'above';
  } else if (value === limits.high) return 'equal';
  return 'below';
};

export function calledInCopies(value: number): string {
  return level(value, { high: 3 });
}

export function calledHere(): string {
  return value(1);
}

function value(number: number): string {
  return \`plain \${String(number)}\`;
}
`;

const loadTest = `import { register as registerCommonJs } from 'tsx/cjs/api';
import { register } from 'tsx/esm/api';
import { expect, it } from 'vitest';
import { calledHere } from '../src/engine.js';

it('loads the engine again, as a workflow does', async () => {
  expect(calledHere()).toBe('plain 1');
  const path = '../src/engine.ts';
  for (const [namespace, value, level] of [['a', 3, 'equal'], ['b', 1, 'below'], ['c', 1, 'below']]) {
    const copy = await register({ namespace }).import(path, import.meta.url);
    expect(copy.calledInCopies(value)).toBe(level);
  }
  const copy = registerCommonJs({ namespace: 'd' }).require(path, import.meta.url);
  expect(copy.calledInCopies(1)).toBe('below');
});
`;

describe('coverage provider', () => {
  it('is the provider that the Vitest configuration uses', () => {
    expect(vitestConfig.test?.coverage).toMatchObject({
      provider: 'custom',
      customProviderModule: 'test/setup/coverage-provider.ts',
    });
  });

  it('is loaded by Node, because --merge-reports restores transformed modules without their code', () => {
    const external = vitestConfig.test?.server?.deps?.external ?? [];
    const path = fileURLToPath(new URL('./setup/coverage-provider.ts', import.meta.url));
    expect(external.some((pattern) => pattern instanceof RegExp && pattern.test(path))).toBe(true);
  });

  it('reports what ran in the modules that tsx loaded', async ({ cwd, runs }) => {
    const modules = dirname(dirname(createRequire(import.meta.url).resolve('vitest/package.json')));
    await symlink(modules, join(cwd, 'node_modules'));
    await writeFile(join(cwd, 'package.json'), '{"type":"module"}');
    await mkdir(join(cwd, 'src'));
    await writeFile(join(cwd, 'src/engine.ts'), engine);
    await mkdir(join(cwd, 'test'));
    await writeFile(join(cwd, 'test/load.test.ts'), loadTest);
    const provider = fileURLToPath(new URL('setup/coverage-provider.ts', import.meta.url));

    const { stderr } = await runs.track(
      promisify(execFile)(
        process.execPath,
        [
          join(modules, 'vitest/vitest.mjs'),
          'run',
          '--coverage.enabled',
          '--coverage.provider=custom',
          `--coverage.customProviderModule=${provider}`,
          '--coverage.include=src/**/*.ts',
          '--coverage.reporter=json',
        ],
        { cwd, env: { ...process.env, DEBUG: 'vitest:coverage' }, signal: runs.signal },
      ),
    );

    const report = JSON.parse(
      await readFile(join(cwd, 'coverage/coverage-final.json'), 'utf8'),
    ) as Record<string, FileCounts>;
    const [file, ...others] = Object.values(report);
    expect([file?.path, others]).toEqual([join(cwd, 'src/engine.ts'), []]);
    const { statementMap, fnMap, s, f, b } = file ?? ({} as FileCounts);
    const lines = engine.split('\n');
    const byLine = (map: Record<string, { start: { line: number } }>, hits: typeof s) =>
      Object.entries(map).map(([id, { start }]) => [lines[start.line - 1]?.trim(), hits[id]]);
    const starts = Object.entries(fnMap).map(([id, { decl }]) => [id, decl] as const);
    expect(byLine(Object.fromEntries(starts), f)).toEqual([
      ['export function neverCalled(limits: Limits): number {', 0],
      ['const level = (value: number, limits: Limits): string => {', 4],
      ['export function calledInCopies(value: number): string {', 4],
      ['export function calledHere(): string {', 1],
      ['function value(number: number): string {', 1],
    ]);
    expect(byLine(statementMap, s)).toEqual([
      ['return limits.high * 2;', 0],
      ['const level = (value: number, limits: Limits): string => {', 5],
      ['if (value > limits.high) {', 4],
      ["return 'above';", 0],
      ["} else if (value === limits.high) return 'equal';", 4],
      ["} else if (value === limits.high) return 'equal';", 1],
      ["return 'below';", 3],
      ['return level(value, { high: 3 });', 4],
      ['return value(1);', 1],
      ['return `plain ${String(number)}`;', 1],
    ]);
    // Taken and not taken, for the `if` and the `else if`.
    expect(Object.values(b)).toEqual([
      [0, 4],
      [1, 3],
    ]);
    // Vite's text, and tsx's as an ES module and as CommonJS: the three ES module copies count once.
    expect(stderr).toContain('Converting 3/3');
  });
});

describe('transferCounts', () => {
  const at = (line: number, column: number) => ({ start: { line, column } });
  /** The coverage of a file whose statements start at these places, with their counts. */
  const statements = (...entries: [start: ReturnType<typeof at>, count: number][]): FileCounts => ({
    ...{ path: '/src/a.ts', fnMap: {}, branchMap: {}, f: {}, b: {} },
    statementMap: Object.fromEntries(entries.map(([start], id) => [id, start])),
    s: Object.fromEntries(entries.map(([, count], id) => [id, count])),
  });

  it('pairs entries with the same start, and as many others between two of these', () => {
    const target = statements([at(1, 0), 0], [at(4, 7), 0], [at(5, 0), 0], [at(9, 2), 0]);
    const source = statements([at(9, 8), 6], [at(5, 0), 7], [at(1, 0), 8], [at(4, 2), 9]);
    transferCounts(target, source);
    expect(target.s).toEqual({ 0: 8, 1: 9, 2: 7, 3: 6 });
  });

  it('keeps the count of an entry that only the target has', () => {
    const target = statements([at(1, 0), 0], [at(3, 0), 0], [at(5, 0), 0], [at(7, 4), 0]);
    const source = statements([at(1, 0), 1], [at(5, 0), 2], [at(7, 8), 3]);
    transferCounts(target, source);
    expect(target.s).toEqual({ 0: 1, 1: 0, 2: 2, 3: 3 });
  });
});
