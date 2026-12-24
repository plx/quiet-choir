import { expect, it } from 'vitest';
import {
  compactCapabilityManifest,
  compactWorkflowMetadata,
  networkAccessLines,
  withoutHarnessOptions,
  type CompactWorkflowMetadataView,
} from '../src/cli/workflow-metadata-view.js';
import { defineRoster, defineWorkflow, z, type WorkflowDeclaration } from '../src/index.js';
import type { WorkflowDescription } from '../src/workflow/runtime/child-model.js';
import { describeWorkflow } from '../src/workflow/runtime/definition.js';

const harness = (name: string) => ({
  name,
  revision: 1,
  options: { type: 'object', properties: { model: { type: 'string' } } },
  capabilities: { structuredOutput: true, tools: true },
  factory: true,
  probe: false,
});

function description(name: string, children: WorkflowDescription[] = []): WorkflowDescription {
  return {
    harnesses: [harness('claude'), harness('codex')],
    name,
    version: '1',
    description: `about ${name}`,
    whenToUse: null,
    phases: [],
    inputSchema: { type: 'object' },
    outputSchema: { type: 'string' },
    capabilities: {},
    deciders: {},
    prompts: [],
    children,
    recursive: false,
    entrypoint: `/work/${name}.workflow.ts`,
  } as unknown as WorkflowDescription;
}

function optionKeys(value: unknown, path = ''): string[] {
  if (Array.isArray(value))
    return value.flatMap((item, i) => optionKeys(item, `${path}[${String(i)}]`));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === 'harnesses' && Array.isArray(item)
      ? item
          .flatMap((entry: object, i) =>
            'options' in entry ? [`${path}.harnesses[${String(i)}].options`] : [],
          )
          .concat(optionKeys(item, `${path}.harnesses`))
      : optionKeys(item, `${path}.${key}`),
  );
}

it('drops harness option schemas at every child depth and keeps everything else', () => {
  const tree = {
    ...description('root', [description('child', [description('grandchild')])]),
    fingerprint: 'abc',
    identity: { name: 'root' },
  };
  const before = structuredClone(tree);
  expect(optionKeys(tree).length).toBe(6);
  const view = withoutHarnessOptions(tree);
  expect(optionKeys(view)).toEqual([]);
  expect(view.harnesses.map((entry) => entry.name)).toEqual(['claude', 'codex']);
  expect(view.harnesses[0]).toEqual({
    name: 'claude',
    revision: 1,
    capabilities: { structuredOutput: true, tools: true },
    factory: true,
    probe: false,
  });
  expect(view.children[0]?.children[0]).toMatchObject({
    name: 'grandchild',
    entrypoint: '/work/grandchild.workflow.ts',
    inputSchema: { type: 'object' },
  });
  expect(view).toMatchObject({ fingerprint: 'abc', identity: { name: 'root' }, version: '1' });
  expect(tree).toEqual(before);
});

const base = { version: '1', input: z.object({}), output: z.string() };
const leaf = (name: string, extra: Record<string, unknown> = {}) =>
  defineWorkflow({ ...base, name, ...extra, run: () => Promise.resolve('ok') });

/** Inverse of the compact view: restores every fact the full description states. */
function expand(view: CompactWorkflowMetadataView, entrypoint: string | null): unknown {
  const { capabilities, children, ...rest } = view;
  const { environment: shared, ...manifest } = capabilities;
  const full = Object.fromEntries(
    Object.entries(manifest.profiles).map(([name, profile]) => {
      const merged = shared
        ? {
            claude: profile.environment?.claude ?? shared.claude,
            codex: profile.environment?.codex ?? shared.codex,
          }
        : profile.environment;
      return [name, merged ? { ...profile, environment: merged } : profile];
    }),
  );
  const restored = {
    ...manifest,
    profiles: full,
    defaults: manifest.defaults ?? full[manifest.defaultProfile],
  };
  return {
    ...rest,
    entrypoint: 'entrypoint' in view ? view.entrypoint : entrypoint,
    capabilities: restored,
    children: children.map((child) => expand(child, child.entrypoint ?? null)),
  };
}

it('drops defaults and per-role environments for a default-only workflow', () => {
  const full = describeWorkflow(leaf('plain'), '/work/plain.workflow.ts');
  const view = compactWorkflowMetadata(full, '/work/plain.workflow.ts');
  expect(view.capabilities).not.toHaveProperty('defaults');
  expect(view.capabilities.environment).toEqual(
    full.capabilities.profiles[full.capabilities.defaultProfile]?.environment,
  );
  for (const role of Object.values(view.capabilities.profiles))
    expect(role).not.toHaveProperty('environment');
  // The removed workflow.profiles list (#726) is not printed.
  expect(view).not.toHaveProperty('profiles');
  expect(view).not.toHaveProperty('entrypoint');
});

