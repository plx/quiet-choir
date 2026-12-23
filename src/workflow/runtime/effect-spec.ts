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
  ErrorMode,
  JsonInput,
  JsonValue,
  StepContext,
  StepDefinition,
} from './model.js';
import type { PhaseInfo, RequestSummary } from './observability-model.js';
import type { AttemptRecord, StepRecord } from './record.js';
import type { ResolvedWorktree } from './worktree-schema.js';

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
    reservedPermit?: AgentPermit,
  ) => Promise<T> | T;
  /**
   * Phase to record. Omitted means `observations.phase` at effect() entry; an explicit null
   * (a phase captured as null when the operation was called) is recorded as null.
   */
  readonly phase?: PhaseInfo | null;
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
  /** Worktree isolation the effect runs inside; an agent's captured change joins its result. */
  readonly isolation: { readonly value: ResolvedWorktree; readonly cwd: string };
  /**
   * Under rehearsal, the effect is synthesized instead of running real worktree Git: a fresh
   * isolated agent call, or any merge (a no-op for unchanged changes, otherwise a quarantined
   * preview); under the accepted-replay probe, every Git effect. Omitted means false.
   */
  readonly rehearsalSynthesized: boolean;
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
      'onError' | 'isolation' | 'rehearsalSynthesized'
    >
  | EffectArm<
      T,
      TMode,
      'exec',
      'identity' | 'exec',
      'meta' | 'onError' | 'isolation' | 'rehearsalSynthesized'
    >
  | EffectArm<
      T,
      TMode,
      'step',
      'dependencies' | 'local',
      'onError' | 'isolation' | 'rehearsalSynthesized'
    >
  | EffectArm<T, TMode, 'read-file', 'identity', 'onError' | 'unresolvedPath'>
  | EffectArm<T, TMode, 'write-file', 'identity', 'onError' | 'unresolvedPath'>
  | EffectArm<
      T,
      TMode,
      'merge',
      'dependencies',
      'identitySchema' | 'onError' | 'rehearsalSynthesized'
    >
  | EffectArm<T, TMode, 'worktree', 'dependencies', 'rehearsalSynthesized'>
  | EffectArm<T, TMode, 'sleep', 'dependencies' | 'wakeAt'>;
