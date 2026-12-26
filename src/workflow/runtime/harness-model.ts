import type { z } from 'zod';
import type {
  AgentCallOptions,
  AgentClient,
  AgentOptions,
  AgentResultOf,
  AgentUsage,
  BindExcess,
  BindOptions,
  BoundOptionsOf,
  SelectBranch,
  ClaudeOptions,
  CodexOptions,
  EffectResult,
  ErrorMode,
  ExecutionPolicy,
  HarnessCall,
  HarnessInvocation,
  HarnessMetadata,
  HarnessResponse,
  ImageAttachment,
  JsonValue,
  ProjectInstructions,
  Prompt,
  PromptText,
  SessionFiles,
  WorktreeSelection,
} from './model.js';
import type { AccessClass } from './profiles-model.js';
import type { HarnessIsolation } from './agent-isolation.js';
import type { AgentReviewer, ReviewRequest, ReviewingAgentClient } from './review-model.js';
import type {
  claudeCapabilityKeys,
  codexCapabilityKeys,
} from '../../harnesses/builtins/capability-keys.js';

/** Public features advertised by one named agent harness. */
export interface HarnessCapabilities {
  /**
   * How the harness honors an output schema. `'native'`: the CLI enforces `request.outputSchema`.
   * `'prompted'`: the CLI cannot, so the adapter asks for JSON in the prompt and extracts it from
   * the answer, usually with `promptedStructuredOutput` from quiet-choir/harness-kit. The runtime
   * treats both alike: it passes `outputSchema`, then JSON-parses and Zod-validates
   * `response.text`, and it never rewrites prompts. `'tool'`: every schema call has an
   * `invocation.report`, and the adapter hands its answer in there, usually with `serveReport` from
   * quiet-choir/harness-kit. The built-in harnesses are `'native'` and can do both: their calls
   * report unless `answerBy: 'native'` says otherwise. `'none'`: text responses only, so the typed
   * client offers no schema calls.
   */
  readonly structuredOutput: 'native' | 'prompted' | 'tool' | 'none';
  /** Supported effort values, for discovery rather than automatic option translation. */
  readonly effort?: readonly string[];
  /** Whether the adapter supports an explicit filesystem sandbox. */
  readonly sandbox?: boolean;
  /**
   * Whether the adapter can go on with an earlier session (`invocation.continueFrom`). It then has to
   * have `sessionFiles`, and to honor `invocation.keepSession`.
   */
  readonly sessionResume?: boolean;
  /**
   * Whether the harness has a code review of its own (ADR 0072). `'native'` gives the client a
   * `review` method, and the adapter answers a request that has {@link AgentRequest.review}.
   * Omission means `'none'`: quiet-choir never imitates a review with a prompt of its own.
   */
  readonly review?: 'native' | 'none';
}

/** Validated agent input with durable attempt identity, independent of a model provider. */
export interface AgentRequest<O extends AgentOptions = AgentOptions> {
  /** Registered harness name; an option named provider may separately identify its model service. */
  readonly harness: string;
  /** Definition revision whose option semantics this attempt uses. */
  readonly revision: number;
  /**
   * Validated author options with resolved workflow policy; adapters own native defaults. Prompts
   * are text: a `Prompt` value never reaches an adapter.
   */
  readonly options: PromptText<O>;
  /** Absolute execution directory, including any runtime-owned worktree. */
  readonly cwd: string;
  /** Structured response contract, or null for a text response. */
  readonly outputSchema: JsonValue | null;
  /** Owning durable run. */
  readonly runId: string;
  /** Fully qualified effect ID. */
  readonly stepId: string;
  /** One-based cumulative attempt number. */
  readonly attempt: number;
  /** Stable external deduplication key across retries and resumes. */
  readonly idempotencyKey: string;
  /** Compatibility view of the same attempt identity. */
  readonly call: HarnessCall;
  /** Immutable bytes captured by the runtime for built-in image inputs. */
  readonly imageAttachments?: readonly ImageAttachment[];
  /**
   * Set for a `review` call, only for a harness with `review: 'native'`. The adapter runs the
   * harness's own review of these commits and returns a {@link ReviewAnswer} as JSON in
   * `response.text`; `outputSchema` holds its JSON Schema. The option `prompt` is the focus text, or
   * empty. A reply that cannot be read as findings must fail with kind `schema`, never pass.
   */
  readonly review?: ReviewRequest;
}

