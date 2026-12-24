import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import type { ChildOptions, ChildRecord, WorkflowDeclaration } from './child-model.js';
import { checkedDefinition, describeWorkflow } from './definition.js';
import { delegateCapabilities, type ChildCapabilities } from './child-profiles.js';
import { promptRoots } from '../prompts/check.js';
import { digest, jsonValue } from './json.js';
import { schemaJson } from './schema.js';
import type { JsonValue, WorkflowContext, WorkflowDefinition } from './model.js';
import type { CapabilityManifest, ProfileOverride } from './profiles-model.js';
import type { RunRecord, StepRecord } from './record.js';
import type { ExecutionScopes, ScopeSignals, ScopeState } from './scopes.js';
import type { NameScopes } from './names.js';
import type { OperationTracker } from './tracking.js';
import { CancelledError, errorMessage, type FailureOrigins, type MapStepError } from './fan-out.js';
import { ReplaySkippedError, RunRefusedError } from './run-errors.js';
import { duplicateStepId } from './identity.js';
import {
  cancelledOrigin,
  ownedRecords,
  settledCopy,
  settledFailure,
  settlesFailure,
} from './settled-outcome.js';
import { namesErrorKind, throwOnProblem, throwOnSchema } from './step-error.js';
import { frameRedefinition, type FrameRedefinition } from './child-identity.js';
import type { Settled } from './model.js';

interface Frame {
  readonly id: string;
  readonly definition: WorkflowDeclaration;
  readonly chain: readonly string[];
  readonly authority: ChildCapabilities;
}

interface Dependencies {
  readonly definition: WorkflowDeclaration;
  /** The prompt roots of the run's declared workflows, which its source fingerprint covers. */
  readonly promptRoots: ReadonlySet<string>;
  readonly capabilities: CapabilityManifest;
  readonly grants: readonly string[];
  readonly pins: Readonly<Record<string, string>>;
  readonly overrides: readonly ProfileOverride[];
  /** Whether the run's grant layer is on, so delegation checks children against parent roles. */
  readonly requireGrants: boolean;
  readonly maxDepth: number;
  readonly preflight: (definition: WorkflowDeclaration, frame: string | null) => void;
  readonly record: RunRecord;
  readonly names: NameScopes;
  readonly scopes: ExecutionScopes;
  readonly operations: OperationTracker;
  readonly origins: FailureOrigins;
  readonly used: Set<string>;
  /** Settled map journal IDs visited in this execution, shared with ctx.map. */
  readonly visitedMaps: Set<string>;
  /** Whether an error is this run's own checkpoint failure, not a domain error reusing the class. */
  readonly isCheckpointFailure: (error: unknown) => boolean;
  /** `failedByStop` of `settled-outcome.ts`; never holds once a checkpoint write has failed. */
  readonly failedByStop: (error: unknown, scope: ScopeState) => boolean;
  /**
   * Record a skip refusal where it is thrown, for the accepted-replay preflight (#502) or a CLI
   * preview of an accepted resume (#604); a no-op in any other run.
   */
  readonly divergence: (error: ReplaySkippedError) => void;
  /** Claim a replayed leaf step: emits step.replayed and marks matched policy, as map replay does. */
  readonly replayed: (id: string, step: StepRecord) => void;
  readonly isInEffect: () => boolean;
  readonly context: () => WorkflowContext;
  /** Launch an operation; `effect` is the call-site effect kind, null for a child frame. */
  readonly launch: <T>(id: string, work: () => Promise<T>, effect: string | null) => Promise<T>;
  readonly save: () => Promise<void>;
  readonly isolatePhase: <T>(body: () => Promise<T>) => Promise<T>;
  readonly emit: (
    type:
      | 'child.started'
      | 'child.redefined'
      | 'child.completed'
      | 'child.failed'
      | 'child.settled'
      | 'child.superseded',
    id: string,
    child: ChildRecord,
  ) => void;
}

