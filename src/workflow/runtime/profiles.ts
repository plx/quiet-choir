import type { HarnessDeclaration } from './harness-model.js';
import {
  agyControlFields,
  agyModeValues,
  agyTextDeniedPermissions,
  agyToolPermissionValues,
  commonControlFields,
  claudeControlFields,
  codexControlFields,
} from './agent-controls.js';
import { validateAgentOptions } from './options.js';
import { GrantRequiredError, removedProfileSurface, setsOwnKey } from './configuration-error.js';
import { z } from 'zod';
import type { AgyOptions, ClaudeOptions, CodexOptions, JsonValue } from './model.js';
import type {
  AccessClass,
  AgentDefaults,
  CapabilityManifest,
  ProfileOverride,
  RedactedControl,
  ResolvedRole,
  RoleLayer,
  RoleRequest,
} from './profiles-model.js';
import { digest, jsonValue } from './json.js';
import { harnessIsolationSchema, isolationParts, resolveIsolation } from './agent-isolation.js';
import { environmentSummary, environmentSummarySchema } from './agent-environment.js';
import { builtinCapabilityKeys } from '../../harnesses/builtins/capability-keys.js';
import { codexBlock, legacyEffort, rejectRenamedEffort } from './effort-compat.js';
import { profileForbiddenHarnessOptions } from './registered-option-keys.js';
import { compileRoster } from './roster.js';

const nameSchema = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u);
const limits = {
  timeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
  idleTimeoutMs: z.number().int().positive().max(2_147_483_647).optional(),
  maxTurns: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  maxBudgetUsd: z.number().positive().optional(),
};
const rosterLimitKeys = Object.keys(limits) as (keyof typeof limits)[];
// Roles select configuration mode only; checkout placement (worktree) is a per-call decision.
const profileControlFields = {
  ...commonControlFields,
  isolation: harnessIsolationSchema.optional(),
  worktree: z.never().optional(),
};
const fields = {
  harnesses: z
    .record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u), z.record(z.string(), z.json()))
    .optional(),
  isolation: harnessIsolationSchema.optional(),
  ...limits,
  description: z.string().optional(),
  access: z.enum(['none', 'read', 'write', 'exec']).optional(),
  expectsToolUse: z.boolean().optional(),
  onPermissionDenied: z.enum(['warn', 'fail']).optional(),
  claude: z
    .strictObject({
      ...profileControlFields,
      ...claudeControlFields,
      model: z.string().min(1).optional(),
      tools: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_*.-]*$/u)).optional(),
      allowedTools: z.array(z.string().min(1)).optional(),
    })
    .optional(),
  codex: z
    .strictObject({
      ...profileControlFields,
      ...codexControlFields,
      images: z.never().optional(),
      model: z.string().min(1).optional(),
      sandbox: z.enum(['read-only', 'workspace-write']).optional(),
      skipGitRepoCheck: z.boolean().optional(),
      structuredOutput: z.enum(['strict', 'compat']).optional(),
    })
    .optional(),
  agy: z
    .strictObject({
      ...profileControlFields,
      ...agyControlFields,
      model: z.string().min(1).optional(),
    })
    .optional(),
};
const layerSchema = z.strictObject(fields);
/** Checkpoint/launch profile rule validator. @internal */
export const profileOverrideSchema = z
  .strictObject({ profile: z.union([nameSchema, z.literal('*')]), ...limits })
  .refine(
    (rule) =>
      rule.timeoutMs !== undefined ||
      rule.idleTimeoutMs !== undefined ||
      rule.maxTurns !== undefined ||
      rule.maxBudgetUsd !== undefined,
    'A profile override must set a limit.',
  );
/** Checkpoint/launch grant validator. @internal */
export const grantsSchema = z.array(nameSchema);

const agyBaseline = (): NonNullable<ResolvedRole['agy']> => ({
  mode: 'default',
  toolPermission: 'strict',
  permissions: { deny: [...agyTextDeniedPermissions] },
});

/** The text baseline: the default role, and the layer every roster entry starts from. */
const textBaseline: RoleLayer = {
  maxTurns: 10,
  maxBudgetUsd: 0.5,
  timeoutMs: 300_000,
  claude: { tools: [] },
  codex: { sandbox: 'read-only' },
  agy: agyBaseline(),
};
/**
 * Names no role may take: `text`, the removed presets, which old records still name in manifests,
 * grants and override rules (#726), and the words grants and the access lattice reserve.
 */
const reservedRoleNames: readonly string[] = [
  'text',
  'readonly',
  'edit',
  'all',
  'none',
  'read',
  'write',
  'exec',
  'constructor',
  'prototype',
  '__proto__',
];
const rank: Record<AccessClass, number> = { none: 0, read: 1, write: 2, exec: 3 };

/** Infer exposed tool access conservatively; unknown/MCP tools require exec. @internal */
export function toolAccess(tools: readonly string[]): AccessClass {
  let access: AccessClass = 'none';
  for (const tool of tools) {
    const base = tool.split('(')[0];
    const next = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch'].includes(base ?? '')
      ? 'read'
      : ['Edit', 'Write', 'NotebookEdit'].includes(base ?? '')
        ? 'write'
        : 'exec';
    if (rank[next] > rank[access]) access = next;
  }
  return access;
}

