import type { HarnessConfigurations, HarnessAdapters } from '../runtime/harness-registry.js';
import type { Harness } from '../runtime/model.js';
import type { LaunchPolicy } from '../runtime/question-model.js';
import {
  ClaudeAdapter,
  CodexAdapter,
  type BuiltinAdapterOptions,
} from '../../harnesses/builtins/adapters.js';
import { FixtureHarness } from '../../harnesses/fixture.js';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { CliHarness, type CliHarnessOptions } from '../../harnesses/cli.js';
import { digest } from '../runtime/json.js';
import {
  decisionConfigurationsSchema,
  type DecisionConfigurations,
} from '../runtime/decision-protocol.js';
import { parseHarnessFixtures, type HarnessFixtures } from '../../harnesses/fixture.js';

/** One fixture file a selection read: absolute path and SHA-256 of its bytes. @internal */
export type FixtureSource = NonNullable<LaunchPolicy['harness']['fixtures']>[number];

/** Serializable harness selection; fixtures are validated before workflow import. @internal */
export interface HarnessSelection {
  readonly kind: 'cli' | 'fixture';
  readonly config: CliHarnessOptions;
  readonly fixtures?: HarnessFixtures;
  readonly configurations?: HarnessConfigurations;
  /** `decisions.<name>` operator configurations for declared decision providers (ADR 0066). */
  readonly decisions?: DecisionConfigurations;
  readonly named?: Readonly<Record<string, HarnessFixtures>>;
  /**
   * The fixture files read for `fixtures` (unnamed) and `named`, recorded as the run's launch
   * policy. Absent when an embedder built the selection from data rather than files.
   */
  readonly sources?: readonly FixtureSource[];
}
const configSchema = z
  .object({
    claudeBinary: z.string().min(1).optional(),
    codexBinary: z.string().min(1).optional(),
    maxOutputBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    maxRetainedBytes: z.number().int().positive().max(2_147_483_647).optional(),
    maxStreamBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    killGraceMs: z.number().int().positive().max(2_147_483_647).optional(),
    scrubEnv: z
      .union([z.literal(false), z.array(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/u))])
      .optional(),
  })
  .strict();

/** The fixture part of a selection, loaded from the files that `--harness` or a record names. */
type FixtureSelection = Pick<HarnessSelection, 'kind' | 'fixtures' | 'named' | 'sources'>;

/** A fixture file to load: a source whose content is not read yet. */
type FixtureFile = Omit<FixtureSource, 'sha256'>;

