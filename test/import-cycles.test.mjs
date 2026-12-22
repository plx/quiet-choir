import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { checkImportCycles, describeCycle } from '../scripts/check-import-cycles.mjs';

const repository = fileURLToPath(new URL('..', import.meta.url));
const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Write a fixture build and return its directory. */
function build(files) {
  const root = mkdtempSync(join(tmpdir(), 'choir-import-cycles-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

/** Each cycle of a fixture as its modules in import order, starting where the check starts. */
const cycles = (files) =>
  checkImportCycles(build(files)).cycles.map((cycle) => cycle.map(({ from }) => from));

describe('static import cycles', () => {
  it('reports a module that imports itself', () => {
    assert.deepEqual(cycles({ 'self.js': "import * as self from './self.js';\n" }), [['self.js']]);
  });

  it('follows a longer cycle through a re-export, resolving each path from its importer', () => {
    const files = {
      'a.js': "import { value } from './barrel.js';\nexport const a = () => value;\n",
      'barrel.js': "export { value } from './nested/c.js';\n",
      'nested/c.js': "import { a } from '../a.js';\nexport const value = () => a;\n",
    };
    assert.deepEqual(checkImportCycles(build(files)), {
      modules: 3,
      imports: 3,
      cycles: [
        [
          { from: 'a.js', line: 1, to: 'barrel.js' },
          { from: 'barrel.js', line: 1, to: 'nested/c.js' },
          { from: 'nested/c.js', line: 1, to: 'a.js' },
        ],
      ],
    });
    // './a.js' in nested/ names the importer's own sibling, not the root a.js, so this is acyclic.
    assert.deepEqual(
      cycles({ ...files, 'nested/c.js': "export * from './a.js';\n", 'nested/a.js': '' }),
      [],
    );
  });

  it('counts a side-effect import', () => {
    assert.deepEqual(
      cycles({ 'a.js': "import './b.js';\n", 'b.js': "export const b = 1;\nimport './a.js';\n" }),
      [['a.js', 'b.js']],
    );
  });

  it('accepts a diamond', () => {
    const directory = build({
      'top.js': "import './left.js';\nimport './right.js';\n",
      'left.js': "import './shared.js';\n",
      'right.js': "export * from './shared.js';\n",
      'shared.js': '',
    });
    // The import count proves that both sides, the `export *` one included, reach shared.js.
    assert.deepEqual(checkImportCycles(directory), { modules: 4, imports: 4, cycles: [] });
  });

  it('lists every separate cycle, and not the modules that only lead to one', () => {
    assert.deepEqual(
      cycles({
        'entry.js': "import './a.js';\nimport './c.js';\n",
        'a.js': "import './b.js';\n",
        'b.js': "import './a.js';\n",
        'c.js': "import './d.js';\n",
        'd.js': "import './c.js';\n",
      }),
      [
        ['a.js', 'b.js'],
        ['c.js', 'd.js'],
      ],
    );
  });

  it('lists both cycles that share a module', () => {
    assert.deepEqual(
      cycles({
        'a.js': "import './hub.js';\n",
        'hub.js': "import './a.js';\nimport './z.js';\n",
        'z.js': "import './hub.js';\n",
      }),
      [
        ['a.js', 'hub.js'],
        ['z.js', 'hub.js'],
      ],
    );
  });

  it('leaves packages, dynamic imports, declarations and source maps out of the graph', () => {
    const files = {
      'a.js':
        "import { join } from 'node:path';\nimport { z } from 'zod';\nimport './b.js';\n// import './a.js';\n",
      'b.js': "export const load = () => import('./a.js');\n",
      'b.d.ts': "import './a.js';\n",
      'b.js.map': '{"sourcesContent":["import \'./a.js\';"]}',
    };
    assert.deepEqual(checkImportCycles(build(files)), { modules: 2, imports: 1, cycles: [] });
  });
});

describe('a type-only back edge', () => {
  /** Compile TypeScript with the options of `npm run build`; only the directories differ. */
  function compile(files) {
    const root = build({ 'package.json': '{"type":"module"}', ...files });
    const config = join(repository, 'tsconfig.build.json');
    const { options, errors } = ts.parseJsonConfigFileContent(
      ts.readConfigFile(config, ts.sys.readFile).config,
      ts.sys,
      repository,
      { rootDir: root, outDir: join(root, 'dist') },
      config,
    );
    const program = ts.createProgram(
      Object.keys(files).map((file) => join(root, file)),
      options,
    );
    const { diagnostics } = program.emit();
    const problems = [...errors, ...ts.getPreEmitDiagnostics(program), ...diagnostics];
    assert.equal(
      ts.formatDiagnostics(problems, {
        getCanonicalFileName: (file) => file,
        getCurrentDirectory: () => root,
        getNewLine: () => '\n',
      }),
      '',
    );
    return join(root, 'dist');
  }
  const node = "import { leaf } from './leaf.js';\nexport interface Node { readonly id: string }\n";
  const files = (backEdge) => ({
    'node.ts': `${node}export const root: Node = leaf;\n`,
    'leaf.ts': `${backEdge}\nexport const leaf: Node = { id: 'leaf' };\n`,
  });

  it('is no cycle once the project compiler erases it', () => {
    const directory = compile(files("import type { Node } from './node.js';"));
    assert.deepEqual(checkImportCycles(directory), { modules: 2, imports: 1, cycles: [] });
  });

  it('is a cycle when the emitted module still evaluates the import', () => {
    // verbatimModuleSyntax keeps an inline type import as `import {} from './node.js'`.
    const directory = compile(files("import { type Node } from './node.js';"));
    assert.deepEqual(checkImportCycles(directory).cycles, [
      [
        { from: 'leaf.js', line: 1, to: 'node.js' },
        { from: 'node.js', line: 1, to: 'leaf.js' },
      ],
    ]);
  });
});

describe('the gate', () => {
  const script = 'scripts/check-import-cycles.mjs';
  const run = (directories, checkout = repository) =>
    spawnSync(process.execPath, [join(checkout, script), ...directories], { encoding: 'utf8' });

  it('fails with the source modules and the emitted lines of each import', () => {
    const directory = build({
      'area/a.js': "import './b.js';\n",
      'area/b.js': "\nimport './a.js';\n",
    });
    const report = [
      'Import cycle:',
      '  src/area/a.ts imports src/area/b.ts (dist/area/a.js:1)',
      '  src/area/b.ts imports src/area/a.ts (dist/area/b.js:2)',
    ].join('\n');
    assert.deepEqual(checkImportCycles(directory).cycles.map(describeCycle), [report]);
    const { status, stderr } = run([directory]);
    assert.equal(status, 1);
    assert.ok(stderr.startsWith(`${report}\nImport cycle check failed: 1 cycle(s).`), stderr);
  });

  it('passes an acyclic build and says how much it read', () => {
    const { status, stdout } = run([build({ 'a.js': "import './b.js';\n", 'b.js': '' })]);
    assert.equal(status, 0);
    assert.equal(stdout, 'Import cycle check passed: 2 modules, 1 static imports, no cycle.\n');
  });

  it('still checks when it is started through a symlinked checkout', () => {
    const checkout = join(build({}), 'checkout');
    symlinkSync(repository, checkout, 'dir');
    assert.equal(run([build({ 'self.js': "import './self.js';\n" })], checkout).status, 1);
  });

  it('fails instead of passing on a build it cannot see', () => {
    for (const [directory, problem] of [
      [join(build({}), 'missing'), /ENOENT/u],
      [build({ 'only.d.ts': '' }), /No \.js modules in /u],
      [build({ 'a.js': "import './gone.js';\n" }), /a\.js:1: .*'\.\/gone\.js'/u],
    ]) {
      const { status, stderr } = run([directory]);
      assert.equal(status, 1);
      assert.match(stderr, problem);
      assert.match(stderr, /npm run build/u);
    }
  });

  it('checks dist/ by default, and only when it is the build of the current src/', () => {
    const text = "import './b.js';\n";
    const map = (source) => JSON.stringify({ version: 3, sourcesContent: [source] });
    const current = {
      'src/a.ts': text,
      'src/b.ts': '',
      'src/ambient.d.ts': '',
      'dist/a.js': text,
      'dist/a.js.map': map(text),
      'dist/b.js': '',
      'dist/b.js.map': map(''),
    };
    /** Run the gate, without DIR, in a checkout that holds these files. */
    const runIn = (files) => {
      const checkout = build({ ...files, [script]: readFileSync(join(repository, script)) });
      symlinkSync(join(repository, 'node_modules'), join(checkout, 'node_modules'), 'dir');
      return run([], checkout);
    };
    const { status, stdout } = runIn(current);
    assert.equal(status, 0);
    assert.match(stdout, /passed: 2 modules, 1 static imports/u);

    for (const [change, problem] of [
      // The edit that closes a cycle after the build is the one a stale dist/ would hide.
      [{ 'src/b.ts': "import './a.js';\n" }, 'dist/b.js was not built from the current src/b.ts'],
      [{ 'src/new.ts': '' }, 'src/new.ts has no module dist/new.js'],
      [{ 'dist/area/old.js': '' }, 'dist/area/old.js has no source src/area/old.ts'],
    ]) {
      const { status, stderr } = runIn({ ...current, ...change });
      assert.equal(status, 1);
      assert.equal(
        stderr,
        `Import cycle check failed: ${problem}. Run it on a clean build (npm run build).\n`,
      );
    }
  });
});
