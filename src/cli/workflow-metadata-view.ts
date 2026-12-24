import type { WorkflowDescription } from '../workflow/runtime/child-model.js';
import { accessIncludes } from '../workflow/runtime/access-class.js';
import { digest } from '../workflow/runtime/json.js';
import type { CapabilityManifest, ResolvedRole } from '../workflow/runtime/profiles-model.js';

type HarnessMetadataView = Omit<WorkflowDescription['harnesses'][number], 'options'>;

/** Workflow metadata without harness option schemas at any depth of the child tree. @internal */
export type WorkflowMetadataView<T extends WorkflowDescription> = Omit<
  T,
  'harnesses' | 'children'
> & {
  readonly harnesses: readonly HarnessMetadataView[];
  readonly children: readonly WorkflowMetadataView<WorkflowDescription>[];
};

/** The harness projection both views share: every declared fact except the option JSON Schema. */
function harnessViews(harnesses: WorkflowDescription['harnesses']): HarnessMetadataView[] {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Naming `options` is what omits it from the rest.
  return harnesses.map(({ options, ...view }) => view);
}

/**
 * Print-time view of workflow metadata: drops each harness's option JSON Schema, at every depth of
 * the child tree, and keeps everything else, in the input's field order. The input, and the
 * registry cache it came from, is not modified. @internal
 */
export function withoutHarnessOptions<T extends WorkflowDescription>(
  value: T,
): WorkflowMetadataView<T> {
  return {
    ...value,
    harnesses: harnessViews(value.harnesses),
    children: value.children.map((child) => withoutHarnessOptions(child)),
  };
}

type EnvironmentPair = NonNullable<ResolvedRole['environment']>;

/** One role in the compact capability view: only the environments that differ. @internal */
export type CompactResolvedRole = Omit<ResolvedRole, 'environment'> & {
  readonly environment?: Partial<EnvironmentPair>;
};

/**
 * Capability manifest with each fact stated once: no `defaults` (read
 * `profiles[defaultProfile]`), and a shared `environment` that each role overrides only for the
 * harnesses that differ (`role.environment?.[h] ?? capabilities.environment[h]`). @internal
 */
export type CompactCapabilityManifest = Omit<CapabilityManifest, 'defaults' | 'profiles'> & {
  readonly defaults?: ResolvedRole;
  readonly environment?: EnvironmentPair;
  readonly profiles: Readonly<Record<string, CompactResolvedRole>>;
};

/** Workflow metadata as printed by `validate --json` and `list-defs --json`. @internal */
export type CompactWorkflowMetadataView = Omit<
  WorkflowMetadataView<WorkflowDescription>,
  'capabilities' | 'children' | 'entrypoint'
> & {
  readonly capabilities: CompactCapabilityManifest;
  readonly children: readonly CompactWorkflowMetadataView[];
  /** Absent on the root when it equals the document's own entrypoint. */
  readonly entrypoint?: string | null;
};

const ENVIRONMENT_HARNESSES = ['claude', 'codex'] as const;

/**
 * Print-time view of a capability manifest that states each fact once. Removes `defaults` (the
 * default role is named by `defaultProfile`), hoists the default role's environment into
 * `environment`, and keeps a role's `environment` only for harnesses whose summary differs.
 * The input is not modified; a manifest without a matching default role or environment is
 * returned structurally unchanged. @internal
 */
export function compactCapabilityManifest(manifest: CapabilityManifest): CompactCapabilityManifest {
  const { defaults, profiles, ...rest } = manifest;
  const baseline = profiles[manifest.defaultProfile]?.environment;
  if (!(manifest.defaultProfile in profiles)) return { ...rest, defaults, profiles };
  if (baseline === undefined) return { ...rest, profiles };
  const compacted = Object.fromEntries(
    Object.entries(profiles).map(([name, profile]) => {
      const { environment, ...others } = profile;
      if (environment === undefined) return [name, others];
      const differing = Object.fromEntries(
        ENVIRONMENT_HARNESSES.filter(
          (harness) => digest(environment[harness]) !== digest(baseline[harness]),
        ).map((harness) => [harness, environment[harness]]),
      ) as Partial<EnvironmentPair>;
      return [
        name,
        Object.keys(differing).length === 0 ? others : { ...others, environment: differing },
      ];
    }),
  ) as Record<string, CompactResolvedRole>;
  return { ...rest, environment: baseline, profiles: compacted };
}

/**
 * Print-time view for `validate --json` and `list-defs --json`: at every depth of the child tree,
 * no harness option JSON Schemas and a {@link compactCapabilityManifest}, in the input's field
 * order. The root `entrypoint` is omitted when it equals `entrypoint`, the document's own copy;
 * child nodes keep theirs. Nothing is modified in place. @internal
 */
export function compactWorkflowMetadata(
  value: WorkflowDescription,
  entrypoint: string | null,
): CompactWorkflowMetadataView {
  const node = compactNode(value);
  const { entrypoint: own, ...withoutEntrypoint } = node;
  return own === entrypoint ? withoutEntrypoint : node;
}

/** One node and, through its children, each descendant: every node is projected exactly once. */
function compactNode(value: WorkflowDescription): CompactWorkflowMetadataView {
  return {
    ...value,
    harnesses: harnessViews(value.harnesses),
    capabilities: compactCapabilityManifest(value.capabilities),
    children: value.children.map((child) => compactNode(child)),
  };
}

/**
 * One line per workflow of the tree that has roles that can contact any host, for the human output
 * of `workflow validate`: roles with `+network` access and, since a shell can open a connection,
 * roles with `exec` access. @internal
 */
export function networkAccessLines(value: WorkflowDescription): string[] {
  const lines = new Set<string>();
  const visit = (node: WorkflowDescription): void => {
    const roles = Object.entries(node.capabilities.profiles)
      .filter(([, role]) => accessIncludes(role.access, 'read+network'))
      .map(([name, role]) => `${name} (${role.access})`);
    if (roles.length > 0) lines.add(`Can contact any host in ${node.name}: ${roles.join(', ')}.`);
    node.children.forEach(visit);
  };
  visit(value);
  return [...lines];
}