/** Frames that a successful completion retired, with the state needed to undo an unsaved completion. */
interface Supersession {
  /** Transitioned frame IDs and records, in record order. */
  readonly frames: readonly (readonly [string, ChildRecord])[];
  /** Put every transitioned frame back as it was before supersede() ran. */
  readonly restore: () => void;
  /** Emit one child.superseded event per transitioned frame. */
  readonly announce: () => void;
}

const SUPERSEDED_REASON = 'Superseded: the completed workflow no longer invoked this child frame.';

/** At most three IDs, then a count of the rest. */
function sample(ids: readonly string[]): string {
  const shown = ids.slice(0, 3).join(', ');
  return ids.length > 3 ? `${shown} and ${String(ids.length - 3)} more` : shown;
}

/**
 * Resume guidance for an identity refusal on a frame that never completed. A settled frame is
 * terminal, so accepting a code change cannot retry it. For a failed, cancelled or superseded frame
 * refused under the unfinished-identity rule, it also says why the identity cannot be redefined.
 */
function unfinishedHint(
  saved: ChildRecord,
  alternatives: boolean,
  refusal?: FrameRedefinition,
): string {
  if (saved.status === 'completed' || saved.settled !== undefined) return '';
  const reason =
    refusal?.redefinable === false && refusal.reason === 'terminal-work'
      ? ` Its identity cannot be redefined because it holds completed or settled work (${sample(refusal.terminal)}).`
      : refusal?.redefinable === false && refusal.reason === 'owned'
        ? ` Its identity cannot be redefined because the committed ${refusal.owner} owns it.`
        : '';
  return ` The saved frame is ${saved.status}, not completed: to retry a fixed child, keep its name, version, input and schemas and resume with --accept-code-change${alternatives ? '; otherwise use a new run or an explicit fork' : ''}.${reason}`;
}

const optionsSchema = z.strictObject({
  profiles: z.record(z.string().min(1), z.string().min(1)).optional(),
  onError: z.enum(['throw', 'return']).optional(),
  throwOn: throwOnSchema.optional(),
});

/** Inline frame ownership shares the root run's effects, cancellation, admission and budget. @internal */
export class RunChildren {
  readonly #deps: Dependencies;
  readonly #storage = new AsyncLocalStorage<Frame>();
  readonly #visited = new Set<string>();
  readonly #described = new WeakSet<WorkflowDeclaration>();

  readonly #previous = new Map<string | null, { id: string; saved: ChildRecord }[]>();

  public constructor(dependencies: Dependencies) {
    this.#deps = dependencies;
    for (const [id, saved] of Object.entries(dependencies.record.children ?? {})) {
      const siblings = this.#previous.get(saved.parent) ?? [];
      siblings.push({ id, saved });
      this.#previous.set(saved.parent, siblings);
    }
    this.#validateDeclared(dependencies.definition, null);
  }

  #validateDeclared(definition: WorkflowDeclaration, parent: string | null): void {
    const pending = [{ definition, parent }];
    const visited = new Set<string>();
    while (pending.length) {
      const next = pending.pop();
      if (!next) break;
      this.#deps.preflight(next.definition, next.parent);
      for (const { id, saved } of this.#previous.get(next.parent) ?? []) {
        if (!saved.declared || visited.has(id)) continue;
        visited.add(id);
        const current = next.definition.children?.find(
          (child) => child.name === saved.workflow.name,
        );
        if (
          current?.version !== saved.workflow.version ||
          digest({ input: schemaJson(current.input), output: schemaJson(current.output) }) !==
            saved.schemaDigest
        ) {
          // An unfinished frame owning no terminal work may adopt the new identity; the body
          // records the redefinition only when it invokes the frame again (#240).
          const verdict = frameRedefinition(this.#deps.record, id);
          if (verdict.redefinable) {
            if (current) pending.push({ definition: current, parent: id });
            continue;
          }
          const error = new RunRefusedError(
            'run.incompatible',
            this.#deps.record.id,
            `Child frame ${id} changed: ${saved.workflow.name}@${saved.workflow.version} -> ${current ? `${current.name}@${current.version}` : 'no matching declared child'}; declared child identity must match on resume.${unfinishedHint(saved, true, verdict)}`,
          );
          this.#deps.origins.markFatal(error);
          throw error;
        }
        pending.push({ definition: current, parent: id });
      }
    }
  }