async function readFixtureFile(
  path: string,
  sources: FixtureSource[],
  name: string | undefined,
  missing?: (error: unknown) => Error,
): Promise<HarnessFixtures> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    throw missing ? missing(error) : error;
  }
  sources.push({
    ...(name === undefined ? {} : { name }),
    path,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  return parseHarnessFixtures(JSON.parse(bytes.toString('utf8')));
}

/**
 * The fixture files that `--harness` specifiers name, as absolute paths; `cli` names none. This is
 * the only reader of the specifier grammar, and it reports every error in it, a repeated name
 * included, before any fixture file is read.
 */
function parseHarnessSpecifiers(
  specifiers: readonly string[],
  cwd: string,
): readonly FixtureFile[] {
  const isNamed = (value: string) => !value.startsWith('fixture:') && value.includes('=');
  const global = specifiers.filter((value) => !isNamed(value));
  if (global.length > 1) throw new Error('Choose one global harness: cli or fixture:<file>.');
  const globalSpecifier = global[0] ?? 'cli';
  const files: FixtureFile[] = [];
  if (globalSpecifier.startsWith('fixture:') && globalSpecifier.slice(8).length > 0)
    files.push({ path: resolve(cwd, globalSpecifier.slice(8)) });
  else if (globalSpecifier.startsWith('module:'))
    throw new Error(
      'Register adapter packages in defineWorkflow({ harnesses }), not through module: loading.',
    );
  else if (globalSpecifier !== 'cli') throw new Error('--harness must be cli or fixture:<file>.');
  for (const value of specifiers.filter(isNamed)) {
    const match = /^([a-z][a-z0-9-]{0,31})=fixture:(.+)$/u.exec(value);
    if (!match?.[1] || !match[2])
      throw new Error(
        'Named --harness must be name=fixture:<JSON file>; adapter packages belong in workflow harnesses.',
      );
    const name = match[1];
    if (files.some((file) => file.name === name))
      throw new Error(`Duplicate --harness selection ${name}.`);
    files.push({ name, path: resolve(cwd, match[2]) });
  }
  return files;
}

/**
 * Read fixture files, the unnamed global one first whatever order they come in. Paths are used as
 * given and both callers resolve them, so a file selected by a flag and the same file inherited from
 * a record load alike. At most one file is unnamed and names are unique: `parseHarnessSpecifiers`
 * ensures it for flags, and the launch policy schema in `question-schema.ts` for a record. The rules
 * on what a named file may contain are checked here, because the content can change after it was
 * recorded.
 */
async function loadFixtureSelection(
  files: readonly FixtureFile[],
  missing?: (error: unknown) => Error,
): Promise<FixtureSelection> {
  const sources: FixtureSource[] = [];
  let fixtures: HarnessFixtures | undefined;
  const named: Record<string, HarnessFixtures> = {};
  for (const { name, path } of [
    ...files.filter((file) => file.name === undefined),
    ...files.filter((file) => file.name !== undefined),
  ]) {
    const file = await readFixtureFile(path, sources, name, missing);
    if (name === undefined) {
      fixtures = file;
      continue;
    }
    // Commands are not per-harness: exec rules and the commands mode belong to the global file.
    if (file.exec !== undefined || file.commands !== undefined)
      throw new Error(
        `Named fixture file ${path} for harness ${name} has exec rules or a commands mode; commands are not per-harness, so put them in the global --harness fixture:FILE.`,
      );
    // Decisions are keyed by step, not by harness, so they belong to the global file too.
    if (file.decisions !== undefined)
      throw new Error(
        `Named fixture file ${path} for harness ${name} has decisions; decisions are keyed by step, not by harness, so put them in the global --harness fixture:FILE.`,
      );
    if (file.steps !== undefined)
      throw new Error(
        `Named fixture file ${path} for harness ${name} has steps; local steps have no harness, so put them in the global --harness fixture:FILE.`,
      );
    Object.defineProperty(named, name, { value: file, enumerable: true });
  }
  return {
    kind: fixtures === undefined ? 'cli' : 'fixture',
    ...(fixtures === undefined ? {} : { fixtures }),
    ...(Object.keys(named).length ? { named } : {}),
    ...(sources.length ? { sources } : {}),
  };
}

/** Read explicit config/fixture files; no search, module import, or binary discovery. @internal */
export async function readHarnessSelection(
  specifier: string | readonly string[],
  configSource: string | undefined,
  cwd: string,
  killGraceMs?: number,
): Promise<HarnessSelection> {
  const specifiers = typeof specifier === 'string' ? [specifier] : specifier;
  const raw: unknown =
    configSource === undefined
      ? {}
      : JSON.parse(
          configSource.startsWith('@')
            ? await readFile(resolve(cwd, configSource.slice(1)), 'utf8')
            : configSource,
        );
  const {
    harnesses: parsed,
    decisions,
    ...legacy
  } = configSchema
    .extend({
      harnesses: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u), z.json()).optional(),
      decisions: decisionConfigurationsSchema.optional(),
    })
    .parse(raw);
  // Built-in binary paths follow the legacy fields: resolve against the command cwd now, because
  // agent processes may run in options.cwd or a runtime worktree. Package configs stay opaque.
  const configurations =
    parsed === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(parsed).map(([name, value]) => [
            name,
            (name === 'claude' || name === 'codex') &&
            typeof value === 'object' &&
            value !== null &&
            !Array.isArray(value) &&
            typeof value['binary'] === 'string' &&
            value['binary'].includes('/')
              ? { ...value, binary: resolve(cwd, value['binary']) }
              : value,
          ]),
        );
  const config = legacy as CliHarnessOptions;
  const resolved = {
    ...config,
    ...(config.claudeBinary?.includes('/')
      ? { claudeBinary: resolve(cwd, config.claudeBinary) }
      : {}),
    ...(config.codexBinary?.includes('/') ? { codexBinary: resolve(cwd, config.codexBinary) } : {}),
    ...(killGraceMs === undefined ? {} : { killGraceMs }),
  };
  // Constructor validation is shared with embedding callers and remains process-free.
  new CliHarness(resolved);
  return {
    ...(await loadFixtureSelection(parseHarnessSpecifiers(specifiers, cwd))),
    config: resolved,
    ...(configurations === undefined ? {} : { configurations }),
    ...(decisions === undefined ? {} : { decisions: decisions as DecisionConfigurations }),
  };
}