/**
 * Check that every `allowedTools` rule selects an exposed tool or narrows a bare exposed tool to a
 * rule such as `Bash(git status)`. Throws on the first rule that would widen access.
 */
export function checkAllowedTools(tools: readonly string[], allowed: readonly string[]): void {
  for (const rule of allowed) {
    if (
      !tools.some(
        (tool) =>
          rule === tool ||
          (!tool.includes('(') && rule.startsWith(`${tool}(`) && rule.endsWith(')')),
      )
    )
      throw new Error(`allowedTools rule ${JSON.stringify(rule)} does not narrow an exposed tool.`);
  }
}

function merge(base: RoleLayer, layer: RoleLayer): RoleLayer {
  const shared = layer.isolation === undefined ? {} : { isolation: layer.isolation };
  const claude = { ...base.claude, ...shared, ...isolationParts(layer.claude ?? {}) };
  // An explicit new exposure list invalidates inherited permissions; infer from the new list.
  if (layer.claude?.tools !== undefined && layer.claude.allowedTools === undefined)
    delete claude.allowedTools;
  return {
    ...base,
    ...layer,
    ...(base.harnesses || layer.harnesses
      ? {
          harnesses: Object.fromEntries(
            [
              ...new Set([
                ...Object.keys(base.harnesses ?? {}),
                ...Object.keys(layer.harnesses ?? {}),
              ]),
            ].map((name) => [name, { ...base.harnesses?.[name], ...layer.harnesses?.[name] }]),
          ),
        }
      : {}),
    claude,
    codex: { ...base.codex, ...shared, ...isolationParts(layer.codex ?? {}) },
    agy: { ...base.agy, ...shared, ...isolationParts(layer.agy ?? {}) },
  };
}

/** The declaration fields a capability manifest is resolved from. */
interface CapabilityDeclaration {
  /** Workflow name, for roster diagnostics. */
  readonly name?: string;
  readonly defaults?: AgentDefaults;
  /** Harness-pinned entries from `defineRoster`, compiled to declared roles (ADR 0063 §4). */
  readonly roster?: object;
  readonly strictProfiles?: boolean;
  readonly requireGrants?: boolean;
  readonly harnesses?: readonly HarnessDeclaration[];
}

/**
 * The declared role names of a definition: its agent roster entries. Decider entries (ADR 0066
 * section 2) are not roles. @internal
 */
export function declaredRoleNames(definition: { readonly roster?: object }): string[] {
  return Object.entries(definition.roster ?? {}).flatMap(([name, entry]: [string, unknown]) =>
    typeof entry === 'object' && entry !== null && Object.hasOwn(entry, 'decider') ? [] : [name],
  );
}

/**
 * Whether the launch-grant and delegation layer is on (ADR 0063 §5). `requireGrants` is the
 * caller's effective setting; without one, the definition's own field decides.
 */
interface GrantLayer {
  readonly requireGrants?: boolean;
}

/**
 * The default role and the declared roles at write access or above: the roles that must be granted
 * before the body runs when the grant layer is on. @internal
 */
export function elevatedRoleNames(
  manifest: Pick<CapabilityManifest, 'defaultProfile' | 'profiles'>,
  definition: Pick<CapabilityDeclaration, 'roster'>,
): string[] {
  return [...new Set([manifest.defaultProfile, ...declaredRoleNames(definition)])].filter(
    (name) => {
      const role = Object.hasOwn(manifest.profiles, name) ? manifest.profiles[name] : undefined;
      return role !== undefined && rank[role.access] >= rank.write;
    },
  );
}

/**
 * Resolve live capabilities, retaining private environment values only for execution.
 * `requiredGrants` lists the elevated roles only when the grant layer is on (`layer.requireGrants`,
 * defaulting to the definition's own `requireGrants`), and is empty otherwise. @internal
 */
