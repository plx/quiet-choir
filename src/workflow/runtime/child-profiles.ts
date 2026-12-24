import type { HarnessDeclaration } from './harness-model.js';
import type { ChildOptions, WorkflowDeclaration } from './child-model.js';
import type { ExecutionPolicy } from './model.js';
import type {
  AccessClass,
  CapabilityManifest,
  ProfileLimits,
  ProfileOverride,
  ResolvedRole,
  RoleLayer,
  RoleRequest,
} from './profiles-model.js';
import { ConfigurationError } from './configuration-error.js';
import { digest } from './json.js';
import { roleLimitKeys } from './registered-option-keys.js';
import { compileRoster } from './roster.js';
import {
  accessIncludes,
  isElevated,
  isRunWideGrant,
  runWideGrantsCover,
  runWideGrantsFor,
} from './access-class.js';
import {
  controlAccess,
  declaredRoleNames,
  profileGrantDigest,
  requireGrant,
  resolveCapabilities,
  registeredCapabilities,
} from './profiles.js';

/** A live child capability boundary; private environment values never enter frame records. @internal */
export interface ChildCapabilities {
  readonly manifest: CapabilityManifest;
  readonly grants: readonly string[];
  readonly pins: Readonly<Record<string, string>>;
  readonly overrides: readonly ProfileOverride[];
  readonly check: (
    name: string,
    harness: string,
    call: RoleRequest,
    definition?: HarnessDeclaration,
  ) => void;
  readonly limits: <T extends ExecutionPolicy>(name: string, policy: T) => T;
}

/** Clamp resource limit fields to a ceiling, keeping an undefined ceiling field unconstrained. */
function clampLimits<T extends ProfileLimits>(values: T, ceiling: ProfileLimits): T {
  const result = { ...values };
  for (const field of roleLimitKeys)
    if (ceiling[field] !== undefined)
      Object.assign(result, {
        [field]: Math.min(result[field] ?? ceiling[field], ceiling[field]),
      });
  return result;
}

function narrows(rule: string, parent: string): boolean {
  return (
    rule === parent ||
    (!parent.includes('(') && rule.startsWith(`${parent}(`) && rule.endsWith(')'))
  );
}

const webSearchRank = { disabled: 0, cached: 1, live: 2 } as const;

/**
 * How far a Codex role's web search reaches. An unset mode is Codex's own default: cached under
 * restricted isolation, and whatever the user's configuration says, so at most live, under inherit.
 */
function webSearchReach(codex: ResolvedRole['codex']): number {
  return webSearchRank[codex.webSearch ?? (codex.isolation === 'inherit' ? 'live' : 'cached')];
}

/** The effective denial policy a provider call gets from a role, before call options. */
function denialPolicy(profile: ResolvedRole, provider: 'claude' | 'codex'): 'warn' | 'fail' {
  return (
    (provider === 'claude' ? profile.claude.onPermissionDenied : undefined) ??
    profile.onPermissionDenied ??
    'warn'
  );
}

/** A child's own top-level denial policy, ignoring the resolver's implicit warn default. */
function declaredDenialPolicy(
  definition: WorkflowDeclaration,
  name: string,
): 'warn' | 'fail' | undefined {
  // Roster entries are the declared roles (#579, #726); their own policy sits in the pinned block.
  const roles = compileRoster(definition).profiles;
  const layer: RoleLayer | undefined = Object.hasOwn(roles, name) ? roles[name] : undefined;
  return layer?.onPermissionDenied ?? definition.defaults?.onPermissionDenied;
}