/**
 * The launch policy a selection records: its kind and fixture sources, the wait mode, and the
 * worktree flags and hooks when any is set. Undefined when the selection holds fixtures it did not read from
 * files (an embedder's data), because such a policy could not be reproduced by a later resume.
 * Configuration values are never included.
 * @internal
 */
export function launchPolicyOf(
  selection: HarnessSelection | undefined,
  waitMode: LaunchPolicy['waitMode'],
  worktrees: LaunchPolicy['worktrees'] = {},
  hooks: LaunchPolicy['hooks'] = {},
  skipConfig: NonNullable<LaunchPolicy['skipConfig']> = [],
): LaunchPolicy | undefined {
  const sources = selection?.sources ?? [];
  const recorded = new Set(sources.map(({ name }) => name));
  if (selection?.fixtures !== undefined && !recorded.has(undefined)) return undefined;
  if (Object.keys(selection?.named ?? {}).some((name) => !recorded.has(name))) return undefined;
  return {
    harness: {
      kind: selection?.kind ?? 'cli',
      ...(sources.length
        ? {
            fixtures: sources.map(({ name, path, sha256 }) => ({
              ...(name === undefined ? {} : { name }),
              path,
              sha256,
            })),
          }
        : {}),
    },
    waitMode,
    ...(worktrees.keep === undefined &&
    worktrees.root === undefined &&
    worktrees.files === undefined
      ? {}
      : {
          worktrees: {
            ...(worktrees.keep === undefined ? {} : { keep: worktrees.keep }),
            ...(worktrees.root === undefined ? {} : { root: worktrees.root }),
            ...(worktrees.files === undefined ? {} : { files: worktrees.files }),
          },
        }),
    ...(hooks['worktree.created'] === undefined
      ? {}
      : { hooks: { 'worktree.created': hooks['worktree.created'] } }),
    ...(skipConfig.length ? { skipConfig: [...skipConfig] } : {}),
  };
}

/**
 * Replace the kind and fixtures of an invocation's selection with a run's recorded ones, keeping the
 * invocation's configuration (`--harness-config` is never recorded). Each recorded file is read
 * again from its recorded path, never through a `--harness` specifier: a missing or unreadable one
 * fails, naming the path and `--harness`; changed content is used, with a warning naming the file
 * and both digests, and the new digest is recorded. @internal
 */