export function resolveCapabilities(
  definition: CapabilityDeclaration,
  layer: GrantLayer = {},
): CapabilityManifest {
  // checkedDefinition refuses these first; a direct caller gets the same refusal (#726).
  if (setsOwnKey(definition, 'profiles'))
    throw removedProfileSurface('profiles', definition.name ?? '<unnamed>');
  if (setsOwnKey(definition.defaults, 'profile'))
    throw removedProfileSurface('defaults.profile', definition.name ?? '<unnamed>');
  rejectRenamedEffort('defaults.codex', codexBlock(definition.defaults));
  rejectCodexRoots('defaults.codex', codexBlock(definition.defaults));
  rejectClaudeRoots('defaults.claude', claudeBlock(definition.defaults));
  // Roster entries are the declared roles, each pinned to one harness (#579, #726).
  const compiled = compileRoster(definition);
  for (const [name, profile] of Object.entries(compiled.profiles))
    rejectRenamedEffort(`Roster entry ${name}`, codexBlock(profile));
  const config = z
    .strictObject({
      defaults: layerSchema.optional(),
      roster: z.record(nameSchema, layerSchema).optional(),
      strictProfiles: z.boolean().optional(),
    })
    .parse(
      jsonValue({
        ...(definition.defaults === undefined ? {} : { defaults: definition.defaults }),
        ...(definition.roster === undefined ? {} : { roster: compiled.profiles }),
        ...(definition.strictProfiles === undefined
          ? {}
          : { strictProfiles: definition.strictProfiles }),
      }),
    ) as {
    defaults?: AgentDefaults;
    roster?: Record<string, RoleLayer>;
    strictProfiles?: boolean;
  };
  const declared: Record<string, RoleLayer> = config.roster ?? {};
  const registrations = new Map((definition.harnesses ?? []).map((item) => [item.name, item]));
  for (const name of Object.keys(declared))
    if (reservedRoleNames.includes(name)) throw new Error(`Reserved role name: ${name}.`);
  const profiles: Record<string, ResolvedRole> = Object.create(null) as Record<
    string,
    ResolvedRole
  >;
  // Each role is the text baseline, then the workflow defaults, then a roster entry's own layer.
  const base = merge(textBaseline, { ...config.defaults });
  for (const name of ['text', ...Object.keys(declared)]) {
    const layer = name === 'text' ? undefined : declared[name];
    const combined = layer === undefined ? base : merge(base, layer);
    // `defaults.access` asserts the text role's access; roster entries cannot set `access`.
    const assertion = layer === undefined ? combined.access : undefined;
    const data = { ...combined };
    delete data.access;
    const pin = Object.hasOwn(compiled.pins, name) ? compiled.pins[name] : undefined;
    // A roster entry runs only on its pinned harness, so its other blocks stay at the text
    // baseline: `defaults` cannot lend it authority on a harness it cannot run on, which a grant
    // pin or a child delegation ceiling would otherwise carry.
    if (pin !== undefined) {
      if (pin !== 'claude') data.claude = { tools: [] };
      if (pin !== 'codex') data.codex = { sandbox: 'read-only' };
      if (pin !== 'agy') data.agy = agyBaseline();
      const own =
        pin === 'claude' || pin === 'codex' || pin === 'agy' ? undefined : data.harnesses?.[pin];
      if (own === undefined) delete data.harnesses;
      else data.harnesses = { [pin]: own };
    }
    data.claude = resolveIsolation(data.claude ?? {});
    data.codex = resolveIsolation(data.codex ?? {});
    data.agy = resolveIsolation(data.agy ?? {});
    const tools = data.claude.tools ?? [];
    const allowedTools = data.claude.allowedTools ?? tools;
    checkAllowedTools(tools, allowedTools);
    const claudeAccess = controlAccess('claude', { ...data.claude, tools });
    const sandbox = data.codex.sandbox ?? 'read-only';
    const codexAccess = controlAccess('codex', { ...data.codex, sandbox });
    const mode = data.agy.mode ?? 'default';
    const toolPermission = data.agy.toolPermission ?? 'strict';
    const agyResolved: NonNullable<ResolvedRole['agy']> = { ...data.agy, mode, toolPermission };
    const agyAccess = controlAccess('agy', agyResolved);
    validateAgentOptions('claude', { ...data.claude, tools, allowedTools, prompt: '' });
    validateAgentOptions('codex', { ...data.codex, sandbox, prompt: '' });
    validateAgentOptions('agy', { ...agyResolved, prompt: '' });
    let access = rank[claudeAccess] > rank[codexAccess] ? claudeAccess : codexAccess;
    if (rank[agyAccess] > rank[access]) access = agyAccess;
    for (const registered of Object.keys(data.harnesses ?? {}))
      if (!registrations.has(registered))
        throw new Error(`Role ${name} configures undeclared harness ${registered}.`);
    const harnesses: Record<string, Record<string, JsonValue>> = {};
    const harnessAccess: Record<string, AccessClass> = {};
    const harnessCapabilities: Record<string, Record<string, JsonValue>> = {};
    for (const [registered, declaration] of registrations) {
      const supplied = data.harnesses?.[registered] ?? {};
      for (const field of profileForbiddenHarnessOptions)
        if (Object.hasOwn(supplied, field))
          throw new Error(
            `Role ${name} cannot set harness ${registered}.${field}; use the entry's limits or call options.`,
          );
      if (!(declaration.options instanceof z.ZodObject))
        throw new Error(`Harness ${registered} options must be a Zod object schema.`);
      harnesses[registered] = partialOptions(declaration.options).parse(supplied) as Record<
        string,
        JsonValue
      >;
      const contract = registeredCapabilities(declaration, {
        ...harnesses[registered],
        prompt: '',
      });
      harnessAccess[registered] = contract.access;
      harnessCapabilities[registered] = contract.controls;
      if (rank[contract.access] > rank[access]) access = contract.access;
    }
    // A roster entry's access is its pinned harness's alone, not the cross-harness maximum.
    if (pin !== undefined)
      access =
        pin === 'claude'
          ? claudeAccess
          : pin === 'codex'
            ? codexAccess
            : pin === 'agy'
              ? agyAccess
              : (harnessAccess[pin] ?? 'exec');
    if (assertion !== undefined && assertion !== access)
      throw new Error(
        `Role ${name} declares access ${assertion}, but its tools/sandbox infer ${access}.`,
      );
    profiles[name] = {
      ...data,
      ...(pin === undefined ? {} : { harness: pin }),
      name,
      access,
      claudeAccess,
      codexAccess,
      agyAccess,
      ...(registrations.size ? { harnesses, harnessAccess, harnessCapabilities } : {}),
      // The text baseline (no Claude tools, Codex read-only, Antigravity all-denied) answers from
      // the prompt; Codex read-only still has a shell, so plain access would make every text call
      // expect tools. A roster entry looks at its pinned harness only.
      expectsToolUse:
        data.expectsToolUse ??
        (pin === undefined
          ? claudeAccess !== 'none' || codexAccess !== 'read' || agyAccess !== 'none'
          : pin === 'claude'
            ? claudeAccess !== 'none'
            : pin === 'codex'
              ? codexAccess !== 'read'
              : pin === 'agy'
                ? agyAccess !== 'none'
                : access !== 'none'),
      onPermissionDenied: data.onPermissionDenied ?? 'warn',
      environment: {
        claude: environmentSummary(data.claude.env),
        codex: environmentSummary(data.codex.env),
        agy: environmentSummary(data.agy.env),
      },
      claude: { ...data.claude, tools: [...tools], allowedTools: [...allowedTools] },
      codex: { ...data.codex, sandbox },
      agy: agyResolved,
    };
  }
  // The default role is always the text baseline (#726).
  const defaultProfile = 'text';
  const defaults = profiles[defaultProfile];
  if (!defaults) throw new Error('Unreachable: the text role always resolves.');
  const requireGrants = layer.requireGrants ?? definition.requireGrants === true;
  return {
    strictProfiles: config.strictProfiles ?? false,
    defaultProfile,
    defaults,
    profiles,
    requiredGrants: requireGrants ? elevatedRoleNames({ defaultProfile, profiles }, config) : [],
  };
}

