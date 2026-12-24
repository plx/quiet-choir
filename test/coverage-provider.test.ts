import v8 from '@vitest/coverage-v8';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { register } from 'tsx/esm/api';
import { describe, expect } from 'vitest';
import type { CoverageProvider, CoverageProviderModule, Vitest } from 'vitest/node';

import vitestConfig from '../vitest.config.js';
import coverageProvider, { sharedUrl } from './setup/coverage-provider.js';
import { it } from './setup/state-dir.js';

// The coverage provider that converts repeated loads of a module once (#909).

const source = 'export const twice = (value) => (value > 1 ? value * 2 : 0);\n';
const body = source.indexOf('(value)');
const branch = source.indexOf('value * 2');

/** What V8 reports for one copy of `source` after `calls` calls, all of them with 0. */
function script(url: string, calls: number, startOffset = 0) {
  const range = (start: number, end: number, count: number) => ({
    startOffset: start,
    endOffset: end,
    count,
  });
  const end = source.length;
  return {
    scriptId: '1',
    url,
    startOffset,
    functions: [
      { functionName: '', isBlockCoverage: true, ranges: [range(0, end, 1)] },
      {
        functionName: 'twice',
        isBlockCoverage: true,
        ranges: [range(body, end - 2, calls), range(branch, branch + 9, 0)],
      },
    ],
  };
}

/** Report the scripts of each test file through a provider; `transformed` are the URLs it converted. */
async function report(
  module: CoverageProviderModule,
  root: string,
  testFiles: readonly ReturnType<typeof script>[][],
) {
  const transformed: string[] = [];
  const project = {
    config: { root, experimental: {} },
    isBrowserEnabled: () => false,
    vite: {
      environments: {
        ssr: {
          transformRequest: (url: string) => {
            transformed.push(url);
            return Promise.resolve({ code: source, map: null });
          },
        },
      },
    },
  };
  const provider: CoverageProvider = await module.getProvider();
  await provider.initialize({
    version: (provider as CoverageProvider & { version: string }).version,
    _coverageOptions: { include: ['src/**/*.ts'], processingConcurrency: 1 },
    config: { root },
    projects: [project],
    getProjectByName: () => project,
    getRootProject: () => project,
  } as unknown as Vitest);
  for (const result of testFiles) {
    const coverage = join(root, `${randomUUID()}.json`);
    await writeFile(coverage, JSON.stringify({ result }));
    await provider.onAfterSuiteRun({
      coverage,
      environment: 'ssr',
      projectName: '',
      testFiles: [coverage],
    });
  }
  const map = await provider.generateCoverage({ allTestsRun: false });
  return { transformed, report: JSON.parse(JSON.stringify(map)) as Record<string, unknown> };
}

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

  it('gives the report of the V8 provider, but converts the copies of a module once', async ({
    cwd,
  }) => {
    const file = join(cwd, 'src/twice.ts');
    await mkdir(join(cwd, 'src'));
    await writeFile(file, source);
    const url = pathToFileURL(file).href;
    const copy = () => `${url}?tsx-namespace=${randomUUID()}`;
    const testFiles = () => [
      [script(url, 1), script(copy(), 2), script(copy(), 0)],
      [script(copy(), 4), script(copy(), 8)],
    ];

    const expected = await report(v8, cwd, testFiles());
    const actual = await report(coverageProvider, cwd, testFiles());

    expect(actual.report).toEqual(expected.report);
    expect(Object.keys(actual.report)).toEqual([file]);
    expect(actual.report[file]).toMatchObject({ f: { 0: 15 } });
    expect(expected.transformed).toHaveLength(5);
    expect(actual.transformed).toEqual([file, `${file}?tsx-namespace=shared-0`]);
  });
});

describe('sharedUrl', () => {
  it('is the same for each load of a module through tsx', async ({ cwd }) => {
    const file = join(cwd, 'module.mts');
    await writeFile(file, 'export const url: string = import.meta.url;\n');
    const load = async () => {
      const loader = register({ namespace: randomUUID() });
      const module = (await loader.import(file, import.meta.url)) as { url: string };
      return module.url;
    };
    const first = await load();
    const second = await load();
    expect(first).not.toBe(second);
    expect(sharedUrl({ url: first, startOffset: 0 })).toBe(
      sharedUrl({ url: second, startOffset: 0 }),
    );
  });

  it('keeps apart scripts whose offsets differ, and scripts without a namespace', () => {
    const url = 'file:///src/a.ts';
    const copy = `${url}?tsx-namespace=${randomUUID()}`;
    expect(sharedUrl({ url, startOffset: 209 })).toBe(url);
    expect(sharedUrl({ url: copy, startOffset: 0 })).not.toBe(url);
    expect(sharedUrl({ url: copy, startOffset: 0 })).not.toBe(
      sharedUrl({ url: copy, startOffset: 209 }),
    );
  });
});
