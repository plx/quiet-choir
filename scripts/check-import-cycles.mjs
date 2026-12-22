#!/usr/bin/env node
// Import cycle gate for the built package (#826): no module may reach itself through static imports.
//
//   node scripts/check-import-cycles.mjs [DIR]
//
// DIR is dist by default; run `npm run build` first. The check reads the emitted JavaScript, not
// src/, so the compiler decides which type imports disappear and only the edges that Node.js
// evaluates remain. Every static form is an edge: imports with or without names, and re-exports.
// Package and node: specifiers, dynamic import(), declarations and source maps are not part of the
// graph. It checks this repository only and has no exceptions; `workflow validate` and the
// durability lint never run it on a workflow.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Each static relative import or re-export of an emitted module, resolved from that module. */
function staticImports(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  return source.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
    const specifier = statement.moduleSpecifier?.text;
    if (specifier === undefined || !/^\.\.?(?:\/|$)/u.test(specifier)) return [];
    const { line } = source.getLineAndCharacterOfPosition(statement.getStart(source));
    return [{ from: file, line: line + 1, specifier, to: resolve(dirname(file), specifier) }];
  });
}

/**
 * The static imports of every .js file under `directory`, by absolute path. No modules at all, or
 * an import that names none of them, is an error: the check would otherwise pass on a graph it
 * cannot see.
 */
function importGraph(directory) {
  const files = readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.js'))
    .sort()
    .map((file) => join(directory, file));
  if (files.length === 0) throw new Error(`No .js modules in ${directory}`);
  const graph = new Map(files.map((file) => [file, staticImports(file)]));
  for (const { from, line, specifier, to } of [...graph.values()].flat())
    if (!graph.has(to))
      throw new Error(`${from}:${String(line)}: no .js module of the build is '${specifier}'`);
  return graph;
}

/** The shortest chain of imports that leads from `start` back to it, if any. */
function shortestCycle(graph, start) {
  const reached = new Set();
  const chains = [[]];
  // The breadth-first queue grows while the loop reads it.
  for (const chain of chains)
    for (const edge of graph.get(chain.at(-1)?.to ?? start)) {
      if (edge.to === start) return [...chain, edge];
      if (reached.has(edge.to)) continue;
      reached.add(edge.to);
      chains.push([...chain, edge]);
    }
  return undefined;
}

/**
 * Check every module under `directory`. Each module that is on a cycle appears in at least one of
 * the listed cycles; a cycle is the imports that form it, in order, with paths relative to
 * `directory`.
 */
export function checkImportCycles(directory) {
  const root = resolve(directory);
  const graph = importGraph(root);
  const name = (file) => relative(root, file).replaceAll('\\', '/');
  const listed = new Set();
  const cycles = [];
  for (const module of graph.keys()) {
    const cycle = listed.has(module) ? undefined : shortestCycle(graph, module);
    if (cycle === undefined) continue;
    for (const { from } of cycle) listed.add(from);
    cycles.push(cycle.map(({ from, line, to }) => ({ from: name(from), line, to: name(to) })));
  }
  return { modules: graph.size, imports: [...graph.values()].flat().length, cycles };
}

/** One cycle as text: the source modules to edit, and where the build holds each import. */
export function describeCycle(cycle) {
  const source = (module) => `src/${module.replace(/\.js$/u, '.ts')}`;
  return [
    'Import cycle:',
    ...cycle.map(
      ({ from, line, to }) =>
        `  ${source(from)} imports ${source(to)} (dist/${from}:${String(line)})`,
    ),
  ].join('\n');
}

// Compare real paths: through a symlinked checkout the gate would otherwise exit 0 without running.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  try {
    const { modules, imports, cycles } = checkImportCycles(
      process.argv[2] ?? join(repository, 'dist'),
    );
    if (cycles.length > 0) {
      for (const cycle of cycles) console.error(describeCycle(cycle));
      console.error(
        `Import cycle check failed: ${String(cycles.length)} cycle(s). Move what the modules share into a module that imports none of them.`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `Import cycle check passed: ${String(modules)} modules, ${String(imports)} static imports, no cycle.`,
      );
    }
  } catch (error) {
    console.error(
      `Import cycle check failed: ${error.message}. Run it on a clean build (npm run build).`,
    );
    process.exitCode = 1;
  }
}