function subset(child: ResolvedRole, parent: ResolvedRole, label: string, advice: string): void {
  const reject = (field: string): never => {
    throw new Error(
      `Child role ${label} exceeds parent role ${parent.name}: ${field}. Delegate a sufficient parent roster entry explicitly.${advice}`,
    );
  };
  // A roster entry runs only on its pinned harness, so another harness's block neither grants it
  // anything nor binds it: its blocks there stay at the text baseline.
  const runs = (harness: string): boolean =>
    child.harness === undefined || child.harness === harness;
  for (const [name, access] of Object.entries(child.harnessAccess ?? {})) {
    if (!runs(name)) continue;
    if (!accessIncludes(parent.harnessAccess?.[name] ?? 'none', access)) reject(`${name}.access`);
    const wanted = child.harnessCapabilities?.[name] ?? {};
    const allowed = parent.harnessCapabilities?.[name] ?? {};
    if (digest(wanted) !== digest(allowed)) reject(`${name}.capabilities`);
  }
  if (!child.claude.tools.every((tool) => parent.claude.tools.includes(tool))) reject('tools');
  if (
    !child.claude.allowedTools.every((rule) =>
      parent.claude.allowedTools.some((allowed) => narrows(rule, allowed)),
    )
  )
    reject('allowedTools');
  if (child.codex.sandbox === 'workspace-write' && parent.codex.sandbox !== 'workspace-write')
    reject('sandbox');
  for (const harness of ['claude', 'codex'] as const) {
    const wanted = child[harness];
    const allowed = parent[harness];
    if (wanted.isolation === 'inherit' && allowed.isolation !== 'inherit')
      reject(`${harness}.isolation`);
    // Literal membership is transitive: each level is checked against its parent's delegated roles.
    if (!(wanted.addDirs ?? []).every((path) => allowed.addDirs?.includes(path)))
      reject(`${harness}.addDirs`);
    // Native configuration is opaque: only exactly delegated escape hatches can cross the boundary.
    for (const field of [
      'plugins',
      'agent',
      'agents',
      'mcpServers',
      'settings',
      'harnessProfile',
      'config',
      'extraArgs',
      'env',
      'networkAccess',
      'permissionMode',
    ] as const) {
      const childValue = (wanted as unknown as Record<string, unknown>)[field];
      const parentValue = (allowed as unknown as Record<string, unknown>)[field];
      if (childValue !== undefined && digest(childValue) !== digest(parentValue ?? null))
        reject(`${harness}.${field}`);
    }
  }
  if (runs('codex') && webSearchReach(child.codex) > webSearchReach(parent.codex))
    reject('codex.webSearch');
  if (
    runs('claude') &&
    !(parent.claude.disallowedTools ?? []).every((rule) =>
      child.claude.disallowedTools?.includes(rule),
    )
  )
    reject('disallowedTools');
  if (
    runs('claude') &&
    parent.claude.strictMcpConfig === true &&
    child.claude.strictMcpConfig !== true
  )
    reject('strictMcpConfig');
  // Failing on reported denials is a parent guarantee; a child may only keep it.
  for (const provider of ['claude', 'codex'] as const)
    if (
      runs(provider) &&
      denialPolicy(parent, provider) === 'fail' &&
      denialPolicy(child, provider) !== 'fail'
    )
      reject('onPermissionDenied');
}

/**
 * Hold a child to a pinned ceiling's harness and access: a roster entry delegates authority on its
 * own harness only, so a child role on another harness, or above the entry's access, is refused.
 */
function pinned(child: ResolvedRole, parent: ResolvedRole, label: string, advice: string): void {
  if (parent.harness === undefined) return;
  const reject = (field: string): never => {
    throw new Error(
      `Child role ${label} exceeds parent role ${parent.name}: ${field}. Delegate a sufficient parent roster entry explicitly.${advice}`,
    );
  };
  if (child.harness !== parent.harness)
    reject(
      `harness (${child.harness ?? 'unpinned'}; the parent role is pinned to ${parent.harness})`,
    );
  if (!accessIncludes(parent.access, child.access)) reject('access');
}

/**
 * Refuse a `profiles` map that names a role the child or its parent does not have, so a renamed
 * entry fails every run and not only the first one under `requireGrants`. Own-key lookups only:
 * a role named toString must not read an Object.prototype member.
 */
function checkMapping(
  child: string,
  mapping: NonNullable<ChildOptions['profiles']>,
  roles: CapabilityManifest['profiles'],
  parentRoles: CapabilityManifest['profiles'],
): void {
  const named = (profiles: CapabilityManifest['profiles']): string =>
    Object.keys(profiles).sort().join(', ');
  for (const [name, parentName = name] of Object.entries(mapping)) {
    if (!Object.hasOwn(roles, name))
      throw new ConfigurationError(
        `Unknown child role mapping: ${name}. Child ${child} has the roles ${named(roles)}.`,
      );
    if (!Object.hasOwn(parentRoles, parentName))
      throw new ConfigurationError(
        `Child ${child} maps role ${name} to ${parentName}, which is not a parent roster entry. The parent has the roles ${named(parentRoles)}.`,
      );
  }
}

/**
 * The parent's override rules as they hold in a child under `requireGrants`, in their order, so a
 * later rule still wins. A `*` rule stays as it is. A rule for a parent role takes the name of each
 * child role that the parent role stands behind. When the child has no role of the rule's own name,
 * the rule also goes on unchanged: a role deeper down may have that name, and a run-wide grant can
 * admit it without a role here (#873).
 */
function childOverrides(
  rules: readonly ProfileOverride[],
  roles: readonly string[],
  parentName: (role: string) => string,
): ProfileOverride[] {
  return rules.flatMap((rule) => {
    if (rule.profile === '*') return [rule];
    const renamed = roles
      .filter((role) => parentName(role) === rule.profile)
      .map((role) => ({ ...rule, profile: role }));
    return roles.includes(rule.profile) ? renamed : [...renamed, rule];
  });
}