/**
 * Validate capability declarations and expose the public manifest: environment, settings, MCP
 * servers, subagents, system prompts, Codex config and registered harness `sensitiveOptions` appear
 * as names and digests only. `requiredGrants` is empty unless the grant layer is on
 * (`layer.requireGrants`, defaulting to the definition's own `requireGrants`). @internal
 */
export function capabilityManifest(
  definition: {
    readonly name?: string;
    readonly defaults?: AgentDefaults;
    readonly roster?: object;
    readonly strictProfiles?: boolean;
    readonly requireGrants?: boolean;
    readonly harnesses?: readonly HarnessDeclaration[];
  },
  layer: { readonly requireGrants?: boolean } = {},
): CapabilityManifest {
  return publicCapabilityManifest(resolveCapabilities(definition, layer), definition.harnesses);
}

/** Validate launch rules and reject misspelled names before effects. @internal */
export function validateProfileOverrides(
  value: unknown,
  manifest: CapabilityManifest,
): ProfileOverride[] {
  const rules = z.array(profileOverrideSchema).parse(jsonValue(value));
  for (const rule of rules)
    if (rule.profile !== '*' && !Object.hasOwn(manifest.profiles, rule.profile))
      throw new Error(`Unknown override profile: ${rule.profile}.`);
  return rules as ProfileOverride[];
}

