import { legacyWorkflowFingerprint } from './legacy.js';
import { readRequiredRun } from './read-required-run.js';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

import { engineInfo, oldFormatMessage } from './engine.js';
import { digest } from './json.js';
import type { WorkflowDefinition } from './model.js';
import type { StateDirectoryOptions } from './paths.js';
import {
  prepareInput,
  restoreFailureMessage,
  savedInputUnrestorable,
  type InputPreparation,
} from './prepare-input.js';
import type { ResumeCheck, SourceFingerprint, WorkflowIdentity } from './replay-model.js';
import { describeSavedReports, savedReports } from './saved-report.js';
import { schemaJson } from './schema.js';
import {
  hasTerminalOutcomes,
  recordSchemaDrift,
  recordSchemaRefusalMessage,
  type RunRecord,
} from './store.js';

/** Run-level code metadata for embedding and compatibility inspection. */
export interface WorkflowCodeOptions {
  /** Opaque embedded code identity. Mutually exclusive with source. */
  readonly fingerprint?: string;
  /** Detailed source identity; the CLI supplies this. */
  readonly source?: SourceFingerprint;
}

/** Inputs for a lock-free compatibility check. */
export interface CheckResumeOptions extends StateDirectoryOptions, WorkflowCodeOptions {
  /** Existing run to inspect. */
  readonly runId: string;
  /**
   * The input the resume would supply, which must parse to the saved value. Omit it to check a resume
   * that restores the saved input, which the current schema must parse back unchanged.
   */
  readonly input?: unknown;
  /** Check explicit code/schema acceptance, keeping other run gates intact. */
  readonly acceptCodeChange?: boolean;
}

/** Normalize aliases of an existing directory; keep the legacy treatment of missing directories. @internal */
export async function canonicalCwd(cwd: string | undefined): Promise<string> {
  const path = resolve(cwd ?? process.cwd());
  try {
    return await realpath(path);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return path;
    throw error;
  }
}

/** Shared validate/run snapshot so the two commands report the same fingerprint. @internal */
export function workflowSnapshot(
  definition: Pick<WorkflowDefinition<unknown, unknown>, 'name' | 'version' | 'input' | 'output'>,
  options: WorkflowCodeOptions,
): { fingerprint: string; identity: WorkflowIdentity } {
  if (options.source !== undefined && options.fingerprint !== undefined)
    throw new Error('Supply source or fingerprint, not both.');
  const identity: WorkflowIdentity = {
    code: options.source?.hash ?? options.fingerprint ?? null,
    files: { ...options.source?.files },
    inputSchema: digest(schemaJson(definition.input)),
    outputSchema: digest(schemaJson(definition.output)),
    engine: { ...engineInfo },
  };
  return { fingerprint: digest(identity), identity };
}

/** The components an explicit code acceptance waives; every other one must match. */
const codeComponents = ['code', 'input schema', 'output schema'];

/**
 * Compare run gates without invoking effects or acquiring a lock. `input` is the run's prepared
 * input ({@link prepareInput}), so the gate, the body and a fork's differences share one parse.
 * @internal
 */