/**
 * Resolve declared child needs and, under `requireGrants`, check them against concrete parent roles
 * before child effects. `addDirs` delegate by literal membership in the parent role's; the parent's
 * roles were themselves checked against their parents', so this bounds every descendant that no
 * run-wide grant covers.
 *
 * A run-wide grant (`write`, `network`, `exec`, `all`) holds in every child (#873): a role or call it covers
 * needs no parent role and may exceed one, unless `options.profiles` maps the role. It changes only
 * what is refused. A parent role still supplies limits, model and the like, so adding a grant on a
 * resume does not change the identity of a completed child step.
 *
 * Without `requireGrants` (ADR 0063 §5) the child's roles are its own: no parent role is compared,
 * clamped or granted, and the parent's override rules pass through unchanged. The names in
 * `options.profiles` are checked either way (#783). @internal
 */
export function delegateCapabilities(
  definition: WorkflowDeclaration,
  parent: CapabilityManifest,
  parentGrants: readonly string[],
  parentPins: Readonly<Record<string, string>>,
  parentOverrides: readonly ProfileOverride[],
  options: ChildOptions,
  requireGrants: boolean,
): ChildCapabilities {
  let manifest = resolveCapabilities(definition, { requireGrants });
  const mapping = options.profiles ?? {};
  checkMapping(definition.name, mapping, manifest.profiles, parent.profiles);
  if (!requireGrants)
    return {
      manifest,
      grants: [],
      pins: {},
      overrides: parentOverrides,
      check() {
        // No ceiling to check against: the child's own strictProfiles still governs its calls.
      },
      limits: (_name, policy) => policy,
    };
  const bounds = new Map<string, ResolvedRole | undefined>();
  // Own-key lookups only: roles named toString or valueOf must not read Object.prototype members.
  const mappedTo = (name: string): string | undefined =>
    Object.hasOwn(mapping, name) ? mapping[name] : undefined;
  // Named grants stay with their role in this workflow; only run-wide grants reach the child as is.
  const grants: string[] = parentGrants.filter(isRunWideGrant);
  const pins: Record<string, string> = {};
  const overrides = childOverrides(
    parentOverrides,
    Object.keys(manifest.profiles),
    (name) => mappedTo(name) ?? name,
  );
  // A mapped role is held to its parent role: the map is the caller's own restriction.
  const covered = (name: string, access: AccessClass): boolean =>
    mappedTo(name) === undefined && runWideGrantsCover(access, grants);
  /**
   * The parent role behind a child role, with the parent's limit overrides. A same-named parent
   * role on another harness has nothing to supply, so a covered role takes none from it.
   */
  const parentRole = (name: string): ResolvedRole | undefined => {
    if (bounds.has(name)) return bounds.get(name);
    const parentName = mappedTo(name) ?? name;
    const found = Object.hasOwn(parent.profiles, parentName)
      ? parent.profiles[parentName]
      : undefined;
    const child = Object.hasOwn(manifest.profiles, name) ? manifest.profiles[name] : undefined;
    const foreign =
      found?.harness !== undefined &&
      found.harness !== child?.harness &&
      covered(name, child?.access ?? 'exec');
    const role = found === undefined || foreign ? undefined : { ...found };
    if (role)
      for (const rule of parentOverrides)
        if (rule.profile === '*' || rule.profile === parentName) {
          const values = { ...rule };
          Reflect.deleteProperty(values, 'profile');
          Object.assign(role, values);
        }
    bounds.set(name, role);
    return role;
  };
  // An omitted child policy inherits a failing ceiling instead of the resolver's default warn;
  // an explicit weaker policy is left in place so the subset check refuses it.
  const inheritDenials = (
    name: string,
    role: ResolvedRole,
    ceiling: ResolvedRole,
  ): ResolvedRole => {
    if (declaredDenialPolicy(definition, name) !== undefined) return role;
    return {
      ...role,
      ...(ceiling.onPermissionDenied === 'fail' ? { onPermissionDenied: 'fail' as const } : {}),
      ...(role.claude.onPermissionDenied === undefined &&
      ceiling.claude.onPermissionDenied === 'fail'
        ? { claude: { ...role.claude, onPermissionDenied: 'fail' as const } }
        : {}),
    };
  };
  // An unset web-search mode takes a ceiling's narrower one, so a restriction on the parent role
  // need not be repeated on each child role that can run on Codex.
  const inheritWebSearch = (role: ResolvedRole, ceiling: ResolvedRole): ResolvedRole =>
    (role.harness ?? 'codex') === 'codex' &&
    role.codex.webSearch === undefined &&
    ceiling.codex.webSearch !== undefined &&
    webSearchReach(ceiling.codex) < webSearchReach(role.codex)
      ? { ...role, codex: { ...role.codex, webSearch: ceiling.codex.webSearch } }
      : role;
  const checkProfile = (
    name: string,
    role: ResolvedRole,
    access: AccessClass = role.access,
  ): ResolvedRole => {
    const ceiling = parentRole(name);
    const advice =
      mappedTo(name) === undefined && isElevated(access)
        ? ` A grant of ${access} access for the whole run (${runWideGrantsFor(access)
            .map((grant) => `--grant ${grant}`)
            .join(' ')}) also admits it.`
        : '';
    if (ceiling === undefined) {
      if (covered(name, access)) return role;
      throw new Error(
        `Child ${definition.name} role ${name} has no parent roster entry ${name}; declare one or map the role with options.profiles.${advice}`,
      );
    }
    const inherited = inheritWebSearch(inheritDenials(name, role, ceiling), ceiling);
    if (covered(name, access)) return inherited;
    const label = `${definition.name}.${name}`;
    pinned(inherited, ceiling, label, advice);
    subset(inherited, ceiling, label, advice);
    requireGrant(ceiling, parentGrants, parentPins);
    return inherited;
  };
  for (const name of new Set([manifest.defaultProfile, ...declaredRoleNames(definition)])) {
    const role = manifest.profiles[name];
    if (role) checkProfile(name, role);
  }
  const delegated: Record<string, ResolvedRole> = {};
  for (const [name, declared] of Object.entries(manifest.profiles)) {
    // Remove unavailable roles as well: a grandchild must not inherit phantom authority.
    let role: ResolvedRole;
    try {
      role = checkProfile(name, declared);
    } catch {
      continue;
    }
    const ceiling = parentRole(name);
    if (ceiling === undefined) {
      delegated[name] = role;
      continue;
    }
    // Clamp to the effective ceiling here too: a grandchild otherwise treats the child's larger
    // declared limit as its own ceiling and can exceed the root's cap.
    const clamped = clampLimits(role, ceiling);
    // A registered harness block without a model takes the ceiling's. The authored copy takes the
    // ceiling's authored model, so the child's own parse applies a model transform once.
    const harnesses = { ...clamped.harnesses };
    const harnessInputs = { ...clamped.harnessInputs };
    for (const [harness, controls] of Object.entries(harnesses)) {
      const model = ceiling.harnesses?.[harness]?.['model'];
      if (controls['model'] !== undefined || typeof model !== 'string') continue;
      harnesses[harness] = { ...controls, model };
      harnessInputs[harness] = {
        ...harnessInputs[harness],
        model: ceiling.harnessInputs?.[harness]?.['model'] ?? model,
      };
    }
    const inherited: ResolvedRole = {
      ...clamped,
      ...(clamped.harnesses === undefined ? {} : { harnesses, harnessInputs }),
      claude: {
        ...clamped.claude,
        ...(role.claude.model === undefined && ceiling.claude.model !== undefined
          ? { model: ceiling.claude.model }
          : {}),
        ...(role.claude.effort === undefined && ceiling.claude.effort !== undefined
          ? { effort: ceiling.claude.effort }
          : {}),
      },
      codex: {
        ...clamped.codex,
        ...(role.codex.model === undefined && ceiling.codex.model !== undefined
          ? { model: ceiling.codex.model }
          : {}),
        ...(role.codex.effort === undefined && ceiling.codex.effort !== undefined
          ? { effort: ceiling.codex.effort }
          : {}),
      },
    };
    delegated[name] = inherited;
    if (covered(name, role.access)) continue;
    grants.push(name);
    pins[name] = profileGrantDigest(inherited);
  }
  manifest = {
    ...manifest,
    profiles: delegated,
    defaults: delegated[manifest.defaultProfile] ?? manifest.defaults,
  };
  return {
    manifest,
    grants,
    pins,
    overrides,
    check(name, harness, call, definition) {
      const role = manifest.profiles[name];
      if (!role) throw new Error(`Unknown child role ${name}.`);
      if (harness === 'claude' || harness === 'codex') {
        checkProfile(
          name,
          { ...role, [harness]: { ...role[harness], ...call } },
          controlAccess(harness, call),
        );
      } else {
        if (!definition) throw new Error(`Missing harness definition ${harness}.`);
        const { access, controls } = registeredCapabilities(definition, { ...call });
        checkProfile(
          name,
          {
            ...role,
            harnessAccess: { ...role.harnessAccess, [harness]: access },
            harnessCapabilities: { ...role.harnessCapabilities, [harness]: controls },
          },
          access,
        );
      }
    },
    limits(name, policy) {
      const ceiling = parentRole(name);
      return ceiling === undefined ? policy : clampLimits(policy, ceiling);
    },
  };
}
