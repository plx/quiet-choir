/**
 * The contract for constructing one fresh durable effect: the metadata a call site must supply, may
 * supply and must not supply to the runner's `effect()`, by kind.
 *
 * It describes only effects the runner is about to request. A persisted `StepRecord` stays as wide
 * as its history: it may carry the original format-one kinds `claude` and `codex`, or lack fields
 * an older build never wrote, so replay, fork reuse and migration read records and not this union.
 * Questions and waits (`ask` and `wait`) register their own records in `questions.ts` and never
 * reach `effect()`.
 *
 * Types only, so the module emits no code. `test/effect-spec-types.test.ts` is the executable table.
 */
import type { z } from 'zod';

import type { AgentPermit } from './agent-limiter.js';
import type { AgentTranscriptWriter } from './agent-stream-model.js';
import type { ExecSummary } from './exec-model.js';
import type { StepIdentity } from './identity.js';
import type {
  AttemptPolicy,
  ErrorKindFilter,
  ErrorMode,
  JsonInput,
  JsonValue,
  StepContext,
  StepDefinition,
} from './model.js';
import type { PhaseInfo, RequestSummary } from './observability-model.js';
import type { AttemptRecord, StepRecord } from './record.js';
import type { LastSession } from './continue-session.js';
import type { SavedReport } from './saved-report.js';
import type { ResolvedWorktree } from './worktree-schema.js';

/** What became of the checkout that the last session of an agent step left (ADR 0074). */
export interface EarlierCheckout {
  /** Why the attempt is not in it, but in a new one. Undefined when it is, with all files as they were. */
  readonly refused: string | undefined;
  /** Leave it, and prepare a new checkout or the handle's again. Returns the directory of the call. */
  readonly renew: () => Promise<string>;
}

/** What every kind takes. */
interface EffectBase<T> {
  readonly id: string;
  readonly schema: z.ZodType<T>;
  readonly execution: AttemptPolicy;
  readonly action: (
    context: StepContext,
    step: StepRecord,
    attempt: AttemptRecord,
    releaseAfterSave: (release: () => void) => void,
    transcript: AgentTranscriptWriter | undefined,
    reservedPermit: AgentPermit | undefined,
    /**
     * Keep the attempt out of a drain (`RunOptions.drainSignal`) from here on: an agent call or a
     * command calls it right before its process starts, because its own time limit bounds it.
     */
    keepRunning: () => void,
    /** For an agent call with a checkout, after a session that a new one could go on with. */
    earlierCheckout: EarlierCheckout | undefined,
  ) => Promise<T> | T;
  /**
   * Phase to record. Omitted means `observations.phase` at effect() entry; an explicit null
   * (a phase captured as null when the operation was called) is recorded as null.
   */
  readonly phase?: PhaseInfo | null;
}

/** A report of an earlier session that finishes the step as it is defined now (ADR 0071). */
export interface ReportedOutcome<T> {
  readonly report: SavedReport;
  /** The step's result with it, in place of a run of `action`. */
  readonly result: (step: StepRecord) => Promise<T>;
}

/** Every field that only some kinds take. A field added here is forbidden until an arm names it. */
interface KindFields<T, TMode extends ErrorMode> {
  /** Identity input recorded for the step. */
  readonly dependencies: JsonInput;
  /** The complete identity, when effect() does not derive it from the kind and `dependencies`. */
  readonly identity: StepIdentity;
  /**
   * The result schema that effect() hashes into the identity it derives, when that is an older,
   * frozen form of `schema`; omitted means `schema`.
   */
  readonly identitySchema: z.ZodType;
  /** Agent request diagnostics. */
  readonly request: RequestSummary;
  /** The request original format-one hashed for an agent call. */
  readonly legacyDependencies: JsonValue;
  /** The result schema original format-one hashed for an agent call. */
  readonly legacySchema: z.ZodType;
  readonly exec: ExecSummary;
  /** Inspection labels of an exec; a local step's labels come from `local.meta`. */
  readonly meta: Readonly<Record<string, JsonValue>>;
  readonly local: StepDefinition<T>;
  /** Sleep deadline in clock milliseconds. */
  readonly wakeAt: number;
  /** Failure mode; omitted means `'throw'`. */
  readonly onError: TMode;
  /** The kinds that `onError: 'return'` throws instead of settling; policy, never identity. */
  readonly throwOn: readonly ErrorKindFilter[];
  /** The checkout the effect runs in; an agent's captured change joins its result. */
  readonly isolation: {
    readonly value: ResolvedWorktree;
    readonly cwd: string;
    /** A later attempt may go on in the checkout, or capture what a session left there. */
    readonly resumable?: boolean;
    /** The session before this attempt, and why it cannot go on; undefined when there was none. */
    readonly earlier?: (attempt: AttemptRecord) => LastSession | undefined;
  };
  /** What the last session of the unfinished step handed in, when it still answers the call. */
  readonly reported: (prior: StepRecord) => ReportedOutcome<T> | undefined;
  /** Why a file effect's path did not resolve, so that `identity` holds its lexical path. */
  readonly unresolvedPath: Error;
}

type KindField = keyof KindFields<unknown, ErrorMode>;

/**
 * One kind's specification. The optional `never` fields reject another kind's metadata on any
 * object, including one held in a variable, where excess-property checks do not apply.
 */
type EffectArm<
  T,
  TMode extends ErrorMode,
  TKind extends StepRecord['kind'],
  TRequired extends KindField,
  TOptional extends KindField = never,
> = EffectBase<T> & { readonly kind: TKind } & Pick<KindFields<T, TMode>, TRequired> &
  Partial<Pick<KindFields<T, TMode>, TOptional>> &
  Partial<Readonly<Record<Exclude<KindField, TRequired | TOptional>, never>>>;

/** Named inputs of one fresh durable effect, discriminated by `kind`. @internal */
export type EffectSpec<T, TMode extends ErrorMode> =
  | EffectArm<
      T,
      TMode,
      'agent',
      'dependencies' | 'identity' | 'request' | 'legacyDependencies' | 'legacySchema',
      'onError' | 'throwOn' | 'isolation' | 'reported'
    >
  | EffectArm<T, TMode, 'exec', 'identity' | 'exec', 'meta' | 'onError' | 'isolation'>
  | EffectArm<T, TMode, 'step', 'dependencies' | 'local', 'onError' | 'throwOn' | 'isolation'>
  | EffectArm<T, TMode, 'read-file', 'identity', 'onError' | 'unresolvedPath'>
  | EffectArm<T, TMode, 'write-file', 'identity', 'onError' | 'unresolvedPath'>
  | EffectArm<T, TMode, 'merge', 'dependencies', 'identitySchema' | 'onError'>
  | EffectArm<T, TMode, 'worktree', 'dependencies'>
  | EffectArm<T, TMode, 'sleep', 'dependencies' | 'wakeAt'>;