/** Parse a single CLI name.limit=value rule; no semantic overrides. @internal */
export function parseProfileOverride(value: string): ProfileOverride {
  const match =
    /^(\*|[a-zA-Z][a-zA-Z0-9_-]{0,63})\.(timeoutMs|idleTimeoutMs|maxTurns|maxBudgetUsd)=((?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)$/u.exec(
      value,
    );
  if (!match?.[1] || !match[2] || !match[3])
    throw new Error(
      'Invalid --profile; use name.maxTurns=50, name.maxBudgetUsd=3, *.timeoutMs=1800000, or name.idleTimeoutMs=120000.',
    );
  return profileOverrideSchema.parse({
    profile: match[1],
    [match[2]]: Number(match[3]),
  }) as ProfileOverride;
}

/** Whether a role's Antigravity block stays strictly at the text baseline (preserving legacy grant pins). */
function isAgyBaseline(profile: ResolvedRole): boolean {
  if (profile.harness === 'agy') return false;
  const agy = profile.agy;
  if (agy === undefined) return true;
  const keys = Object.keys(agy).filter((key) =>
    builtinCapabilityKeys.agy.some((field) => field === key),
  );
  return (
    keys.every((key) => ['isolation', 'mode', 'toolPermission', 'permissions'].includes(key)) &&
    (agy.isolation === undefined || agy.isolation === 'restricted') &&
    agy.mode === 'default' &&
    agy.toolPermission === 'strict' &&
    agy.permissions?.allow === undefined &&
    agy.permissions?.ask === undefined &&
    JSON.stringify(agy.permissions?.deny ?? []) === JSON.stringify(agyTextDeniedPermissions)
  );
}

/** Pin named grants to exact capabilities across source acceptance/resume. @internal */
export function profileGrantDigest(profile: ResolvedRole): string {
  return digest({
    tools: profile.claude.tools,
    allowedTools: profile.claude.allowedTools,
    sandbox: profile.codex.sandbox,
    // A roster entry's pin is part of what was granted; a role without one keeps its old digest.
    ...(profile.harness === undefined ? {} : { harness: profile.harness }),
    ...capabilityExtras(profile.claude, profile.codex),
    ...(!isAgyBaseline(profile) && profile.agy !== undefined
      ? {
          agy: Object.fromEntries(
            Object.entries(profile.agy).filter(([key]) =>
              builtinCapabilityKeys.agy.some((field) => field === key),
            ),
          ),
        }
      : {}),
    ...(profile.harnessCapabilities
      ? { harnessCapabilities: profile.harnessCapabilities, harnessAccess: profile.harnessAccess }
      : {}),
  });
}

/**
 * Check a profile/harness capability against persisted operator grants. `classOnly` marks a call
 * with call-site capability overrides, whose caller has already dropped named-profile grants: only
 * an access-class grant can admit it, and the error says so. @internal
 */
export function requireGrant(
  profile: ResolvedRole,
  grants: readonly string[],
  pins: Readonly<Record<string, string>>,
  access = profile.access,
  classOnly = false,
): void {
  if (
    rank[access] < rank.write ||
    grants.includes('all') ||
    grants.includes('exec') ||
    (access === 'write' && grants.includes('write')) ||
    (grants.includes(profile.name) && pins[profile.name] === profileGrantDigest(profile))
  )
    return;
  throw new GrantRequiredError(profile.name, access, classOnly);
}

/**
 * Resolve a call's role and semantics. Under `requireGrants` an elevated call needs a grant, and
 * raw capability calls need class grants; otherwise no grant is checked. A roster entry (a role
 * with a `harness` pin) runs only on that harness, and a call's `addDirs` are appended to the
 * entry's own (ADR 0063 §1). @internal
 */
export function resolveProfileCall(
  manifest: CapabilityManifest,
  harness: string,
  call: RoleRequest,
  grants: readonly string[],
  pins: Readonly<Record<string, string>>,
  requireGrants: boolean,
  definition?: HarnessDeclaration,
): { profile: ResolvedRole; options: ClaudeOptions | CodexOptions | AgyOptions } {
  // `profile` is the internal role channel's spelling of a roster entry (#726).
  const name = call.profile ?? manifest.defaultProfile;
  const profile = manifest.profiles[name];
  if (!Object.hasOwn(manifest.profiles, name) || !profile)
    throw new Error(`Unknown role: ${name}.`);
  if (profile.harness !== undefined && profile.harness !== harness)
    throw new Error(
      `Roster entry ${name} is pinned to harness ${profile.harness}; it cannot run on ${harness}.`,
    );
  // A call cannot drop a directory a roster entry declares: its addDirs append (ADR 0063 §1).
  const appended = (declared: unknown): { addDirs?: readonly string[] } =>
    profile.harness !== undefined && call.addDirs !== undefined && Array.isArray(declared)
      ? { addDirs: [...(declared as readonly string[]), ...call.addDirs] }
      : {};
  if (harness !== 'claude' && harness !== 'codex' && harness !== 'agy') {
    if (!definition) throw new Error(`Missing harness definition ${harness}.`);
    const raw = (definition.capabilityKeys ?? []).filter((key) => Object.hasOwn(call, key));
    if (manifest.strictProfiles && raw.length)
      throw new Error(
        `strictProfiles forbids call-site ${raw.join(', ')} for harness ${harness}; declare a roster entry.`,
      );
    const merged = {
      ...profile.harnesses?.[harness],
      ...call,
      ...appended(profile.harnesses?.[harness]?.['addDirs']),
    };
    // Role selection is runtime-only unless the adapter schema explicitly accepts it.
    Reflect.deleteProperty(merged, 'profile');
    // A roster entry's limits are role limits, not block options, so a schema that requires
    // one sees the entry's value here; policy supplies it to the request, and a filled key is
    // dropped after parsing so step identity is unchanged (ADR 0005).
    const shape =
      definition.options instanceof z.ZodObject
        ? (definition.options.shape as Record<string, unknown>)
        : {};
    const filled =
      profile.harness === undefined
        ? []
        : rosterLimitKeys.filter(
            (key) =>
              Object.hasOwn(shape, key) &&
              !Object.hasOwn(merged, key) &&
              profile[key] !== undefined,
          );
    const options = definition.options.parse({
      ...merged,
      ...Object.fromEntries(filled.map((key) => [key, profile[key]])),
    });
    for (const key of filled) Reflect.deleteProperty(options, key);
    const { access } = registeredCapabilities(definition, options);
    if (requireGrants)
      requireGrant(
        profile,
        raw.length ? grants.filter((grant) => !Object.hasOwn(manifest.profiles, grant)) : grants,
        pins,
        access,
        raw.length > 0,
      );
    return { profile, options };
  }
  const raw = builtinCapabilityKeys[harness].filter(
    (key) => Object.hasOwn(call, key) && (key !== 'isolation' || call.isolation === 'inherit'),
  );
  if (manifest.strictProfiles && raw.length)
    throw new Error(`strictProfiles forbids call-site ${raw.join(', ')}; declare a roster entry.`);
  const overrides = isolationParts(call);
  Reflect.deleteProperty(overrides, 'profile');
  const baseBlock =
    harness === 'agy'
      ? (profile.agy ?? { isolation: 'restricted', ...agyBaseline() })
      : profile[harness];
  const resolved = { ...baseBlock, ...overrides, ...appended(baseBlock.addDirs) };
  if (harness === 'claude') {
    const claude = resolved as ClaudeOptions;
    const tools = claude.tools ?? [];
    const allowedTools =
      'tools' in call && !('allowedTools' in call) ? tools : (claude.allowedTools ?? tools);
    checkAllowedTools(tools, allowedTools);
    Object.assign(resolved, { allowedTools });
    const access = controlAccess('claude', { ...claude, tools });
    if (requireGrants)
      requireGrant(
        profile,
        raw.length ? grants.filter((grant) => !Object.hasOwn(manifest.profiles, grant)) : grants,
        pins,
        access,
        raw.length > 0,
      );
  } else if (harness === 'codex') {
    if (requireGrants)
      requireGrant(
        profile,
        raw.length ? grants.filter((grant) => !Object.hasOwn(manifest.profiles, grant)) : grants,
        pins,
        controlAccess('codex', resolved),
        raw.length > 0,
      );
  } else {
    if (requireGrants)
      requireGrant(
        profile,
        raw.length ? grants.filter((grant) => !Object.hasOwn(manifest.profiles, grant)) : grants,
        pins,
        controlAccess('agy', resolved),
        raw.length > 0,
      );
  }
  validateAgentOptions(harness, resolved);
  return { profile, options: resolved };
}

const sha256Pattern = /^[a-f0-9]{64}$/u;
const redactedControlSchema = z.strictObject({
  sha256: z.string().regex(sha256Pattern),
  keys: z.array(z.string()).optional(),
});
const resolvedProfileSchema = z.strictObject({
  ...fields,
  // Set only for roster entries (#579), so records written before them still parse.
  harness: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}$/u)
    .optional(),
  harnessAccess: z.record(z.string(), z.enum(['none', 'read', 'write', 'exec'])).optional(),
  harnessCapabilities: z.record(z.string(), z.record(z.string(), z.json())).optional(),
  name: nameSchema,
  environment: z
    .object({
      claude: environmentSummarySchema,
      codex: environmentSummarySchema,
      agy: environmentSummarySchema.optional(),
    })
    .optional(),
  redacted: z
    .strictObject({
      claude: z
        .strictObject({
          settings: redactedControlSchema.optional(),
          mcpServers: redactedControlSchema.optional(),
          agents: redactedControlSchema.optional(),
          systemPrompt: redactedControlSchema.optional(),
          appendSystemPrompt: redactedControlSchema.optional(),
        })
        .optional(),
      codex: z.strictObject({ config: redactedControlSchema.optional() }).optional(),
      agy: z.strictObject({ settings: redactedControlSchema.optional() }).optional(),
      harnesses: z.record(z.string(), z.record(z.string(), redactedControlSchema)).optional(),
    })
    .optional(),
  access: z.enum(['none', 'read', 'write', 'exec']),
  claudeAccess: z.enum(['none', 'read', 'write', 'exec']),
  codexAccess: z.enum(['read', 'write', 'exec']),
  // Added in revision 22; optional so records written before revision 22 parse unchanged.
  agyAccess: z.enum(['none', 'read', 'write', 'exec']).optional(),
  claude: fields.claude.unwrap().extend({
    tools: z.array(z.string()),
    allowedTools: z.array(z.string()),
    // Rooted call-site directories (#171) were removed in #707, but records written before then may
    // still carry their roots, so the persisted form keeps reading them.
    addDirRoots: z.array(z.string().min(1)).min(1).optional(),
  }),
  // Manifests written before #341 spell Codex effort reasoningEffort; authoring stays strict.
  codex: z.preprocess(
    legacyEffort,
    fields.codex.unwrap().extend({ sandbox: z.enum(['read-only', 'workspace-write']) }),
  ),
  // Added in revision 22; optional so records written before revision 22 parse unchanged.
  agy: fields.agy
    .unwrap()
    .extend({
      mode: z.enum(agyModeValues),
      toolPermission: z.enum(agyToolPermissionValues),
    })
    .optional(),
});
/** Validate persisted manifests as plain declaration data, never executable authority. @internal */
export const capabilityManifestSchema = z.strictObject({
  strictProfiles: z.boolean(),
  defaultProfile: nameSchema,
  defaults: resolvedProfileSchema,
  profiles: z.record(nameSchema, resolvedProfileSchema),
  requiredGrants: z.array(nameSchema),
});