/** One registered adapter; the runtime owns durability, validation and invocation admission. */
export interface HarnessAdapter<O extends AgentOptions = AgentOptions> {
  /** Execution provenance, outside semantic identity; see `Harness.kind` for what some kinds promise. */
  readonly kind?: string;
  /** Pure effective limits; constructors and defaults must not launch agent work. */
  policyDefaults?(): ExecutionPolicy;
  /** Optional installation discovery on first live use, outside replay identity. */
  metadata?(
    request: AgentRequest<O>,
    signal: AbortSignal,
    invocation?: HarnessInvocation,
  ): Promise<HarnessMetadata>;
  /**
   * Optional per-call instruction detection for `request.cwd`, outside replay identity. Called once
   * per distinct resolved cwd, isolation mode, env edits and `addDirs` per run invocation with the
   * run's shared discovery signal; `undefined` records nothing, and a rejection becomes a run
   * warning.
   */
  projectInstructions?(
    request: AgentRequest<O>,
    signal: AbortSignal,
    invocation?: HarnessInvocation,
  ): Promise<ProjectInstructions | undefined>;
  /**
   * For `sessionResume: true`: where the program keeps the conversation of this call when
   * `invocation.keepSession` is set, or null when a later attempt could not continue it. Pure: it
   * reads the request and the environment, and no file.
   */
  sessionFiles?(request: AgentRequest<O>): SessionFiles | null;
  /**
   * What the program used in the conversation at `path` since the ISO time `since`, or null when the
   * file does not say. The runtime asks after an attempt that ended without a count, such as a killed
   * one. Omit it when the program's conversation holds no counts.
   */
  sessionUsage?(
    request: AgentRequest<O>,
    path: string,
    since: string,
  ): Promise<Partial<AgentUsage> | null>;
  /** Honor abort and reject native/protocol failures; runtime calls always supply ownership hooks. */
  invoke(
    request: AgentRequest<O>,
    signal: AbortSignal,
    invocation?: HarnessInvocation,
  ): Promise<HarnessResponse>;
}

/** Zero-inference installation information returned by a package probe. */
export interface HarnessProbe {
  /** Observed version string, or null when unavailable. */
  readonly version: string | null;
}

/**
 * A package's typed option contract and adapter factory, registered explicitly by workflows. `K` is
 * the literal tuple of `capabilityKeys`, which `defineHarness` infers so strict call sites can omit
 * those keys; a widened list keeps call-site types permissive and leaves the check to the runtime.
 */
export interface HarnessDefinition<
  N extends string,
  O extends AgentOptions,
  C extends HarnessCapabilities,
  K extends readonly (keyof O & string)[] = readonly (keyof O & string)[],
> {
  /** Persisted lowercase name, matching /^[a-z][a-z0-9-]{0,31}$/. */
  readonly name: N;
  /** Positive revision; bump when existing recorded options change meaning. */
  readonly revision: number;
  /**
   * Object schema; defineHarness makes its top-level unknown-key handling strict. An adapter gets
   * the output of one parse of the merged role and call options. Transforms must be pure, because
   * other parses only check, and must end in `.pipe(<output schema>)`, because a workflow's
   * description prints the options as JSON Schema.
   */
  readonly options: z.ZodType<O>;
  /** Discoverable features and structured-client availability. */
  readonly capabilities: C;
  /** Option keys treated as execution policy rather than replay identity. */
  readonly policy?: readonly (keyof O & string)[];
  /**
   * Capability controls that roles own under `strictProfiles`; adapters remain responsible for
   * enforcing them.
   * Under `strictProfiles` the workflow's `ctx.agent(name)` option type omits a literal list's keys.
   * `defineHarness` rejects unknown keys, `profile` and the role limits `timeoutMs`,
   * `idleTimeoutMs`, `maxTurns` and `maxBudgetUsd`: launch overrides can change a limit on any
   * resume, so no grant can pin it.
   */
  readonly capabilityKeys?: K;
  /**
   * Option keys whose values public capability manifests (checkpoints, `workflow validate --json`
   * and `workflow check-resume --json`) must not print. A role's value for a listed key moves
   * out of `harnesses.<name>` and `harnessCapabilities.<name>` into
   * `redacted.harnesses.<name>.<key>` as a SHA-256 digest, plus sorted top-level key names for an
   * object. Live calls, grant pins and step identity keep the raw values, so rotating one still
   * changes them. Step records and prompts are outside its scope. `defineHarness` rejects unknown
   * keys, duplicates, and keys that never reach a manifest: `prompt`, `model`, `env` and the
   * runtime call options roles cannot set.
   */
  readonly sensitiveOptions?: readonly (keyof O & string)[];
  /**
   * Pure access classification of partial role or resolved call options, already parsed by
   * `options`; omission conservatively requires exec access. Add `+network` to `read` or `write`
   * when the agent can contact any host. A role has no prompt, so `prompt` is an
   * empty string there, also when `options` refuses one. Do not decide on `timeoutMs`,
   * `idleTimeoutMs`, `maxTurns` or `maxBudgetUsd`: a roster entry's limits are not passed to it.
   */
  readonly access?: (options: Partial<O>) => AccessClass;
  /** Construct an adapter from operator configuration, outside effect identity. */
  readonly createAdapter?: (config: JsonValue) => HarnessAdapter<O>;
  /** Zero-inference installation probe; the CLI passes its cancellation signal when available. */
  readonly probe?: (config: JsonValue, signal?: AbortSignal) => Promise<HarnessProbe>;
}

