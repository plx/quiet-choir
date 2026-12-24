import v8 from '@vitest/coverage-v8';
import { readFile, writeFile } from 'node:fs/promises';
import type { Debugger, Profiler, Session } from 'node:inspector/promises';
import { join } from 'node:path';
import type { CoverageOptions, CoverageProvider, CoverageProviderModule } from 'vitest/node';

// Vitest's V8 coverage, except for the engine modules that a workflow load imported. tsx compiles
// those, not Vite, so V8 reports offsets in tsx's text. Vitest would apply them to Vite's text, and
// mark the wrong functions as covered (#911). Each load also imports the engine again under a new
// URL, and Vitest would convert every copy separately, which took minutes for a file with many
// loads (#909).
//
// The worker therefore gives all scripts with the same text the same URL, and saves the text. The
// main process converts their summed counts with that text.

/** How the wrapper starts in which Vitest runs a module that Vite compiled. */
const viteWrapper = "'use strict';async (";

/**
 * Take the coverage counts, and give each TypeScript module that Vite did not compile a URL that
 * names its text: `<file URL>?compiled=<hash>`. The text goes to `<hash>.js` in `directory`.
 */
async function takeNamedCoverage(
  session: Session,
  directory: string,
): Promise<Profiler.TakePreciseCoverageReturnType> {
  const hashes = new Map<string, string>();
  const onScript = ({ params }: { params: Debugger.ScriptParsedEventDataType }) => {
    hashes.set(params.scriptId, params.hash);
  };
  session.on('Debugger.scriptParsed', onScript);
  await session.post('Debugger.enable');
  try {
    const coverage = await session.post('Profiler.takePreciseCoverage');
    /** By hash, whether the text is Vite's. */
    const fromVite = new Map<string, boolean>();
    for (const script of coverage.result) {
      const file = /^file:[^?#]+\.[cm]?ts(?=$|[?#])/u.exec(script.url)?.[0];
      if (file === undefined || file.includes('/node_modules/')) continue;
      const hash = hashes.get(script.scriptId);
      if (hash === undefined) throw new Error(`V8 has no text for ${script.url}.`);
      if (!fromVite.has(hash)) {
        const { scriptId } = script;
        const { scriptSource } = await session.post('Debugger.getScriptSource', { scriptId });
        fromVite.set(hash, scriptSource.startsWith(viteWrapper));
        if (fromVite.get(hash) === false)
          await writeFile(join(directory, `${hash}.js`), scriptSource);
      }
      if (fromVite.get(hash) === false) script.url = `${file}?compiled=${hash}`;
    }
    return coverage;
  } finally {
    await session.post('Debugger.disable');
    session.off('Debugger.scriptParsed', onScript);
  }
}

interface Range {
  start: { line: number; column: number };
}

/** What this module reads of Istanbul's coverage of one file. */
export interface FileCounts {
  path: string;
  statementMap: Record<string, Range>;
  fnMap: Record<string, { decl: Range; loc: Range }>;
  branchMap: Record<string, { loc: Range; type: string }>;
  s: Record<string, number>;
  f: Record<string, number>;
  b: Record<string, number[]>;
}

/** A statement, function or branch. */
interface Entry {
  id: string;
  start: Range['start'];
  /** The same for the entry of another text that starts at the same place. */
  key: string;
}

/** The entries of one kind in source order. */
function entries(map: Record<string, Range | { loc: Range; type?: string }>): Entry[] {
  return Object.entries(map)
    .map(([id, entry]) => {
      const { start } = 'loc' in entry ? entry.loc : entry;
      const type = 'type' in entry ? (entry.type ?? '') : '';
      return { id, start, key: `${type}:${String(start.line)}:${String(start.column)}` };
    })
    .sort((a, b) => a.start.line - b.start.line || a.start.column - b.start.column);
}

/** The entries without a pair, by the number of paired ones before them. */
function unpaired(all: Entry[], paired: { has(entry: Entry): boolean }): Map<number, Entry[]> {
  const gaps = new Map<number, Entry[]>();
  let before = 0;
  for (const entry of all)
    if (paired.has(entry)) before += 1;
    else gaps.set(before, [...(gaps.get(before) ?? []), entry]);
  return gaps;
}

/**
 * Set the counts of `target` to those of `source`, the coverage of the same file from the text of
 * another compiler. The two put some positions differently, and Istanbul's merge would take such
 * entries for different code. Entries with the same start belong together. The few others, such as
 * an `else if`, are the same code if both texts have equally many of them between two such pairs.
 * What only `target` has keeps its count.
 */
export function transferCounts(target: FileCounts, source: FileCounts): void {
  for (const [map, count] of [
    ['statementMap', 's'],
    ['fnMap', 'f'],
    ['branchMap', 'b'],
  ] as const) {
    const [targets, sources] = [entries(target[map]), entries(source[map])];
    const starts = new Map<string, Entry[]>();
    for (const entry of sources) starts.set(entry.key, [...(starts.get(entry.key) ?? []), entry]);
    const pairs = new Map<Entry, Entry>();
    for (const entry of targets) {
      const same = starts.get(entry.key)?.shift();
      if (same !== undefined) pairs.set(entry, same);
    }
    const others = unpaired(sources, new Set(pairs.values()));
    for (const [gap, rest] of unpaired(targets, pairs)) {
      const partners = others.get(gap) ?? [];
      if (partners.length !== rest.length) continue;
      for (const [index, partner] of partners.entries()) {
        const entry = rest[index];
        if (entry !== undefined) pairs.set(entry, partner);
      }
    }
    const counts: Record<string, unknown> = target[count];
    for (const [entry, { id }] of pairs) counts[entry.id] = source[count][id];
  }
}

type IgnoreNode = NonNullable<CoverageOptions['ignoreNode']>;
type AstNode = Parameters<IgnoreNode>[0];

const nameOf = (node: AstNode | null) => (node?.type === 'Identifier' ? node.name : '');

/** Whether this is the function that tsx wraps around a CommonJS module: `(()=>{"use strict";…})`. */
function isModuleWrapper(node: AstNode): boolean {
  if (node.type === 'ParenthesizedExpression') return isModuleWrapper(node.expression);
  if (node.type !== 'ArrowFunctionExpression' || node.body.type !== 'BlockStatement') return false;
  const [first] = node.body.body;
  return first !== undefined && 'directive' in first && first.directive === 'use strict';
}

/** Leave out the code that esbuild and tsx add to a module, which its source does not have. */
const ignoreNode: IgnoreNode = (node) => {
  const added = 'ignore-this-and-nested-nodes';
  if (isModuleWrapper(node)) return true;
  if (node.type === 'VariableDeclarator') {
    // var __name=…, var plan_exports={}, var import_zod=require("zod"), var ns=__toESM(…)
    const { id, init } = node;
    const callee = init?.type === 'CallExpression' ? nameOf(init.callee) : '';
    return (
      (/^__|_exports$/u.test(nameOf(id)) || callee === 'require' || callee === '__toESM') && added
    );
  }
  if (node.type !== 'ExpressionStatement') return false;
  const { expression } = node;
  switch (expression.type) {
    // __name(plan,"plan"), __export(plan_exports,…), and the call of the wrapper
    case 'CallExpression':
      if (isModuleWrapper(expression.callee)) return true;
      return /^__(?:name|export|reExport)$/u.test(nameOf(expression.callee)) && added;
    // __filename=…, require=…, module.exports=…
    case 'AssignmentExpression': {
      const { left } = expression;
      const target = left.type === 'MemberExpression' ? left.object : left;
      return /^(?:__filename|__dirname|require|module)$/u.test(nameOf(target)) && added;
    }
    // 0&&(module.exports=…)
    case 'LogicalExpression':
      return expression.left.type === 'Literal' && added;
    default:
      return false;
  }
};

interface Sources {
  code: string;
  map?: unknown;
  /** For tsx's text, Vite's text of the same file. */
  vite?: Sources;
}

/** The parts of Vitest's provider that this one changes; some are private to its class. */
interface Converter extends CoverageProvider {
  options: CoverageOptions;
  coverageFilesDirectory: string;
  getSources(url: string, ...rest: unknown[]): Promise<Sources>;
  remapCoverage(
    url: string,
    startOffset: number,
    sources: Sources,
    functions: Profiler.FunctionCoverage[],
  ): Promise<Record<string, FileCounts>>;
}

// Vitest's module, and not this one, keeps the session of a worker. If Vitest and not Node loads this
// module, `vi.resetModules()` in a test makes a second instance of it.
const vitestV8 = v8 as CoverageProviderModule & { session: Session | null };

const provider: CoverageProviderModule = {
  startCoverage: (options) => vitestV8.startCoverage?.(options),
  stopCoverage: (options) => vitestV8.stopCoverage?.(options),
  takeCoverage(options) {
    const { session } = vitestV8;
    if (!session || !options) return vitestV8.takeCoverage?.(options);
    // `takePreciseCoverage` is all that Vitest's function posts.
    const post = () => takeNamedCoverage(session, options.coverageFilesDirectory);
    return vitestV8.takeCoverage?.call({ ...vitestV8, session: { post } } as never, options);
  },
  async getProvider() {
    const coverage = (await v8.getProvider()) as Converter;
    const initialize = coverage.initialize.bind(coverage);
    const getSources = coverage.getSources.bind(coverage);
    const remapCoverage = coverage.remapCoverage.bind(coverage);
    coverage.initialize = async (vitest) => {
      await initialize(vitest);
      // Workers load `customProviderModule` for any provider but Vitest's own.
      coverage.options.provider = 'custom';
      coverage.options.ignoreNode = ignoreNode;
    };
    coverage.getSources = async (url, ...rest) => {
      const [file = url, hash] = url.split('?compiled=');
      const vite = await getSources(file, ...rest);
      if (hash === undefined) return vite;
      const code = await readFile(join(coverage.coverageFilesDirectory, `${hash}.js`), 'utf8');
      return { code, vite };
    };
    coverage.remapCoverage = async (url, startOffset, sources, functions) => {
      if (sources.vite === undefined) return remapCoverage(url, startOffset, sources, functions);
      const report = await remapCoverage(url, 0, sources.vite, []);
      const [target] = Object.values(report);
      const [source] = Object.values(await remapCoverage(url, 0, sources, functions));
      // esbuild's source map names no file when only types were in it.
      if (target !== undefined && source !== undefined) transferCounts(target, source);
      return report;
    };
    return coverage;
  },
};

export default provider;