export function compareResume(
  definition: Pick<WorkflowDefinition<unknown, unknown>, 'name' | 'version' | 'input' | 'output'>,
  options: WorkflowCodeOptions & { readonly acceptCodeChange?: boolean },
  cwd: string,
  saved: RunRecord,
  input: InputPreparation<unknown>,
): ResumeCheck {
  const current = workflowSnapshot(definition, options);
  // A record this build cannot fully read is refused by every writer, so a resume would fail on
  // it; no flag overrides that, and the read object is the one that remembers dropped fields.
  const drift = recordSchemaDrift(saved);
  const prior = saved.workflow.identity;
  const legacy = saved.formatVersion === 1;
  const legacyMatches =
    legacy && saved.workflow.fingerprint === legacyWorkflowFingerprint(definition, options);
  const files = legacy
    ? []
    : [...new Set([...Object.keys(prior?.files ?? {}), ...Object.keys(current.identity.files)])]
        .filter((file) => prior?.files[file] !== current.identity.files[file])
        .sort();
  const formatSupported = [1, 6, 7].includes(saved.formatVersion);
  const tests: Record<string, boolean> = {
    name: saved.workflow.name === definition.name,
    version: saved.workflow.version === definition.version,
    code: legacy ? legacyMatches : prior?.code === current.identity.code && files.length === 0,
    'input schema': legacy ? legacyMatches : prior?.inputSchema === current.identity.inputSchema,
    'output schema': legacy ? legacyMatches : prior?.outputSchema === current.identity.outputSchema,
    cwd: saved.cwd === cwd,
    input: input.ok && digest(input.saved) === digest(saved.input),
    engine:
      legacy || (prior !== undefined && digest(prior.engine) === digest(current.identity.engine)),
    'checkpoint format': formatSupported,
    'record schema': drift === undefined,
  };
  const changed = Object.keys(tests).filter((key) => !tests[key]);
  const unchanged = Object.keys(tests).filter((key) => tests[key]);
  const canAcceptCodeChange = changed.every((key) => codeComponents.includes(key));
  const compatible =
    changed.length === 0 || (options.acceptCodeChange === true && canAcceptCodeChange);
  const refinalizable = saved.status === 'failed' && hasTerminalOutcomes(saved);
  const described = (keys: readonly string[]): string =>
    keys
      .map((key) => (key === 'code' && files.length ? `code (${files.join(', ')})` : key))
      .join(', ');
  const changes = described(changed);
  // Nobody supplied an input that differs: the saved one could not be restored. A record this build
  // cannot read or resume at all keeps that refusal, which no input could satisfy.
  const readable = !drift && formatSupported;
  const unrestored =
    readable && !input.ok && input.origin === 'restored'
      ? { reason: input.reason, others: changed.filter((key) => key !== 'input') }
      : undefined;
  const canResupplyInput = unrestored?.others.every((key) => codeComponents.includes(key)) ?? false;
  // A supplied input hides that the saved one would not restore, but the advice below must not lead
  // to a command that leaves it out. Without a difference there is no advice, so nothing to parse.
  const inputRequired =
    unrestored !== undefined ||
    (readable &&
      changed.length > 0 &&
      input.origin === 'supplied' &&
      savedInputUnrestorable(definition.input, saved));
  const canFork = !legacy && tests['name'] === true;
  const resupply =
    inputRequired && (canAcceptCodeChange || canFork)
      ? ' Supply the input there too (RunOptions.input, or --input JSON on workflow execute): the current input schema cannot restore the saved one.'
      : '';
  const hint = refinalizable
    ? ' All recorded effects have terminal outcomes; a tail/output fix can re-finalize with --resume --accept-code-change and zero repeated effects if step identities and replay order remain compatible.'
    : '';
  // Nothing to say about a run that no resume can go on with.
  const reports = compatible || canAcceptCodeChange ? savedReports(saved) : [];
  const message = drift
    ? recordSchemaRefusalMessage(saved.id, drift)
    : !formatSupported
      ? oldFormatMessage(saved.formatVersion)
      : unrestored
        ? `${legacy ? 'Checkpoint format version 1: ' : ''}${unrestored.others.length ? `Workflow ${described(unrestored.others)} changed; ${unchanged.join(', ')} unchanged. ` : ''}${restoreFailureMessage(saved.id, unrestored.reason)} ${resupplyAdvice(saved, { resume: canResupplyInput, accept: unrestored.others.length > 0, fork: canFork })}`
        : legacy && changed.length > 0
          ? `Checkpoint format version 1: workflow ${changes} changed. ${canAcceptCodeChange ? 'Its original aggregate cannot separate code from schema drift; --accept-code-change authorizes migration while preserving original per-step checks. Source hashes from older CLIs include engine files and absolute paths.' : 'Restore the original name, version, cwd and input, or start a new run.'}${resupply}`
          : changed.length === 0
            ? `Run ${saved.id} is compatible at run level; step identity and replay checks still run during execution.${hint}`
            : `Workflow ${changes} changed; ${unchanged.join(', ')} unchanged.${!input.ok ? ' Supplied input does not validate.' : ''} ${canAcceptCodeChange ? acceptAdvice(saved) : `Start a new run${tests['name'] ? `, optionally with --fork-from ${saved.id}` : ''}.`}${resupply}${hint}`;
  return {
    compatible,
    changed,
    unchanged,
    files,
    fingerprint: current.fingerprint,
    savedFingerprint: saved.workflow.fingerprint,
    canAcceptCodeChange,
    refinalizable,
    message: `${message}${describeSavedReports(reports)}`,
    ...(reports.length ? { savedReports: reports } : {}),
    ...(drift
      ? {
          reason: 'record_schema' as const,
          schemaRevision: drift.schemaRevision,
          supportedSchemaRevision: drift.supportedSchemaRevision,
          hiddenFields: [...drift.hiddenFields],
        }
      : unrestored
        ? { reason: 'input_not_restorable' as const, canResupplyInput }
        : {}),
    ...(inputRequired ? { inputRequired } : {}),
  };
}

