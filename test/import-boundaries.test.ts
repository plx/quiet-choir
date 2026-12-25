// Guards the import boundaries that eslint.config.mjs owns (#818): quiet-choir/std builds only on
// the public entry point, the workflow layer never imports what is built on it, and the pure modules
// keep their own guards. In a flat config, a later entry for the same rule and file replaces the
// earlier one, so a new guard can turn an old one off without any lint error. The last suite
// therefore compares every guard the config declares with the configuration ESLint calculates for
// each file the guard names.
//
// The two rules read static imports and re-exports, and `consistent-type-imports` rejects the
// `import('...')` type query that would get around them. A dynamic `import()` is not checked.
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { ESLint, type Linter } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

import packageJson from '../package.json' with { type: 'json' };

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const boundaryRule = 'no-restricted-imports';
const pureModuleRule = '@typescript-eslint/no-restricted-imports';
const typeQueryRule = '@typescript-eslint/consistent-type-imports';

const ordinaryRuntimeModule = 'src/workflow/runtime/runner.ts';
const pureRuntimeModule = 'src/workflow/runtime/replay-decision.ts';
const perCallKeysModule = 'src/workflow/runtime/per-call-keys.ts';
const stdModule = 'src/std/aggregate.ts';

/**
 * The project's real rules, without the type information the import rules never read: building the
 * program costs seconds, and it would refuse a module that does not exist yet.
 */
const importLinter = new ESLint({
  cwd: projectRoot,
  overrideConfig: { languageOptions: { parserOptions: { projectService: false } } },
  ruleFilter: ({ ruleId }) => [boundaryRule, pureModuleRule, typeQueryRule].includes(ruleId),
});

/** Lint `code` as if it were the text of `file`, and return each finding as `rule: message`. */
async function lint(file: string, code: string): Promise<string[]> {
  const [result] = await importLinter.lintText(`${code}\n`, { filePath: join(projectRoot, file) });
  if (result === undefined) throw new Error(`${file} is ignored by eslint.config.mjs`);
  return result.messages.map(({ ruleId, message }) => `${ruleId ?? 'parse error'}: ${message}`);
}

/** Every static form that depends on a module, for its values or only for its types. */
const importForms = {
  'a value import': (specifier: string) => `import { name } from '${specifier}';`,
  'a type import': (specifier: string) => `import type { Name } from '${specifier}';`,
  'an inline type import': (specifier: string) => `import { type Name } from '${specifier}';`,
  'a side-effect import': (specifier: string) => `import '${specifier}';`,
  'a value re-export': (specifier: string) => `export { name } from '${specifier}';`,
  'a type re-export': (specifier: string) => `export type { Name } from '${specifier}';`,
  'a star re-export': (specifier: string) => `export * from '${specifier}';`,
  'a type star re-export': (specifier: string) => `export type * from '${specifier}';`,
};

const allForms = Object.entries(importForms);

// Loading ESLint, its plugins and the config takes about a second, which no single test should pay.
beforeAll(async () => {
  await lint(stdModule, '');
});

describe('quiet-choir/std import boundary', () => {
  const forbidden = [
    'zod',
    'zod/v4',
    '@oclif/core',
    'quiet-choir',
    '../workflow/runtime/model.js',
    '../workflow/runtime/identity.js',
    '../integrations/github.js',
    '../harness-kit.js',
    '../../src/index.js',
    './nested/lenses.js',
  ];

  it.each(allForms)('rejects %s of anything else', async (_form, write) => {
    for (const specifier of forbidden) {
      expect(await lint(stdModule, write(specifier)), specifier).toEqual([
        expect.stringMatching(
          /^no-restricted-imports: .*quiet-choir\/std must import only the public quiet-choir entry point \(\.\.\/index\.js, which also exports z\), its sibling modules and node: built-ins/u,
        ),
      ]);
    }
  });

  it.each(allForms)(
    'allows %s of the entry point, a sibling or a Node built-in',
    async (_form, write) => {
      for (const specifier of ['../index.js', './pattern-kit.js', './text.js', 'node:crypto']) {
        expect(await lint(stdModule, write(specifier)), specifier).toEqual([]);
      }
    },
  );
});