it('keeps an entry environment only for the harnesses that differ from the default', () => {
  const full = describeWorkflow(
    leaf('envs', {
      defaults: { claude: { env: { set: { SHARED: '1' } } } },
      roster: defineRoster({
        Scout: { harness: 'claude', tools: ['Read'] },
        Vault: { harness: 'claude', tools: ['Read'], env: { set: { PRIVATE: 'x' } } },
      }),
    }),
  );
  const view = compactCapabilityManifest(full.capabilities);
  expect(view.defaultProfile).toBe('text');
  expect(view.environment).toEqual(full.capabilities.profiles['text']?.environment);
  expect(view.profiles['Scout']).not.toHaveProperty('environment');
  expect(view.profiles['Vault']?.environment).toEqual({
    claude: full.capabilities.profiles['Vault']?.environment?.claude,
  });
  expect(view.profiles['Vault']?.environment?.claude?.set).toEqual(['PRIVATE']);
  expect(Object.keys(view.profiles).sort()).toEqual(Object.keys(full.capabilities.profiles).sort());
});

it('round-trips to the full description at every child depth', () => {
  const grandchild = leaf('grandchild', {
    roster: defineRoster({ Deep: { harness: 'codex', env: { set: { D: '1' } } } }),
  });
  const child = leaf('child', {
    defaults: { claude: { env: { set: { C: '1' } } } },
    children: [grandchild],
  });
  const root = leaf('root', {
    roster: defineRoster({ Vault: { harness: 'claude', env: { set: { R: '1' } } } }),
    children: [child],
  });
  const full = describeWorkflow(root, '/work/root.workflow.ts');
  const view = compactWorkflowMetadata(full, '/work/root.workflow.ts');
  expect(expand(view, '/work/root.workflow.ts')).toEqual(withoutHarnessOptions(full));
  expect(view.children[0]?.capabilities).not.toHaveProperty('defaults');
  expect(view.children[0]?.children[0]?.capabilities).not.toHaveProperty('defaults');
  expect(Object.keys(view.children[0]?.children[0]?.capabilities.profiles ?? {})).toEqual([
    'text',
    'Deep',
  ]);
});

it('omits only the root entrypoint that equals the document copy', () => {
  const child = leaf('child');
  const full = describeWorkflow(leaf('root', { children: [child] }), '/work/root.workflow.ts');
  expect(compactWorkflowMetadata(full, '/work/root.workflow.ts')).not.toHaveProperty('entrypoint');
  expect(compactWorkflowMetadata(full, '/elsewhere.workflow.ts').entrypoint).toBe(
    '/work/root.workflow.ts',
  );
  expect(compactWorkflowMetadata(full, null).entrypoint).toBe('/work/root.workflow.ts');
  const view = compactWorkflowMetadata(full, '/work/root.workflow.ts');
  expect(view.children[0]?.entrypoint).toBe(full.children[0]?.entrypoint);
  expect(view.children[0]).toHaveProperty('entrypoint');
});

/** A branching tree: `left` holds a grandchild, `right` declares itself and a childless `deep`. */
function branching(): WorkflowDescription {
  const deep = leaf('deep', {
    roster: defineRoster({ Deep: { harness: 'codex', env: { set: { D: '1' } } } }),
  });
  const left = leaf('left', {
    defaults: { claude: { env: { set: { C: '1' } } } },
    children: [deep],
  });
  const declared: WorkflowDeclaration[] = [];
  const right = leaf('right', { children: declared });
  declared.push(right, deep);
  const full = describeWorkflow(
    leaf('root', {
      roster: defineRoster({ Vault: { harness: 'claude', env: { set: { R: '1' } } } }),
      children: [left, right],
    }),
    '/work/root.workflow.ts',
  );
  // One child shares the document's entrypoint and one has its own; only the root's is ever omitted.
  const [first, second] = full.children;
  if (first === undefined || second === undefined) throw new Error('Expected two children.');
  return {
    ...full,
    children: [
      { ...first, entrypoint: '/work/root.workflow.ts' },
      { ...second, entrypoint: '/work/right.workflow.ts' },
    ],
  };
}

type ViewNode = Omit<CompactWorkflowMetadataView, 'capabilities' | 'children'> & {
  readonly children: readonly ViewNode[];
};

/** Every node of a view with the node it projects, by path; fails when the trees differ in shape. */
function pairs(
  view: ViewNode,
  full: WorkflowDescription,
  path = full.name,
): { path: string; view: ViewNode; full: WorkflowDescription }[] {
  expect(view.children.length, path).toBe(full.children.length);
  return [
    { path, view, full },
    ...full.children.flatMap((child, i) => {
      const projected = view.children[i];
      if (projected === undefined) throw new Error(`${path} lost child ${child.name}.`);
      return pairs(projected, child, `${path}/${child.name}`);
    }),
  ];
}