  public get definition(): WorkflowDeclaration {
    return this.#storage.getStore()?.definition ?? this.#deps.definition;
  }

  public get frame(): string | null {
    return this.#storage.getStore()?.id ?? null;
  }

  public get authority(): ChildCapabilities | undefined {
    return this.#storage.getStore()?.authority;
  }

  public readonly invoke = ((
    leaf: string,
    child: WorkflowDeclaration | string,
    input: unknown,
    settings: ChildOptions = {},
  ) => {
    const d = this.#deps;
    const parent = this.#storage.getStore();
    return d.launch(
      `child: ${leaf}`,
      async () => {
        if (d.isInEffect())
          throw new Error('Child workflows cannot start inside durable effects or poll observers.');
        const declaration =
          typeof child === 'string'
            ? (parent?.definition ?? d.definition).children?.find(
                (candidate) => candidate.name === child,
              )
            : child;
        if (!declaration)
          throw new Error(
            `Workflow ${(parent?.definition ?? d.definition).name} has no declared child ${typeof child === 'string' ? child : '<invalid definition>'}.`,
          );
        const definition = checkedDefinition(declaration);
        const declared =
          (parent?.definition ?? d.definition).children?.some(
            (candidate) => candidate === definition,
          ) ?? false;
        if (d.scopes.requiresDeclaredChildren && !declared) {
          const error = new Error(
            `Child ${definition.name} must appear in its parent's children declaration inside a settled map or settled child frame, so resume can validate it without rerunning a committed mapper or frame.`,
          );
          d.origins.markFatal(error);
          throw error;
        }
        // The run validated only the root's declaration tree; a dynamic child's own tree is checked
        // here so duplicate names cannot make named dispatch and resume select different children.
        // Its templates are not in the run's source fingerprint, so a child with prompt sets must be
        // declared, or a resume could miss an edit to them (ADR 0064 section 4).
        if (
          !declared &&
          (definition.children !== undefined || definition.prompts !== undefined) &&
          !this.#described.has(definition)
        ) {
          const roots = promptRoots(describeWorkflow(definition));
          if (!roots.every((root) => d.promptRoots.has(root))) {
            const error = new Error(
              `Child ${definition.name} ${definition.prompts?.length ? 'has' : 'declares a child with'} prompt templates, so its parent ${(parent?.definition ?? d.definition).name} must list it in its children (children: [child]). The templates of an undeclared child are not checked at launch, and a resume could miss an edit to them.`,
            );
            d.origins.markFatal(error);
            throw error;
          }
          this.#described.add(definition);
        }
        const chain = [...(parent?.chain ?? [d.definition.name]), definition.name];
        const depth = chain.length - 1;
        if (depth > d.maxDepth)
          throw new Error(
            `Child workflow depth ${String(depth)} exceeds maxChildDepth ${String(d.maxDepth)}: ${chain.join(' > ')}. Raise --max-child-depth deliberately to allow deeper composition.`,
          );
        const id = d.names.childId(leaf);
        // Wrong settings are the author's mistake, so no settled map may save them as an outcome.
        const parsedOptions = optionsSchema.safeParse(settings);
        if (!parsedOptions.success) {
          d.origins.markFatal(parsedOptions.error);
          throw parsedOptions.error;
        }
        const options = parsedOptions.data;
        const mode = options.onError ?? 'throw';
        const throwOnError = throwOnProblem(options.throwOn, mode);
        if (throwOnError !== undefined) {
          const error = new Error(`Child ${id} (${definition.name}) ${throwOnError}`);
          d.origins.markFatal(error);
          throw error;
        }
        let parsed: JsonValue;
        try {
          parsed = jsonValue(
            definition.input.parse(input),
            `Child ${id} (${definition.name}) input`,
            { canonical: false },
          );
        } catch (cause) {
          throw new Error(
            `Child ${id} (${definition.name}) input validation failed: ${errorMessage(cause)}`,
            { cause },
          );
        }
        const schemaDigest = digest({
          input: schemaJson(definition.input),
          output: schemaJson(definition.output),
        });
        const inputDigest = digest(parsed);
        const prior = d.record.children?.[id];
        const invalid = (message: string): never => {
          const error = new Error(message);
          d.origins.markFatal(error);
          throw error;
        };
        if (d.used.has(id) || d.record.steps[id] || d.record.maps?.[id])
          invalid(`Duplicate child frame/effect ID: ${id}.`);
        // Only a settled frame pins its mode: an unsettled frame reruns its body anyway, so it may
        // switch, for example to settle a failure on resume (ADR 0007).
        const priorMode = prior?.onError ?? 'throw';
        const modeChanged = prior?.settled !== undefined && priorMode !== mode;
        // A parent or settled-mode change is structural and always refused; a changed identity is
        // accepted for an unfinished frame that owns no terminal work (ADR 0005, #240).
        const structural =
          prior !== undefined && (prior.parent !== (parent?.id ?? null) || modeChanged);
        const identityChanged =
          prior !== undefined &&
          (prior.workflow.name !== definition.name ||
            prior.workflow.version !== definition.version ||
            prior.inputDigest !== inputDigest ||
            prior.schemaDigest !== schemaDigest);
        let redefined = false;
        if (prior && (structural || identityChanged)) {
          const verdict = structural ? undefined : frameRedefinition(d.record, id);
          if (verdict?.redefinable) redefined = true;
          else
            invalid(
              `Child frame ${id} changed: ${prior.workflow.name}@${prior.workflow.version} -> ${definition.name}@${definition.version}${modeChanged ? ` (onError ${priorMode} -> ${mode})` : ''}; child name, version, input and schemas, and the onError of a settled frame, must match on resume. Use a new run or an explicit fork.${unfinishedHint(prior, false, verdict)}`,
            );
        }
        // Dynamic parents become known only at invocation. Validate their declared descendants
        // before a committed settled map can skip those descendants' bodies.
        this.#validateDeclared(definition, id);
        const authority = delegateCapabilities(
          definition,
          parent?.authority.manifest ?? d.capabilities,
          parent?.authority.grants ?? d.grants,
          parent?.authority.pins ?? d.pins,
          parent?.authority.overrides ?? d.overrides,
          options.profiles === undefined ? {} : { profiles: options.profiles },
          d.requireGrants,
        );
        d.used.add(id);
        this.#visited.add(id);
        d.scopes.child(id);
        if (prior?.settled !== undefined) {
          // A settled frame is terminal: claim what it owned and replay its outcome (ADR 0007).
          this.#claim(prior.settled, `${id}/`);
          return settledCopy(prior.settled.outcome);
        }
        // Captured at invocation, like a settled map's parent signal.
        const outer: ScopeSignals = { signal: d.scopes.signal, running: d.scopes.running };
        const startedAt = new Date().toISOString();
        // Carry the history across every re-invocation; a redefinition appends the replaced identity.
        const redefinitions = [
          ...(prior?.redefinitions ?? []),
          ...(prior && redefined
            ? [
                {
                  workflow: { ...prior.workflow },
                  schemaDigest: prior.schemaDigest,
                  inputDigest: prior.inputDigest,
                  redefinedAt: startedAt,
                },
              ]
            : []),
        ];
        const frame: ChildRecord = {
          declared,
          label: leaf,
          workflow: { name: definition.name, version: definition.version },
          parent: parent?.id ?? null,
          depth,
          inputDigest,
          schemaDigest,
          launchItems: d.scopes.items,
          ...(mode === 'return' ? { onError: 'return' as const } : {}),
          ...(redefinitions.length ? { redefinitions } : {}),
          status: 'running',
          startedAt,
          finishedAt: null,
          error: null,
        };
        Object.defineProperty((d.record.children ??= {}), id, {
          value: frame,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        await d.save();
        if (redefined) d.emit('child.redefined', id, frame);
        d.emit('child.started', id, frame);
        // A settled frame's owner requires declared descendants, as a settled map item does.
        const owner = d.scopes.create(outer, {
          settled: mode === 'return',
          throwOn: options.throwOn,
        });
        try {
          const output = await this.#storage.run({ id, definition, chain, authority }, () =>
            d.names.run(`${id}/`, () =>
              d.scopes.run(owner, () =>
                d.isolatePhase(async () => {
                  let returned: unknown;
                  let failure: { cause: unknown } | undefined;
                  try {
                    returned = await (
                      definition as unknown as WorkflowDefinition<unknown, unknown>
                    ).run(d.context(), structuredClone(parsed));
                  } catch (cause) {
                    failure = { cause };
                  }
                  await d.operations.drain(owner);
                  try {
                    d.operations.assertObserved(owner);
                  } catch (cause) {
                    d.origins.markFatal(cause);
                    throw cause;
                  }
                  if (failure) throw failure.cause;
                  // The body may have caught the refusal of an operation and returned without it.
                  if (owner.unfinished) owner.signal.throwIfAborted();
                  if (owner.refusal) throw owner.refusal;
                  try {
                    return jsonValue(
                      definition.output.parse(returned),
                      `Child ${id} (${definition.name}) output`,
                      { canonical: false },
                    );
                  } catch (cause) {
                    throw new Error(
                      `Child ${id} (${definition.name}) output validation failed: ${errorMessage(cause)}`,
                      { cause },
                    );
                  }
                }),
              ),
            ),
          );
          frame.status = 'completed';
          frame.finishedAt = new Date().toISOString();
          // The value as it is saved, so that this run and a resume return the same key order.
          const outcome: Settled<JsonValue, MapStepError> | undefined =
            mode === 'return' ? { ok: true, value: jsonValue(output) } : undefined;
          if (outcome) frame.settled = { outcome, ...ownedRecords(owner, d.record) };
          try {
            await d.save();
          } catch (error) {
            // Never claim a settlement that did not commit; the failure path below records it.
            delete frame.settled;
            throw error;
          }
          d.emit('child.completed', id, frame);
          return outcome ? structuredClone(outcome) : output;
        } catch (thrown) {
          const cause: unknown =
            mode === 'return' && d.failedByStop(thrown, owner) ? owner.signal.reason : thrown;
          // Match the root: a callback's own AbortError fails the frame; only scope cancellation cancels it.
          frame.status = cause instanceof CancelledError ? 'cancelled' : 'failed';
          frame.finishedAt = new Date().toISOString();
          frame.error = errorMessage(cause);
          // A nested map's failure resolves to its leaf, which may be a cancellation even when the
          // fan-out is not; that leaf must fail the frame rather than become settled data.
          const origin = d.origins.find(cause);
          const outcome =
            mode === 'return' &&
            settlesFailure(cause, {
              parentAborted: outer.running.aborted,
              ownCancellation: false,
              checkpointFailure: d.isCheckpointFailure(cause),
              refused: owner.refusal !== undefined,
              origins: d.origins,
            }) &&
            !cancelledOrigin(origin)
              ? settledFailure(origin, d.record)
              : undefined;
          // A failure that throwOn names leaves the frame failed, so a resume runs its body again.
          if (outcome && !namesErrorKind(options.throwOn, outcome.error.kind)) {
            // The schema requires a started attempt; a body error without an effect counts as one.
            outcome.error = { ...outcome.error, attempts: Math.max(1, outcome.error.attempts) };
            frame.settled = { outcome, ...ownedRecords(owner, d.record) };
            try {
              await d.save();
            } catch {
              /* The runner owns the checkpoint failure; preserve the original child error. */
              delete frame.settled;
              throw cause;
            }
            d.emit('child.settled', id, frame);
            return structuredClone(outcome);
          }
          try {
            await d.save();
            d.emit('child.failed', id, frame);
          } catch {
            /* The runner owns the checkpoint failure; preserve the original child error. */
          }
          throw cause;
        }
      },
      null,
    );
  }) as WorkflowContext['workflow'];

  /** Claim the effects, maps and frames a settled frame owned, as settled map replay does. */
  #claim(settled: NonNullable<ChildRecord['settled']>, path: string): void {
    const d = this.#deps;
    for (const id of settled.steps) {
      if (d.used.has(id)) {
        const error = duplicateStepId(id, d.names.describe(id));
        d.origins.markFatal(error);
        throw error;
      }
      d.used.add(id);
      d.scopes.step(id);
      const step = d.record.steps[id];
      if (step) d.replayed(id, step);
    }
    for (const id of settled.maps) {
      if (d.visitedMaps.has(id)) {
        const error = new Error(`Duplicate settled map ID: ${id}.`);
        d.origins.markFatal(error);
        throw error;
      }
      d.visitedMaps.add(id);
      d.scopes.map(id);
    }
    for (const id of settled.children) this.replay(id, path);
  }

