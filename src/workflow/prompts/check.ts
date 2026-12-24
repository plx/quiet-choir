import { readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { createPromptEnvironment, engineFailure, type PromptEnvironment } from './engine.js';
import { promptLabel } from './error.js';
import { directoryProblem, joinTemplateName, templateNameProblem } from './paths.js';
import type { PromptSetDescriptor } from './prompt.js';
import type { WorkflowDescription } from '../runtime/child-model.js';
import { scanTemplate, type TemplateComparison } from './scan.js';

// ADR 0064 section 3: the static checks that `workflow validate`, the execute preflight,
// `list-defs` and `runWorkflow` run on every declared prompt set before any effect. Results are
// plain data; errors are aggregated so one validate run reports every problem.

/** The checked view of one prompt, published under `prompts` by `workflow validate`. @internal */
export interface PromptEntryCheck {
  /** Prompt name in its index. */
  readonly name: string;
  /** Root-relative template file. */
  readonly file: string;
  /** The entry's description, else the template's front matter description, else null. */
  readonly description: string | null;
  /** Top-level variables the template reads, sorted. */
  readonly variables: readonly string[];
  /** Non-fatal findings, such as an unused parameter or a tag that joins two lines. */
  readonly warnings: readonly string[];
}

/** The checked view of one prompt set. @internal */
export interface PromptSetCheck {
  /** Absolute template root. */
  readonly root: string;
  /** Entries in declaration order. */
  readonly entries: readonly PromptEntryCheck[];
}

/** The result of {@link checkPromptSets}. @internal */
export interface PromptChecks {
  /** One view per set, in order. */
  readonly sets: readonly PromptSetCheck[];
  /** Every error, each naming the prompt and file and, where known, the line. */
  readonly errors: readonly string[];
}

/** Names the scanner already refuses; dropped from undeclared sets so they are reported once. */
const refusedNames: ReadonlySet<string> = new Set(['randrange', 'lipsum']);

/** A field of a zod 4 schema's internals, read structurally so a schema from any zod copy works. */
function internal(schema: unknown, key: string): unknown {
  const internals: unknown =
    typeof schema === 'object' && schema !== null ? Reflect.get(schema, '_zod') : undefined;
  return typeof internals === 'object' && internals !== null
    ? Reflect.get(internals, key)
    : undefined;
}

function def(schema: unknown): Readonly<Record<string, unknown>> | undefined {
  const value = internal(schema, 'def');
  return typeof value === 'object' && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

const wrappers: ReadonlySet<string> = new Set(['optional', 'nullable', 'default', 'readonly']);

/** The schema inside any optional, nullable, default and readonly wrappers. */
function unwrap(schema: unknown): unknown {
  const current = def(schema);
  return current !== undefined && wrappers.has(String(current['type']))
    ? unwrap(current['innerType'])
    : schema;
}

/**
 * The shape of a plain object schema after {@link unwrap}, or undefined for anything else,
 * including an object with a catchall or passthrough, whose unknown keys survive parsing.
 */
function plainShape(schema: unknown): Readonly<Record<string, unknown>> | undefined {
  const current = def(unwrap(schema));
  if (current?.['type'] !== 'object') return undefined;
  const catchall = def(current['catchall']);
  if (catchall !== undefined && catchall['type'] !== 'never') return undefined;
  const shape: unknown = current['shape'];
  return typeof shape === 'object' && shape !== null
    ? (shape as Readonly<Record<string, unknown>>)
    : undefined;
}

/** The values of an enum or literal schema after {@link unwrap}, or undefined for anything else. */
function options(schema: unknown): ReadonlySet<unknown> | undefined {
  const leaf = unwrap(schema);
  if (!['enum', 'literal'].includes(String(def(leaf)?.['type']))) return undefined;
  const values = internal(leaf, 'values');
  return values instanceof Set ? values : undefined;
}

/** An option as an error lists it. No string equals an option that is not one, so those say so. */
function shownOption(value: unknown): string {
  return typeof value === 'string' ? value : `${String(value)} (not a string)`;
}

/**
 * Follow a dotted path (`issue.author.login`) through the parameter shape, best effort: null when
 * the walk stops at anything that is not a plain object schema, else the schema the path ends at or
 * the path of the first missing segment.
 */
function walkPath(
  shape: Readonly<Record<string, unknown>>,
  path: string,
): { readonly schema: unknown } | { readonly missing: string } | null {
  const [first, ...segments] = path.split('.');
  if (first === undefined || !Object.hasOwn(shape, first)) return null;
  let schema: unknown = shape[first];
  let walked = first;
  for (const segment of segments) {
    const inner = plainShape(schema);
    if (inner === undefined) return null;
    if (!Object.hasOwn(inner, segment)) return { missing: `${walked}.${segment}` };
    schema = inner[segment];
    walked = `${walked}.${segment}`;
  }
  return { schema };
}

/** The {@link options} of the parameter a dotted path ends at, or undefined when unknown. */
function optionsAt(
  shape: Readonly<Record<string, unknown>>,
  path: string,
): ReadonlySet<unknown> | undefined {
  const end = walkPath(shape, path);
  return end !== null && 'schema' in end ? options(end.schema) : undefined;
}

function checkEntry(
  environment: PromptEnvironment,
  { root, entries }: PromptSetDescriptor,
  name: string,
  entry: PromptSetDescriptor['entries'][string],
  errors: string[],
  joinsReported: Set<string>,
): PromptEntryCheck {
  const label = promptLabel(name, entry.file);
  const warnings: string[] = [];
  const error = (message: string): void => {
    errors.push(`${label}: ${message}`);
  };
  const at = (file: string, line: number | null): string =>
    line === null ? file : `${file}:${String(line)}`;
  const failed = new Set<string>();
  const read = (file: string): ReturnType<PromptEnvironment['read']> | undefined => {
    try {
      return environment.read(file);
    } catch (cause) {
      const failure = engineFailure(cause);
      failed.add(file);
      error(`${at(failure.file ?? file, failure.line)}: ${failure.message}`);
      return undefined;
    }
  };
  const entrySource = read(entry.file);
  if (entrySource === null) {
    error(`template file ${entry.file} does not exist under ${root}`);
    return {
      name,
      file: entry.file,
      description: entry.description ?? null,
      variables: [],
      warnings,
    };
  }

  // The include/extends/import closure, scanned once per template. Every template reached from the
  // entry reads its context: MiniJinja gives an imported macro the render's root context whatever
  // the import's context clause says, so `import` and `from` count like `include` and `extends`.
  const scanned = new Set<string>();
  const comparisons: TemplateComparison[] = [];
  // From the whole closure: a `set` in an included file, and a loop around a parent's block, bind
  // the name in the entry too.
  const bound = new Set<string>();
  const queue: string[] = [entry.file];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    if (scanned.has(current)) continue;
    const source = current === entry.file ? entrySource : read(current);
    if (source === undefined || source === null) {
      scanned.add(current);
      continue;
    }
    const scan = scanTemplate(source.text);
    for (const problem of scan.problems) error(`${at(current, problem.line)}: ${problem.message}`);
    for (const { kind, name: operation, line, tag } of scan.operations)
      if (!environment.has(kind, operation))
        error(`${at(current, line)}: ${tag} uses the ${kind} ${operation}, which does not exist`);
    if (current === entry.file) comparisons.push(...scan.comparisons);
    for (const bind of scan.bound) bound.add(bind);
    if (!joinsReported.has(current)) {
      joinsReported.add(current);
      for (const join of scan.joins)
        warnings.push(`${label}: ${at(current, join.line)}: ${join.message}`);
    }
    scanned.add(current);
    for (const dependency of scan.dependencies) {
      const target = joinTemplateName(dependency.target, current);
      const problem = templateNameProblem(target);
      const where = at(current, dependency.line);
      if (problem !== null) {
        error(
          `${where}: ${dependency.keyword} target ${JSON.stringify(dependency.target)} ${problem}`,
        );
        continue;
      }
      if (!scanned.has(target)) {
        let exists: boolean;
        try {
          exists = environment.read(target) !== null;
        } catch {
          // Reported when the target itself is read below.
          exists = true;
        }
        if (!exists) {
          error(
            `${where}: ${dependency.keyword} target ${JSON.stringify(dependency.target)} (${target}) does not exist under the prompt root`,
          );
          scanned.add(target);
          failed.add(target);
          continue;
        }
      }
      queue.push(target);
    }
  }

  // Parse every template in the closure, and collect the variables they read. A params key named
  // like an engine global (`range`, `dict`) shadows it at render, so reading it reads the key.
  const shape = entry.params.shape as Readonly<Record<string, unknown>>;
  const undeclared = (file: string, nested: boolean): string[] | undefined => {
    if (failed.has(file)) return undefined;
    try {
      return environment.undeclared(file, nested).filter((variable) => {
        const head = variable.split('.')[0] ?? variable;
        return (
          !refusedNames.has(head) && (Object.hasOwn(shape, head) || !environment.isGlobal(head))
        );
      });
    } catch (cause) {
      const failure = engineFailure(cause);
      failed.add(file);
      error(
        failure.message.includes('(in ')
          ? failure.message
          : `${at(failure.file ?? file, failure.line)}: ${failure.message}`,
      );
      return undefined;
    }
  };
  const keys = Object.keys(shape);
  const variables = (undeclared(entry.file, false) ?? []).sort();
  const used = new Set(variables);
  for (const file of scanned) {
    if (file === entry.file) continue;
    for (const variable of undeclared(file, false) ?? []) used.add(variable);
  }
  for (const variable of variables)
    if (!Object.hasOwn(shape, variable))
      error(`reads variable ${variable}, which its params schema does not declare`);
  for (const path of undeclared(entry.file, true) ?? []) {
    const end = walkPath(shape, path);
    if (end !== null && 'missing' in end)
      error(
        `reads ${end.missing}, which its params schema does not declare (parsing drops unknown keys, so the render would fail)`,
      );
  }
  // Prompts that share a file may each narrow a parameter to the option they pass, so a comparison
  // is refused only when it can match for none of them.
  const sharing = Object.values(entries).filter((other) => other.file === entry.file);
  for (const { path, raw, value, line } of comparisons) {
    if (bound.has(path.split('.')[0] ?? path)) continue;
    const allowed = optionsAt(shape, path);
    if (allowed === undefined) continue;
    if (sharing.some((other) => optionsAt(other.params.shape, path)?.has(value) ?? true)) continue;
    error(
      `${at(entry.file, line)}: compares ${path} with ${raw}, which is not one of its options: ${[...allowed].map(shownOption).join(', ')}`,
    );
  }
  // An entry that failed to read or parse reads nothing, so it gets no unused-key warnings.
  for (const key of failed.has(entry.file) ? [] : keys)
    if (!used.has(key))
      warnings.push(`${label}: parameter ${key} is never read by the template or its includes`);
  return {
    name,
    file: entry.file,
    description: entry.description ?? entrySource?.description ?? null,
    variables,
    warnings,
  };
}

/**
 * Run the load-time checks of ADR 0064 section 3 on prompt set descriptors: each entry's file
 * exists and parses; every include, extends, import and from target in its closure is one string
 * literal without `ignore missing` that resolves inside the root and exists; no template names
 * `random`, `randrange` or `lipsum`, or a filter or test that the engine does not have; the entry's
 * undeclared variables are schema keys, and dotted paths match plain object schemas (best effort);
 * and a string literal the entry compares with an enum or literal parameter is one of its values,
 * in this entry or in another entry of the set with the same file. A schema key that neither the
 * entry nor its include/extends/import closure reads is a warning. So is a tag or comment that ends
 * a line of output anywhere in the closure and joins the next line to it, reported once per file of
 * a set, under the first entry that reaches the file. Fragments are parsed but not held to the
 * schema, since they may read the loop variables of the template that includes them. @internal
 */
export function checkPromptSets(descriptors: readonly PromptSetDescriptor[]): PromptChecks {
  const errors: string[] = [];
  const sets = descriptors.map((descriptor) => {
    const environment = createPromptEnvironment(descriptor.root);
    const joinsReported = new Set<string>();
    try {
      return {
        root: descriptor.root,
        entries: Object.entries(descriptor.entries).map(([name, entry]) =>
          checkEntry(environment, descriptor, name, entry, errors, joinsReported),
        ),
      };
    } finally {
      environment.dispose();
    }
  });
  return { sets, errors };
}

/**
 * The prompt sets a description's static tree declares: the workflow's own, then each declared
 * child's, depth first. A set that several workflows list is repeated. @internal
 */
export function declaredPromptSets(description: WorkflowDescription): PromptSetCheck[] {
  return [...description.prompts, ...description.children.flatMap(declaredPromptSets)];
}

/**
 * The roots of the {@link declaredPromptSets}, deduplicated in that order. The source fingerprint
 * covers these roots, so `ctx.workflow` refuses an undeclared child whose own roots are not among
 * them. @internal
 */
export function promptRoots(description: WorkflowDescription): string[] {
  return [...new Set(declaredPromptSets(description).map((set) => set.root))];
}

/**
 * Every regular file or file symlink under a prompt root, as sorted absolute paths: the superset of
 * what a render can read, since dependency targets are literal and confined. Paths are the logical
 * names a render reads: a file symlink is listed at its own path, and a directory symlink whose
 * target lies inside the root's real path is walked at its own path, so hashing reads through the
 * current links and a retarget or a target edit changes the hash. A directory symlink that leaves
 * the root or leads back to a directory being walked is skipped by the rule of
 * `directoryProblem`, which the renderer applies to refuse any template reached through one, as is
 * a dangling symlink (no render can read it), and a missing root has no files. @internal
 */
export function promptRootFiles(root: string): string[] {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const files: string[] = [];
  const visit = (directory: string, real: string, walking: ReadonlySet<string>): void => {
    const ancestors = new Set(walking).add(real);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path, join(real, entry.name), ancestors);
      else if (entry.isFile()) files.push(path);
      else if (entry.isSymbolicLink()) {
        const target = linkTarget(path);
        if (target === 'file') files.push(path);
        else if (target === 'directory') {
          const resolved = realpathSync(path);
          if (directoryProblem(resolved, realRoot, ancestors) === null)
            visit(path, resolved, ancestors);
        }
      }
    }
  };
  visit(root, realRoot, new Set());
  return files.sort();
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}

/** What a symlink resolves to; a dangling or looping link resolves to nothing. */
function linkTarget(path: string): 'file' | 'directory' | 'other' | null {
  try {
    const stats = statSync(path);
    return stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : 'other';
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(errorCode(error) ?? '')) return null;
    throw error;
  }
}