describe('workflow runtime import boundary', () => {
  /** The package subpaths that publish std or an integration, so a new one is covered or fails. */
  const publishedSubpaths = Object.entries(packageJson.exports).flatMap(([subpath, target]) =>
    typeof target !== 'string' && /^\.\/dist\/(?:std|integrations)\//u.test(target.default)
      ? [subpath.replace('.', 'quiet-choir')]
      : [],
  );
  const forbidden = [
    '../../std/index.js',
    '../../std/types.js',
    '../../integrations/github.js',
    '../../cli/launcher.js',
    '../../commands/workflow/execute.js',
    // Longer spellings of the same modules, and their compiled copies.
    '../../../src/std/index.js',
    '../.././std/types.js',
    '../../../dist/cli/launcher.js',
    '@oclif/core',
    '@oclif/core/flags',
    'oclif',
    ...publishedSubpaths,
  ];
  const allowed = [
    'zod',
    'node:crypto',
    './commands.js',
    '../prompts/error.js',
    '../../harnesses/definition.js',
    '../../harnesses/builtins/capability-keys.js',
    '../../processes/supervisor.js',
    '../../worktrees/git.js',
  ];
  const boundaryFinding: unknown = expect.stringMatching(
    /^no-restricted-imports: .*The workflow runtime and loader must not import quiet-choir\/std, the integrations, the CLI, its commands or oclif: .*Move the shared code into src\/workflow\/runtime/u,
  );

  it('covers every package subpath that publishes std or an integration', () => {
    expect(publishedSubpaths).toEqual(
      expect.arrayContaining(['quiet-choir/std', 'quiet-choir/decision', 'quiet-choir/github']),
    );
  });

  it.each(allForms)('rejects %s of what is built on the runtime', async (_form, write) => {
    for (const specifier of forbidden) {
      expect(await lint(ordinaryRuntimeModule, write(specifier)), specifier).toEqual([
        boundaryFinding,
      ]);
      // The pure module's own guard allows type imports; the boundary still rejects them.
      expect(await lint(pureRuntimeModule, write(specifier)), specifier).toContainEqual(
        boundaryFinding,
      );
    }
  });

  it.each(['src/workflow/team.ts', 'src/workflow/runtime/not-written-yet.ts'])(
    'covers %s',
    async (file) => {
      const root = file === 'src/workflow/team.ts' ? '..' : '../..';
      for (const area of ['std/types.js', 'integrations/github.js', 'cli/launcher.js']) {
        expect(await lint(file, `import type { Name } from '${root}/${area}';`)).toEqual([
          boundaryFinding,
        ]);
      }
    },
  );

  it.each(allForms)('allows %s of a dependency the runtime declares', async (_form, write) => {
    for (const specifier of allowed) {
      expect(await lint(ordinaryRuntimeModule, write(specifier)), specifier).toEqual([]);
    }
  });

  it('keeps the value-import guard of a pure module', async () => {
    const guard: unknown = expect.stringMatching(
      /^@typescript-eslint\/no-restricted-imports: .*must stay free of I\/O: import values only from \.\/step-error\.js, \.\/configuration-error\.js, \.\/access-class\.js, \.\/saved-report\.js and \.\/continue-session\.js/u,
    );
    for (const specifier of ['node:fs/promises', './store.js', '../../harnesses/definition.js']) {
      expect(await lint(pureRuntimeModule, importForms['a value import'](specifier))).toEqual([
        guard,
      ]);
      expect(await lint(pureRuntimeModule, importForms['a type import'](specifier))).toEqual([]);
    }
    expect(await lint(pureRuntimeModule, importForms['a value import']('./step-error.js'))).toEqual(
      [],
    );
  });

  it('keeps the per-call-only keys free of every value import', async () => {
    const guard: unknown = expect.stringMatching(
      /^@typescript-eslint\/no-restricted-imports: .*The per-call-only keys must stay a dependency-free leaf/u,
    );
    for (const specifier of ['zod', 'node:crypto', './step-error.js', '../prompts/error.js']) {
      expect(await lint(perCallKeysModule, importForms['a value import'](specifier))).toEqual([
        guard,
      ]);
      expect(await lint(perCallKeysModule, importForms['a type import'](specifier))).toEqual([]);
    }
  });
});