  /** Claim a frame owned by the settled map item or frame at `owner`, by default the current path. */
  public replay(id: string, owner = this.#deps.names.path): void {
    if (this.#visited.has(id)) throw new Error(`Duplicate replayed child frame ${id}.`);
    this.#visited.add(id);
    this.#deps.names.placeReplayed(id, owner);
    this.#deps.used.add(id);
    this.#deps.scopes.child(id);
  }

  public finish(status: 'suspended' | 'failed' | 'cancelled', reason?: string): void {
    for (const frame of Object.values(this.#deps.record.children ?? {}))
      if (frame.status === 'running' || frame.status === 'suspended')
        this.#settle(frame, status, reason);
  }

  /** On completion, cancel only frames this execution invoked but never awaited. */
  public cancelUnawaited(reason: string): void {
    for (const [id, frame] of Object.entries(this.#deps.record.children ?? {}))
      if (this.#visited.has(id) && (frame.status === 'running' || frame.status === 'suspended'))
        this.#settle(frame, 'cancelled', reason);
  }

  #settle(frame: ChildRecord, status: 'suspended' | 'failed' | 'cancelled', reason?: string): void {
    frame.status = status;
    if (status !== 'suspended') {
      frame.finishedAt = new Date().toISOString();
      frame.error ??= reason ?? 'The enclosing workflow ended before this child settled.';
    }
  }

  /**
   * Retire every unfinished frame this execution never reached. Call it only for a completion that
   * already passed the replay checks: a completed frame or a frame holding terminal effects must
   * still fail the run instead.
   */
  public supersede(): Supersession {
    const at = new Date().toISOString();
    const transitioned: (readonly [string, ChildRecord])[] = [];
    const previous: {
      frame: ChildRecord;
      status: ChildRecord['status'];
      finishedAt: string | null;
      error: string | null;
    }[] = [];
    for (const [id, frame] of Object.entries(this.#deps.record.children ?? {})) {
      if (
        this.#visited.has(id) ||
        frame.status === 'completed' ||
        frame.status === 'superseded' ||
        frame.settled !== undefined
      )
        continue;
      previous.push({
        frame,
        status: frame.status,
        finishedAt: frame.finishedAt,
        error: frame.error,
      });
      frame.status = 'superseded';
      frame.finishedAt = at;
      frame.error ??= SUPERSEDED_REASON;
      transitioned.push([id, frame]);
    }
    return {
      frames: transitioned,
      restore: () => {
        for (const { frame, status, finishedAt, error } of previous) {
          frame.status = status;
          frame.finishedAt = finishedAt;
          frame.error = error;
        }
      },
      announce: () => {
        for (const [id, frame] of transitioned) this.#deps.emit('child.superseded', id, frame);
      },
    };
  }

  public assertVisited(): void {
    const missing = Object.entries(this.#deps.record.children ?? {})
      .filter(
        ([id, frame]) =>
          (frame.status === 'completed' || frame.settled !== undefined) && !this.#visited.has(id),
      )
      .map(([id]) => id);
    if (missing.length) {
      const error = new ReplaySkippedError(
        `Replay skipped completed or settled child frames (${missing.join(', ')}); workflow control flow changed.`,
        { kind: 'child-frames', skipped: missing },
      );
      this.#deps.divergence(error);
      throw error;
    }
  }
}