/**
 * Recovery advice for a code-only change. A completed run's outcome is final, so the fork path comes
 * first; either way the accepted resume is previewed with a dry run, because it refuses without
 * changes when a completed step's identity, or a settled map's items, keys, version or cwd, changed.
 */
function acceptAdvice(saved: Pick<RunRecord, 'id' | 'status'>): string {
  return saved.status === 'completed'
    ? `Create a new run with --fork-from ${saved.id} (--reuse matching reruns only changed steps). To re-finalize this run instead, preview with --dry-run --resume --accept-code-change, then use --resume --accept-code-change.`
    : `Preview with --dry-run --resume --accept-code-change, then use --resume --accept-code-change (it refuses without changes when a completed step's identity, or a settled map's items, keys, version or cwd, changed), or create a new run with --fork-from ${saved.id}.`;
}

/**
 * Recovery advice when the saved input cannot be restored. Whether the original input still parses to
 * the saved value is unknown, because the raw input is never saved, so a resume with it is offered
 * only as a condition, and only when no other gate would refuse it. `check-resume`, `resume`, `tick`
 * and `answer --resume` take no `--input`, so the command named is `execute`. As in
 * {@link acceptAdvice}, a completed run whose code also changed is told to fork first.
 */
function resupplyAdvice(
  saved: Pick<RunRecord, 'id' | 'status'>,
  can: { readonly resume: boolean; readonly accept: boolean; readonly fork: boolean },
): string {
  const fresh = `a new run${can.fork ? `, optionally with --fork-from ${saved.id} and --input JSON` : ''}.`;
  if (!can.resume) return `Start ${fresh}`;
  const resume = `supply it again with RunOptions.input or workflow execute --resume${can.accept ? ' --accept-code-change' : ''} --run-id ${saved.id} --input JSON.`;
  return can.accept && can.fork && saved.status === 'completed'
    ? `Create a new run with --fork-from ${saved.id} and --input JSON. To re-finalize this run instead, if that schema still parses the original input to the saved value, ${resume}`
    : `If that schema still parses the original input to the saved value, ${resume} Otherwise ${can.accept ? 'restore the earlier source, or ' : ''}start ${fresh}`;
}

/** Read compatibility without a writer lock or workflow-body execution; imports are the caller's responsibility. */
export async function checkResume<TInput, TOutput>(
  definition: WorkflowDefinition<TInput, TOutput>,
  options: CheckResumeOptions,
): Promise<ResumeCheck> {
  const cwd = await canonicalCwd(options.cwd);
  const saved = await readRequiredRun(options);
  return compareResume(
    definition,
    options,
    cwd,
    saved,
    prepareInput(definition.input, options.input, saved),
  );
}