it.each([
  [stdModule, '../workflow/runtime/model.js'],
  [ordinaryRuntimeModule, '../../std/types.js'],
])('rejects an import() type query in %s', async (file, specifier) => {
  expect(await lint(file, `export type Queried = import('${specifier}').Name;`)).toEqual([
    expect.stringMatching(/^@typescript-eslint\/consistent-type-imports: /u),
  ]);
});

describe('import guards in the calculated configuration', () => {
  const guardRules = [boundaryRule, pureModuleRule, 'no-restricted-globals'];
  const sourceFiles = readdirSync(join(projectRoot, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => `src/${file.replaceAll('\\', '/')}`);

  /** The source files a `files` pattern of a guard selects: one path, or a directory's modules. */
  function filesOf(pattern: string): readonly string[] {
    const directory = pattern.replace(/\*\*\/\*\.ts$/u, '');
    if (directory.includes('*')) throw new Error(`Teach this test the files pattern ${pattern}`);
    return sourceFiles.filter((file) =>
      directory === pattern ? file === pattern : file.startsWith(directory),
    );
  }

  /** The single restrictions of a rule entry: none when it is off, each pattern when it has any. */
  function restrictionsOf(entry: Linter.RuleEntry | undefined): readonly unknown[] {
    const [severity, ...options] = Array.isArray(entry) ? (entry as readonly unknown[]) : [entry];
    if (severity !== 'error' && severity !== 2) return [];
    return options.flatMap((option) =>
      typeof option === 'object' && option !== null && 'patterns' in option
        ? option.patterns
        : [option],
    );
  }

  /**
   * Every restriction that the project's config declares for a file but ESLint does not apply to
   * it. `later` stands for entries appended to the config.
   */
  async function lostGuards(later: Linter.Config[] = []): Promise<string[]> {
    const { default: config } = (await import(
      pathToFileURL(join(projectRoot, 'eslint.config.mjs')).href
    )) as { readonly default: readonly Linter.Config[] };
    const eslint = new ESLint({ cwd: projectRoot, overrideConfig: later });
    const lost: string[] = [];
    for (const { files = [], rules = {} } of config) {
      for (const rule of guardRules) {
        const declared = restrictionsOf(rules[rule]);
        if (declared.length === 0) continue;
        for (const pattern of files.flat()) {
          const guarded = filesOf(pattern);
          if (guarded.length === 0) lost.push(`${pattern}: ${rule} guards no file`);
          for (const file of guarded) {
            const calculated = (await eslint.calculateConfigForFile(join(projectRoot, file))) as
              Linter.Config | undefined;
            const applied = restrictionsOf(calculated?.rules?.[rule]);
            if (!declared.every((one) => applied.some((other) => isDeepStrictEqual(one, other)))) {
              lost.push(`${file}: ${rule}`);
            }
          }
        }
      }
    }
    return lost;
  }

  it('applies every declared guard to every file it names', async () => {
    expect(await lostGuards()).toEqual([]);
  });

  it('names a pure module whose guard a runtime-wide entry replaces', async () => {
    const lost = await lostGuards([
      {
        files: ['src/workflow/runtime/**/*.ts'],
        rules: { [pureModuleRule]: ['error', { patterns: [{ regex: '/std/' }] }] },
      },
    ]);
    expect(lost).toContain(`${pureRuntimeModule}: ${pureModuleRule}`);
    expect(lost).toContain(`src/workflow/runtime/decision-protocol.ts: ${pureModuleRule}`);
    expect(lost.every((entry) => entry.startsWith('src/workflow/runtime/'))).toBe(true);
  });

  it('names the one file whose boundary an exception turns off', async () => {
    expect(await lostGuards([{ files: [stdModule], rules: { [boundaryRule]: 'off' } }])).toEqual([
      `${stdModule}: ${boundaryRule}`,
    ]);
    expect(
      await lostGuards([
        {
          files: [ordinaryRuntimeModule],
          rules: { [boundaryRule]: ['error', { patterns: [{ regex: '^\\./store\\.js$' }] }] },
        },
      ]),
    ).toEqual([`${ordinaryRuntimeModule}: ${boundaryRule}`]);
  });
});