const redactedClaudeControls = [
  'settings',
  'mcpServers',
  'agents',
  'systemPrompt',
  'appendSystemPrompt',
] as const;
const redactedCodexControls = ['config'] as const;
const redactedAgyControls = ['settings'] as const;

/** Move raw free-form controls out of one harness's options into names and digests. */
function redactControls(
  controls: Record<string, unknown>,
  fields: readonly string[],
): Record<string, RedactedControl> {
  const redacted: Record<string, RedactedControl> = {};
  for (const field of fields) {
    if (!Object.hasOwn(controls, field)) continue;
    const value = controls[field];
    Reflect.deleteProperty(controls, field);
    if (value === undefined) continue;
    // An array's indexes are not names, so it gets a digest only.
    redacted[field] =
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? { sha256: digest(value), keys: Object.keys(value).sort() }
        : { sha256: digest(value) };
  }
  return redacted;
}

/** True for exactly `{ sha256: '<64 hex>' }`, the shape a projected registered `env` has. */
function isEnvDigest(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  const sha256 = (value as Record<string, unknown>)['sha256'];
  return (
    keys.length === 1 &&
    keys[0] === 'sha256' &&
    typeof sha256 === 'string' &&
    sha256Pattern.test(sha256)
  );
}

/**
 * Snapshot for checkpoints and CLI diagnostics; live execution retains its private values. Drops
 * environment values (names and a digest stay in `environment`) and moves Claude settings, MCP
 * servers, subagents, system prompts, Codex config, Antigravity settings and each registered
 * harness's declared `sensitiveOptions` into `redacted` as digests with top-level names.
 * `harnesses` are the declarations the manifest was resolved from (the root definition's for a run
 * record); the parameter is required so no caller silently skips their sensitive options. Safe to
 * apply to its own output: every redaction is idempotent. A registered harness's `env` in
 * `harnessCapabilities` becomes `{ sha256 }` once, and a public manifest's digest is kept because
 * the raw `harnesses.<name>.env` copy a live manifest holds is gone; a live env that merely looks
 * like a digest is still digested. Grant pins and step identity use the live manifest.
 * @internal
 */