export async function inheritHarnessSelection(
  selection: HarnessSelection | undefined,
  recorded: LaunchPolicy['harness'],
  warn: (message: string) => void,
): Promise<HarnessSelection> {
  // The paths of a policy that an embedder states are absolute but can be unnormalized. Resolve them
  // like a flag's path, so this reads the file that the run's emitted `--harness` flags name.
  const files = (recorded.fixtures ?? []).map((file) => ({ ...file, path: resolve(file.path) }));
  const fixturePart = await loadFixtureSelection(files, (error) => {
    const path =
      error instanceof Error && 'path' in error && typeof error.path === 'string'
        ? error.path
        : 'a recorded fixture file';
    return new Error(
      `The run's recorded fixture ${path} cannot be read (${error instanceof Error && 'code' in error ? String(error.code) : String(error)}); pass --harness explicitly to choose the harness for this resume.`,
      { cause: error },
    );
  });
  for (const source of fixturePart.sources ?? []) {
    const before = recorded.fixtures?.find(({ name }) => name === source.name);
    if (before && before.sha256 !== source.sha256)
      warn(
        `Fixture ${source.path}${source.name === undefined ? '' : ` (${source.name})`} changed since the run last executed (sha256 ${before.sha256.slice(0, 12)}, now ${source.sha256.slice(0, 12)}); using the current content.`,
      );
  }
  // Only the configuration survives from the invocation; kind and every fixture part are recorded.
  return {
    config: selection?.config ?? {},
    ...(selection?.configurations === undefined
      ? {}
      : { configurations: selection.configurations }),
    ...(selection?.decisions === undefined ? {} : { decisions: selection.decisions }),
    ...fixturePart,
  };
}

/**
 * SHA-256 of the CLI harness configuration a selection applies, recorded as
 * `RunRecord.harness.configDigest` and compared on resume. It covers the legacy `CliHarnessOptions`
 * fields (binary paths as `readHarnessSelection` resolved them, output limits, `scrubEnv`) and the
 * `harnesses.<name>` configurations, and the `decisions.<name>` configurations only when the
 * selection has them, so digests recorded before decision providers are unchanged. It excludes `killGraceMs` (termination policy, not output),
 * the selection kind (recorded and checked separately), and fixtures. An absent selection digests
 * like the default `{ kind: 'cli', config: {} }`; key order never matters. Uses the same canonical
 * `digest()` as environment summaries and step identities. @internal
 */
export function harnessConfigDigest(selection?: HarnessSelection): string {
  // digest() omits undefined members, so this drops killGraceMs without a second canonical form.
  return digest({
    config: { ...selection?.config, killGraceMs: undefined },
    configurations: selection?.configurations ?? {},
    ...(selection?.decisions === undefined ? {} : { decisions: selection.decisions }),
  });
}

/** The fixture harness of each `--harness NAME=fixture:FILE`, by harness name. @internal */
export function namedFixtureHarnesses(
  selection: HarnessSelection | undefined,
): ReadonlyMap<string, FixtureHarness> {
  return new Map(
    Object.entries(selection?.named ?? {}).map(([name, fixtures]) => [
      name,
      new FixtureHarness(fixtures),
    ]),
  );
}

/**
 * Construct only operator-selected adapters; declared custom factories stay lazy in the runtime.
 * Pass `named` to keep the fixture harnesses and see which of their rules a run used. @internal
 */
export function selectedAdapters(
  selection: HarnessSelection | undefined,
  fallback?: Harness,
  named = namedFixtureHarnesses(selection),
): HarnessAdapters {
  const result: Record<string, HarnessAdapters[string]> = {};
  const nativeConfig = (name: string) => {
    const raw = selection?.configurations?.[name];
    if (raw === undefined) return {};
    return configSchema
      .omit({ claudeBinary: true, codexBinary: true })
      .extend({ binary: z.string().min(1).optional() })
      .parse(raw) as BuiltinAdapterOptions;
  };
  if (!fallback && selection?.kind !== 'fixture') {
    const { claudeBinary, codexBinary, ...limits } = selection?.config ?? {};
    result['claude'] = new ClaudeAdapter({
      ...limits,
      ...(claudeBinary === undefined ? {} : { binary: claudeBinary }),
      ...nativeConfig('claude'),
    });
    result['codex'] = new CodexAdapter({
      ...limits,
      ...(codexBinary === undefined ? {} : { binary: codexBinary }),
      ...nativeConfig('codex'),
    });
  }
  for (const [name, fixture] of named) {
    result[name] = {
      kind: fixture.kind,
      invoke: (request, signal, invocation) => {
        if (!invocation)
          throw new Error('Selected fixture adapter requires runtime invocation identity.');
        return fixture.invoke(request, { ...invocation, signal });
      },
    };
  }
  return result;
}