it.each([
  { view: 'full', entrypoint: null, omits: false },
  { view: 'compact', entrypoint: '/work/root.workflow.ts', omits: true },
  { view: 'compact', entrypoint: '/elsewhere.workflow.ts', omits: false },
  { view: 'compact', entrypoint: null, omits: false },
])(
  'prints every node of a branching tree in its own field order ($view view, document $entrypoint)',
  ({ view, entrypoint, omits }) => {
    const tree = branching();
    // The registry cache serves the same facts in another key order; the view keeps whichever it gets.
    const reordered = Object.fromEntries(Object.entries(tree).reverse()) as typeof tree;
    for (const full of [tree, reordered]) {
      const before = structuredClone(full);
      const nodes = pairs(
        view === 'full' ? withoutHarnessOptions(full) : compactWorkflowMetadata(full, entrypoint),
        full,
      );
      expect(
        nodes.map((node) => [node.path, node.view.recursive, node.view.children.length]),
      ).toEqual([
        ['root', false, 2],
        ['root/left', false, 1],
        ['root/left/deep', false, 0],
        ['root/right', false, 2],
        ['root/right/right', true, 0],
        ['root/right/deep', false, 0],
      ]);
      for (const node of nodes) {
        const omitted = omits && node.full === full;
        expect(Object.keys(node.view), node.path).toEqual(
          Object.keys(node.full).filter((key) => !(omitted && key === 'entrypoint')),
        );
        expect(node.view.entrypoint, node.path).toBe(omitted ? undefined : node.full.entrypoint);
        expect(node.full.harnesses.length, node.path).toBeGreaterThan(0);
        expect(node.view.harnesses.map((entry) => Object.entries(entry))).toEqual(
          node.full.harnesses.map((entry) =>
            Object.entries(entry).filter(([key]) => key !== 'options'),
          ),
        );
      }
      expect(full).toStrictEqual(before);
    }
    expect(expand(compactWorkflowMetadata(tree, entrypoint), entrypoint)).toEqual(
      withoutHarnessOptions(tree),
    );
  },
);

it('projects each node of a nested chain once', () => {
  // Every projection copies the retained harness name, so its reads count projections of the node.
  const projections = Array.from({ length: 8 }, () => 0);
  const chain = (depth: number): WorkflowDescription => {
    const node = describeWorkflow(leaf(`node-${String(depth)}`));
    return {
      ...node,
      harnesses: node.harnesses.slice(0, 1).map((entry) => ({
        ...entry,
        get name() {
          projections[depth] = (projections[depth] ?? 0) + 1;
          return entry.name;
        },
      })),
      children: depth + 1 < projections.length ? [chain(depth + 1)] : [],
    };
  };
  const tree = chain(0);
  for (const project of [
    () => withoutHarnessOptions(tree),
    () => compactWorkflowMetadata(tree, null),
  ]) {
    projections.fill(0);
    project();
    expect(projections).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
  }
});

it('leaves a manifest without a matching default role unchanged and never mutates input', () => {
  const full = describeWorkflow(
    leaf('mut', { roster: defineRoster({ vault: { harness: 'claude' } }) }),
    '/work/mut.workflow.ts',
  );
  const before = structuredClone(full);
  compactWorkflowMetadata(full, '/work/mut.workflow.ts');
  expect(full).toEqual(before);
  const orphan = { ...full.capabilities, defaultProfile: 'absent' };
  const view = compactCapabilityManifest(orphan);
  expect(view.defaults).toBe(orphan.defaults);
  expect(view.profiles).toBe(orphan.profiles);
  expect(view).not.toHaveProperty('environment');
});

it('names the roles of every workflow in the tree that can contact any host (#779)', () => {
  const base = { version: '1', input: z.null(), output: z.null() } as const;
  const web = { harness: 'claude', tools: ['WebFetch'] } as const;
  const child = defineWorkflow({
    ...base,
    name: 'child',
    roster: defineRoster({
      Installer: { harness: 'codex', sandbox: 'workspace-write', networkAccess: true },
      // exec includes the network, so the entry is listed too.
      Shell: { harness: 'claude', tools: ['Bash', 'WebFetch'] },
    }),
    run: () => Promise.resolve(null),
  });
  const parent = defineWorkflow({
    ...base,
    name: 'parent',
    children: [child, { ...child, name: 'again', children: [child] }],
    roster: defineRoster({ Reader: { harness: 'claude', tools: ['WebSearch'] }, Web: web }),
    run: () => Promise.resolve(null),
  });
  expect(networkAccessLines(describeWorkflow(parent))).toEqual([
    'Can contact any host in parent: Web (read+network).',
    'Can contact any host in child: Installer (write+network), Shell (exec).',
    'Can contact any host in again: Installer (write+network), Shell (exec).',
  ]);
});