export function publicCapabilityManifest(
  manifest: CapabilityManifest,
  harnesses: readonly Pick<HarnessDeclaration, 'name' | 'sensitiveOptions'>[] | undefined,
): CapabilityManifest {
  const result = structuredClone(manifest);
  for (const profile of [result.defaults, ...Object.values(result.profiles)]) {
    Reflect.deleteProperty(profile.claude, 'env');
    Reflect.deleteProperty(profile.codex, 'env');
    if (profile.agy !== undefined) Reflect.deleteProperty(profile.agy, 'env');
    const claude = redactControls(profile.claude, redactedClaudeControls);
    const codex = redactControls(profile.codex, redactedCodexControls);
    const agy = profile.agy ? redactControls(profile.agy, redactedAgyControls) : {};
    if (
      Object.keys(claude).length > 0 ||
      Object.keys(codex).length > 0 ||
      Object.keys(agy).length > 0
    )
      Object.assign(profile, {
        redacted: {
          ...profile.redacted,
          ...(Object.keys(claude).length > 0
            ? { claude: { ...profile.redacted?.claude, ...claude } }
            : {}),
          ...(Object.keys(codex).length > 0
            ? { codex: { ...profile.redacted?.codex, ...codex } }
            : {}),
          ...(Object.keys(agy).length > 0 ? { agy: { ...profile.redacted?.agy, ...agy } } : {}),
        },
      });
    for (const { name, sensitiveOptions } of harnesses ?? []) {
      if (!sensitiveOptions?.length) continue;
      // harnessCapabilities holds the capabilityKeys subset of the same profile options, so both
      // copies digest alike; one entry per harness and key, the options copy winning.
      const capabilities = profile.harnessCapabilities?.[name];
      const options = profile.harnesses?.[name];
      const entries = {
        ...(capabilities ? redactControls(capabilities, sensitiveOptions) : {}),
        ...(options ? redactControls(options, sensitiveOptions) : {}),
      };
      if (Object.keys(entries).length > 0)
        Object.assign(profile, {
          redacted: {
            ...profile.redacted,
            harnesses: {
              ...profile.redacted?.harnesses,
              [name]: { ...profile.redacted?.harnesses?.[name], ...entries },
            },
          },
        });
    }
    // Read the raw `harnesses.<name>.env` copy before deleting it: only a live manifest has one, so
    // a digest-shaped value without it is already public and stays; anything else is digested.
    for (const [name, controls] of Object.entries(profile.harnessCapabilities ?? {})) {
      if (!Object.hasOwn(controls, 'env')) continue;
      const rawCopy = Object.hasOwn(profile.harnesses?.[name] ?? {}, 'env');
      if (rawCopy || !isEnvDigest(controls['env']))
        Object.assign(controls, { env: { sha256: digest(controls['env']) } });
    }
    for (const controls of Object.values(profile.harnesses ?? {}))
      Reflect.deleteProperty(controls, 'env');
  }
  return result;
}