/** Erased registration contract; individual definitions retain their precise option and feature types. */
export interface HarnessDeclaration {
  /** Persisted harness name. */
  readonly name: string;
  /** Version of the option semantics. */
  readonly revision: number;
  /** Runtime option validator. */
  readonly options: z.ZodType<AgentOptions>;
  /** Advertised features. */
  readonly capabilities: HarnessCapabilities;
  /** Non-semantic option keys. */
  readonly policy?: readonly string[];
  /** Role-owned capability option keys. */
  readonly capabilityKeys?: readonly string[];
  /** Option keys that public capability manifests show only as digests and key names. */
  readonly sensitiveOptions?: readonly string[];
  /** Pure access classifier; receives validated partial role or concrete call options. */
  readonly access?: (options: never) => AccessClass;
  /** Type-erased factory; callers recover its options from the registration schema. */
  readonly createAdapter?: (config: JsonValue) => HarnessAdapter<never>;
  /** Optional zero-inference installation discovery. */
  readonly probe?: (config: JsonValue, signal?: AbortSignal) => Promise<HarnessProbe>;
}

/** Value-level registry used by the typed context; no global declaration merging. */
export type HarnessMap = Readonly<Record<string, HarnessDeclaration>>;

/** Shared native structured-output contract of the two built-in clients. */
export interface NativeHarnessCapabilities extends HarnessCapabilities {
  /** Structured output is provided by the native harness protocol. */
  readonly structuredOutput: 'native';
}

/** What a harness declares to give its client the `review` method (ADR 0072). */
export interface ReviewCapability {
  /** The harness has a code review of its own. */
  readonly review: 'native';
}

/** The contract of a built-in client whose harness also has a code review of its own. */
export interface ReviewingHarnessCapabilities extends NativeHarnessCapabilities, ReviewCapability {
  /** The harness has a code review of its own. */
  readonly review: 'native';
}

/** The two implicit clients available in every workflow. */
// A type alias retains a closed key set while satisfying the registry index constraint.
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions
export type BuiltInHarnesses = {
  /** Claude Code option and response contract. */
  readonly claude: HarnessDefinition<
    'claude',
    ClaudeOptions,
    ReviewingHarnessCapabilities,
    typeof claudeCapabilityKeys
  >;
  /** Codex option and response contract. */
  readonly codex: HarnessDefinition<
    'codex',
    CodexOptions,
    ReviewingHarnessCapabilities,
    typeof codexCapabilityKeys
  >;
};

/** Built-ins plus the literal registrations supplied to defineWorkflow. */
export type WorkflowHarnesses<H extends readonly HarnessDeclaration[]> = BuiltInHarnesses & {
  readonly [D in H[number] as D['name']]: D;
};

/**
 * Options inferred from the type of a harness package's runtime schema: the keys that it declares.
 * The index signature of a schema that accepts any key, such as `z.looseObject`, is left out, because
 * registration makes every option schema strict and because `Omit` keeps nothing but the signature of
 * a type that has one, which would lose the declared keys and their types. Options typed `any`
 * declare no key to check, so they stay `any`.
 */
export type OptionsOf<D> = D extends {
  /** Runtime option schema. */ readonly options: z.ZodType<infer O extends AgentOptions>;
}
  ? O extends unknown
    ? 0 extends 1 & O
      ? O
      : string extends keyof O
        ? { [K in keyof O as string extends K ? never : K]: O[K] }
        : O
    : never
  : never;