/** Reject Codex roots before the schema parse, with the reason instead of an unknown-key error. */
function rejectCodexRoots(where: string, value: unknown): void {
  if (typeof value === 'object' && value !== null && Object.hasOwn(value, 'addDirRoots'))
    throw new Error(
      `${where}.addDirRoots: Codex addDirs are writable roots, so Codex cannot take bounded call-site directories; list them statically in codex.addDirs.`,
    );
}

/** Reject Claude roots before the schema parse, with the reason instead of an unknown-key error. */
function rejectClaudeRoots(where: string, value: unknown): void {
  if (typeof value === 'object' && value !== null && Object.hasOwn(value, 'addDirRoots'))
    throw new Error(
      `${where}.addDirRoots: rooted call-site directories were removed (#707, ADRs 0054 and 0062); list the directories statically in addDirs on a roster entry.`,
    );
}

/** The `claude` block of a profile or defaults value, if it has one. */
function claudeBlock(value: unknown): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, 'claude')
    ? (value as { readonly claude?: unknown }).claude
    : undefined;
}

function capabilityExtras(
  claude: NonNullable<RoleLayer['claude']>,
  codex: NonNullable<RoleLayer['codex']>,
): Record<string, unknown> {
  return Object.fromEntries(
    (
      [
        ['claude', claude],
        ['codex', codex],
      ] as const
    ).flatMap(([harness, controls]) =>
      Object.entries(controls)
        .filter(
          ([key]) =>
            builtinCapabilityKeys[harness].some((field) => field === key) &&
            !['tools', 'allowedTools', 'sandbox'].includes(key),
        )
        .map(([key, value]) => [`${harness}.${key}`, value]),
    ),
  );
}

const agyExecDenies = ['command(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'] as const;
const agyNonExecActions = new Set(['read_file', 'write_file', 'read_url']);

/** Infer Antigravity access conservatively from mode, toolPermission and explicit deny wildcards. */
function agyAccessClass(value: Partial<Omit<AgyOptions, 'effort'>>): AccessClass {
  if (value.mode === 'auto' || value.toolPermission === 'proceed-in-sandbox') return 'exec';
  const deny = new Set(value.permissions?.deny ?? []);
  if (!agyExecDenies.every((rule) => deny.has(rule))) return 'exec';
  for (const rule of [...(value.permissions?.allow ?? []), ...(value.permissions?.ask ?? [])]) {
    const action = rule.slice(0, rule.indexOf('('));
    if (!agyNonExecActions.has(action)) return 'exec';
  }
  if (!deny.has('write_file(*)')) return 'write';
  if (!deny.has('read_file(*)') || !deny.has('read_url(*)') || (value.addDirs?.length ?? 0) > 0)
    return 'read';
  return 'none';
}

/** Classify configuration/escape hatches conservatively without interpreting native plugins. @internal */
export function controlAccess(
  harness: 'claude' | 'codex' | 'agy',
  // Effort never affects access, and the built-in harnesses accept different effort levels.
  value: Partial<Omit<ClaudeOptions & CodexOptions & AgyOptions, 'effort' | 'sandbox'>> & {
    readonly sandbox?: CodexOptions['sandbox'] | AgyOptions['sandbox'];
  },
): AccessClass {
  if (
    value.isolation === 'inherit' ||
    (value.plugins?.length ?? 0) > 0 ||
    value.agent !== undefined ||
    value.agents !== undefined ||
    value.mcpServers !== undefined ||
    value.settings !== undefined ||
    value.harnessProfile !== undefined ||
    value.config !== undefined ||
    (value.extraArgs?.length ?? 0) > 0 ||
    value.env !== undefined ||
    value.networkAccess === true
  )
    return 'exec';
  if (harness === 'codex')
    return value.sandbox === 'workspace-write' || (value.addDirs?.length ?? 0) > 0
      ? 'write'
      : 'read';
  if (harness === 'agy') return agyAccessClass(value as Partial<Omit<AgyOptions, 'effort'>>);
  const tools = toolAccess(value.tools ?? []);
  if (tools === 'none' && (value.addDirs?.length ?? 0) > 0) return 'read';
  return tools;
}

/** Field-wise partial view; object-level refinements apply only to a complete merged call. */
function partialOptions(options: z.ZodObject): z.ZodObject {
  return z.strictObject(options.shape).partial();
}

/** Conservatively classify package-defined capabilities, without applying adapter defaults. @internal */
export function registeredCapabilities(
  definition: HarnessDeclaration,
  options: unknown,
): { access: AccessClass; controls: Record<string, JsonValue> } {
  const parsed =
    definition.options instanceof z.ZodObject
      ? partialOptions(definition.options).safeParse(options)
      : definition.options.safeParse(options);
  const access =
    parsed.success && definition.access ? definition.access(parsed.data as never) : 'exec';
  if (!Object.hasOwn(rank, access))
    throw new Error(`Harness ${definition.name} returned an invalid access class.`);
  const value = options as Record<string, unknown>;
  const controls = Object.fromEntries(
    (definition.capabilityKeys ?? [])
      .filter((key) => Object.hasOwn(value, key))
      .map((key) => [key, jsonValue(value[key])]),
  );
  return { access, controls };
}