/** Feature contract inferred from a registration. */
export type CapabilitiesOf<D> = D extends {
  /** Registered feature contract. */
  readonly capabilities: infer C extends HarnessCapabilities;
}
  ? C
  : never;

/**
 * The literal `capabilityKeys` of a registration, as a union. A registration without the field, or
 * with a widened `string[]` list (such as an erased {@link HarnessDeclaration}), yields `never`, so
 * its call sites stay permissive at type level and the runtime strict check remains the backstop.
 */
export type CapabilityKeysOf<D> = D extends {
  /** Role-owned capability option keys. */
  readonly capabilityKeys?: infer K;
}
  ? Exclude<K, undefined> extends infer T extends readonly string[]
    ? number extends T['length']
      ? never
      : T[number]
    : never
  : never;

/**
 * Call-site options of harness `K` with registration `D`. They have no `profile` key: the removed
 * call option (#726) fails typecheck, and a roster entry is called as `ctx.roster.Name` instead.
 * When `TStrict` is exactly `true` (a
 * workflow that sets `strictProfiles` to a literal `true`; omitted infers `false`), the harness's
 * capability keys are forbidden as optional `never` properties, mirroring the runtime check: for
 * Claude and Codex every key except `isolation`, which is narrowed to exclude `'inherit'`; for a
 * registered harness every literal `capabilityKeys` entry. Forbidding the keys structurally, not only through
 * excess-property checks, also rejects a pre-built options variable and, with
 * `exactOptionalPropertyTypes`, an explicit `undefined`. A literal `false`, or a non-literal
 * `boolean`, keeps every option. Claude's `addDirs` is forbidden like every other key: strict
 * directories belong on a roster entry, and rooted call-site directories were removed (#707).
 */
export type CallOptions<K extends string, D, TStrict extends boolean> = Extract<
  ([TStrict] extends [true]
    ? K extends 'claude' | 'codex'
      ? Omit<OptionsOf<D>, 'profile' | 'prompt' | 'isolation' | CapabilityKeysOf<D>> &
          Readonly<Partial<Record<Exclude<CapabilityKeysOf<D>, 'isolation'>, never>>> & {
            /** Native configuration mode; under strictProfiles roster entries own `'inherit'`. */
            readonly isolation?: Exclude<HarnessIsolation, 'inherit'> | undefined;
          }
      : Omit<OptionsOf<D>, 'profile' | 'prompt' | CapabilityKeysOf<D>> &
          Readonly<Partial<Record<CapabilityKeysOf<D>, never>>>
    : Omit<OptionsOf<D>, 'profile' | 'prompt'>) & {
    /** The task; a `Prompt` is replaced by its text before identity, so the adapter receives a string. */
    readonly prompt: string | Prompt;
  },
  AgentOptions
>;

/**
 * The client of one registration: a text-only one cannot request structured responses, and only one
 * whose capabilities say `review: 'native'` has `review`.
 */
export type RegisteredAgentClient<
  O extends AgentOptions,
  C extends HarnessCapabilities,
> = 'none' extends C['structuredOutput']
  ? ReviewMethodOf<O, C> & {
      /**
       * Fix every option except the per-call ones and return a text-only agent; see
       * {@link AgentClient.bind} for the merge rules.
       */
      bind<const B extends BindOptions<O> & object>(
        options: B & BindExcess<B, O>,
      ): RegisteredAgentClient<BoundOptionsOf<SelectBranch<O, B>, B>, C>;
      /** Invoke a text response and retain session/usage diagnostics. */
      text<TMode extends ErrorMode = 'throw', P extends WorktreeSelection = WorktreeSelection>(
        id: string,
        options: AgentCallOptions<O, { readonly onError?: TMode | undefined }, P>,
      ): Promise<EffectResult<AgentResultOf<string, P>, TMode>>;
      /** Return only text; schemas are unavailable for this registration. */
      value<TMode extends ErrorMode = 'throw'>(
        id: string,
        options: O & { readonly schema?: never; readonly onError?: TMode | undefined },
      ): Promise<EffectResult<string, TMode>>;
    }
  : [C] extends [ReviewCapability]
    ? ReviewingAgentClient<O>
    : AgentClient<O>;

/** The `review` method of a text-only client whose harness has a review, else nothing. */
export type ReviewMethodOf<O extends AgentOptions, C extends HarnessCapabilities> = [C] extends [
  ReviewCapability,
]
  ? Pick<AgentReviewer<O>, 'review'>
  : unknown;
