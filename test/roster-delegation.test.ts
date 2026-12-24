// Child delegation ceilings on roster entries (ADR 0063 sections 4-5, #705/#709), which replaced
// the profile cases removed with profiles (#726), plus the delegation half of
// harness-registry.test.ts:232. Rooted call-site directories were removed in #707, so no
// addDirRoots case has a roster counterpart; the literal addDirs subset tests below cover entries.
// defineRoster deep-freezes its entries, so a case that changes a definition between runs builds it
// from a factory. A roster call takes only the per-call and both-sides keys (ADR 0063 section 1), so
// a child call's limit is a per-call timeoutMs, and a per-call denial override is refused before
// inference as a key a call cannot set.
import { describe, expect, vi } from 'vitest';
import {
  ConfigurationError,
  defineHarness,
  defineRoster,
  defineWorkflow,
  readRun,
  z,
  type Harness,
  type HarnessAdapter,
  type ResolvedRole,
} from '../src/index.js';
import { describeWorkflow } from '../src/workflow/runtime/definition.js';
import type { WorkflowDeclaration } from '../src/workflow/runtime/child-model.js';
import { delegateCapabilities } from '../src/workflow/runtime/child-profiles.js';
import { profileGrantDigest, resolveCapabilities } from '../src/workflow/runtime/profiles.js';
import type {
  ClaudeOptions,
  CodexOptions,
  ExecutionPolicy,
  JsonValue,
} from '../src/workflow/runtime/model.js';
import { it } from './setup/state-dir.js';

const base = { version: '1', input: z.null(), output: z.null() } as const;

/** A declaration with the given roster, for the delegation unit cases. */
function declaration(
  name: string,
  roster: NonNullable<WorkflowDeclaration['roster']>,
  extra: Partial<WorkflowDeclaration> = {},
): WorkflowDeclaration {
  return {
    name,
    version: '1',
    input: z.null(),
    output: z.null(),
    run: () => Promise.resolve(null),
    roster,
    ...extra,
  };
}

describe('unit delegation ceilings', () => {
  it('clamps a delegated entry to the root ceiling before a grandchild can inherit a laxer one', () => {
    // Root caps the shared Worker entry well below what an intermediate child declares.
    const root = resolveCapabilities({
      roster: defineRoster({
        Worker: {
          harness: 'claude',
          tools: ['Read', 'Edit'],
          maxTurns: 3,
          maxBudgetUsd: 3,
          timeoutMs: 3_000,
        },
      }),
    });
    const rootCeiling = root.profiles['Worker'];
    if (!rootCeiling) throw new Error('root ceiling missing');
    const grants = ['Worker'];
    const pins = { Worker: profileGrantDigest(rootCeiling) };

    // The middle child declares a much larger limit for the same entry name.
    const middle = delegateCapabilities(
      declaration(
        'middle',
        defineRoster({
          Worker: {
            harness: 'claude',
            tools: ['Read', 'Edit'],
            maxTurns: 99,
            maxBudgetUsd: 99,
            timeoutMs: 99_000,
          },
        }),
      ),
      root,
      grants,
      pins,
      [],
      {},
      true,
    );
    // The delegated manifest handed to descendants carries the clamped ceiling, not the child's own.
    expect(middle.manifest.profiles['Worker']).toMatchObject({
      maxTurns: 3,
      maxBudgetUsd: 3,
      timeoutMs: 3_000,
    });

    // A grandchild that asks for the child's laxer limit is still capped at the root's ceiling.
    const grandchild = delegateCapabilities(
      declaration(
        'grandchild',
        defineRoster({ Worker: { harness: 'claude', tools: ['Read', 'Edit'] } }),
      ),
      middle.manifest,
      middle.grants,
      middle.pins,
      middle.overrides,
      {},
      true,
    );
    expect(
      grandchild.limits('Worker', { maxTurns: 99, maxBudgetUsd: 99, timeoutMs: 99_000 }),
    ).toEqual({ maxTurns: 3, maxBudgetUsd: 3, timeoutMs: 3_000 });
  });

  it('clamps a delegated idle deadline to the parent ceiling', () => {
    const root = resolveCapabilities({
      roster: defineRoster({
        Worker: { harness: 'claude', tools: ['Read', 'Grep', 'Glob'], idleTimeoutMs: 1_000 },
      }),
    });
    const ceiling = root.profiles['Worker'];
    if (!ceiling) throw new Error('root ceiling missing');
    const child = delegateCapabilities(
      declaration(
        'child',
        defineRoster({
          Worker: { harness: 'claude', tools: ['Read', 'Grep', 'Glob'], idleTimeoutMs: 99_000 },
        }),
      ),
      root,
      ['Worker'],
      { Worker: profileGrantDigest(ceiling) },
      [],
      {},
      true,
    );
    expect(child.manifest.profiles['Worker']?.idleTimeoutMs).toBe(1_000);
    expect(child.limits('Worker', { idleTimeoutMs: 99_000 }).idleTimeoutMs).toBe(1_000);
    expect(child.limits('Worker', { idleTimeoutMs: 500 }).idleTimeoutMs).toBe(500);
    // An unset child deadline inherits the parent ceiling rather than running without one.
    const unset: ExecutionPolicy = {};
    expect(child.limits('Worker', unset).idleTimeoutMs).toBe(1_000);
  });

  it('keeps a failing parent denial policy for omitted child policies and refuses explicit warn', () => {
    const root = resolveCapabilities({
      defaults: { claude: { onPermissionDenied: 'fail' } },
      roster: defineRoster({
        Scout: {
          harness: 'claude',
          tools: ['Read', 'Grep', 'Glob'],
          onPermissionDenied: 'fail',
        },
      }),
    });
    const pins = Object.fromEntries(
      Object.entries(root.profiles).map(([name, role]) => [name, profileGrantDigest(role)]),
    );
    const scout = { harness: 'claude', tools: ['Read', 'Grep', 'Glob'] } as const;
    const inherited = delegateCapabilities(
      declaration('child', defineRoster({ Scout: scout })),
      root,
      [],
      pins,
      [],
      {},
      true,
    );
    // The entry's policy sits in its pinned Claude block.
    expect(inherited.manifest.profiles['Scout']?.claude.onPermissionDenied).toBe('fail');
    // A Claude-only failing policy passes to omitted built-ins at the Claude level.
    expect(inherited.manifest.profiles['text']?.claude.onPermissionDenied).toBe('fail');
    expect(() => {
      inherited.check('Scout', 'claude', {
        prompt: 'x',
        onPermissionDenied: 'warn',
      } as ClaudeOptions);
    }).toThrow('exceeds parent role Scout: onPermissionDenied');
    expect(() => {
      inherited.check('Scout', 'claude', {
        prompt: 'x',
        onPermissionDenied: 'fail',
      } as ClaudeOptions);
    }).not.toThrow();
    expect(() => {
      inherited.check('text', 'claude', { prompt: 'x' });
    }).not.toThrow();

    expect(() =>
      delegateCapabilities(
        declaration('child', defineRoster({ Scout: { ...scout, onPermissionDenied: 'warn' } })),
        root,
        [],
        pins,
        [],
        {},
        true,
      ),
    ).toThrow('exceeds parent role Scout: onPermissionDenied');
    expect(() =>
      delegateCapabilities(
        declaration('child', defineRoster({}), {
          defaults: { claude: { onPermissionDenied: 'warn' } },
        }),
        root,
        [],
        pins,
        [],
        {},
        true,
      ),
    ).toThrow('exceeds parent role text: onPermissionDenied');
  });

  it('lets a delegated child entry inherit the parent entry Codex effort unless it sets its own', () => {
    const root = resolveCapabilities({
      roster: defineRoster({ Careful: { harness: 'codex', effort: 'minimal' } }),
    });
    const delegated = delegateCapabilities(
      declaration(
        'child',
        defineRoster({
          Author: { harness: 'codex' },
          Tuned: { harness: 'codex', effort: 'high' },
        }),
      ),
      root,
      [],
      {},
      [],
      { profiles: { Author: 'Careful', Tuned: 'Careful' } },
      true,
    );
    expect(delegated.manifest.profiles['Author']?.codex).toMatchObject({ effort: 'minimal' });
    expect(delegated.manifest.profiles['Tuned']?.codex).toMatchObject({ effort: 'high' });
  });

  it('lets a child narrow Codex web search, never widen it, and inherit a narrower mode (#781)', () => {
    type Codex = Readonly<Record<string, JsonValue>>;
    // A named grant leaves the parent role as the child's ceiling; a run-wide one would lift it.
    const delegate = (parent: Codex, child: Codex, runWide: string[] = []) => {
      const root = resolveCapabilities({ roster: { Asker: { harness: 'codex', ...parent } } });
      const asker = root.profiles['Asker'];
      if (!asker) throw new Error('root role missing');
      return delegateCapabilities(
        declaration('child', { Asker: { harness: 'codex', ...child } }),
        root,
        ['Asker', ...runWide],
        { Asker: profileGrantDigest(asker) },
        [],
        {},
        true,
      );
    };
    const mode = (parent: Codex, child: Codex) =>
      delegate(parent, child).manifest.profiles['Asker']?.codex.webSearch;
    const inherit = { isolation: 'inherit' } as const;
    expect(mode({ webSearch: 'live' }, { webSearch: 'cached' })).toBe('cached');
    expect(mode({}, { webSearch: 'cached' })).toBe('cached');
    // An unset child takes a narrower parent mode, and keeps Codex's default otherwise.
    expect(mode({ webSearch: 'disabled' }, {})).toBe('disabled');
    expect(mode({ webSearch: 'cached' }, {})).toBeUndefined();
    expect(mode({ webSearch: 'live' }, {})).toBeUndefined();
    // Under inherit the user's configuration decides an unset mode, so it counts as live.
    expect(mode({ ...inherit, webSearch: 'cached' }, inherit)).toBe('cached');
    expect(mode(inherit, { webSearch: 'live' })).toBe('live');
    const refusal = 'Child role child.Asker exceeds parent role Asker: codex.webSearch.';
    for (const [parent, child] of [
      [{ webSearch: 'disabled' }, { webSearch: 'cached' }],
      [{ ...inherit, webSearch: 'cached' }, { webSearch: 'live' }],
    ] satisfies [Codex, Codex][])
      expect(() => delegate(parent, child)).toThrow(refusal);
    // A run-wide grant lifts the refusal and leaves what an unset child inherits as it was (#873).
    const lifted = delegate({ webSearch: 'disabled' }, { webSearch: 'live' }, ['all']);
    expect(lifted.manifest.profiles['Asker']?.codex.webSearch).toBe('live');
    const kept = delegate({ webSearch: 'disabled' }, {}, ['all']);
    expect(kept.manifest.profiles['Asker']?.codex.webSearch).toBe('disabled');
    const asker = delegate({ webSearch: 'disabled' }, {});
    expect(() => {
      asker.check('Asker', 'codex', { prompt: 'x', webSearch: 'cached' } as CodexOptions);
    }).toThrow(refusal);
    // A Claude entry cannot run on Codex, so the parent's text role does not have to match there.
    const reader = delegateCapabilities(
      declaration('child', { Reader: { harness: 'claude' } }),
      resolveCapabilities({ defaults: { codex: { webSearch: 'disabled' } } }),
      [],
      {},
      [],
      { profiles: { Reader: 'text' } },
      true,
    );
    expect(reader.manifest.profiles['Reader']?.codex).not.toHaveProperty('webSearch');
  });

  // Literal addDirs membership is transitive (#707): a grandchild is checked against its middle
  // parent's delegated entries, which were checked against the root's, so no ancestor recheck is
  // needed. toString checks that role lookups read own keys only.
  it('bounds a grandchild Claude directory by its middle parent entry alone', () => {
    const entry = (addDirs: string[]) => ({ harness: 'claude', tools: ['Read'], addDirs });
    for (const name of ['Reader', 'toString']) {
      const top = resolveCapabilities({ roster: { [name]: entry(['docs', 'notes']) } });
      const topRole = Reflect.get(top.profiles, name) as ResolvedRole | undefined;
      if (!topRole) throw new Error('top role missing');
      const middle = delegateCapabilities(
        declaration('middle', { [name]: entry(['docs']) }),
        top,
        [name],
        { [name]: profileGrantDigest(topRole) },
        [],
        {},
        true,
      );
      const delegateLeaf = (addDirs: string[], role = name) =>
        delegateCapabilities(
          declaration('leaf', { [role]: entry(addDirs) }),
          middle.manifest,
          middle.grants,
          middle.pins,
          middle.overrides,
          role === name ? {} : { profiles: { [role]: name } },
          true,
        );
      // notes is in the root entry but not the middle one, so the leaf cannot regain it, also
      // through a mapped entry name.
      expect(() => delegateLeaf(['notes'])).toThrow(
        `Child role leaf.${name} exceeds parent role ${name}: claude.addDirs.`,
      );
      expect(() => delegateLeaf(['notes'], 'Scan')).toThrow(
        `Child role leaf.Scan exceeds parent role ${name}: claude.addDirs.`,
      );
      const leaf = delegateLeaf(['docs']);
      // A call's directories are checked the same way.
      expect(() => {
        leaf.check(name, 'claude', { prompt: 'x', addDirs: ['docs'] });
      }).not.toThrow();
      expect(() => {
        leaf.check(name, 'claude', { prompt: 'x', addDirs: ['notes'] });
      }).toThrow(`Child role leaf.${name} exceeds parent role ${name}: claude.addDirs.`);
    }
  });

  it('keeps a child its own entries without requireGrants and checks ceilings only with it', () => {
    // A parent with a text-level Scout and an exec Runner that lacks Bash (toolAccess treats MCP
    // tools as exec), so a wider child entry exceeds it by tools.
    const root = resolveCapabilities({
      roster: defineRoster({
        Scout: { harness: 'claude' },
        Runner: { harness: 'claude', tools: ['Read', 'Edit', 'mcp__fixture__update'] },
      }),
    });
    const child = declaration(
      'child',
      defineRoster({
        Builder: { harness: 'claude', tools: ['Read', 'Edit', 'Bash'], maxTurns: 99 },
        Scout: { harness: 'claude', tools: ['Read', 'Grep', 'Glob'] },
      }),
    );
    const overrides = [{ profile: 'Scout', maxTurns: 2 }];
    const own = delegateCapabilities(child, root, [], {}, overrides, {}, false);
    // The child's own resolved manifest, uncompared and unclamped, with no grants or pins.
    expect(own.manifest).toEqual(resolveCapabilities(child, { requireGrants: false }));
    expect(own.manifest.profiles['Builder']).toMatchObject({ access: 'exec', maxTurns: 99 });
    expect(own.manifest.requiredGrants).toEqual([]);
    expect(own.grants).toEqual([]);
    expect(own.pins).toEqual({});
    // The parent's override rules pass through unchanged; operator limits still match by name.
    expect(own.overrides).toBe(overrides);
    expect(() => {
      own.check('Builder', 'claude', {
        prompt: 'x',
        tools: ['Bash'],
        env: { A: 'b' },
      } as ClaudeOptions);
    }).not.toThrow();
    const policy = { maxTurns: 99, timeoutMs: 99_000 };
    expect(own.limits('Builder', policy)).toBe(policy);
    // An options.profiles remap changes nothing, though the Scout ceiling would refuse Builder.
    const remap = { profiles: { Builder: 'Scout' } };
    const remapped = delegateCapabilities(child, root, [], {}, [], remap, false);
    expect(remapped.manifest).toEqual(own.manifest);
    // Its names are checked either way (#783): the child's and the parent's own roles only.
    for (const requireGrants of [false, true]) {
      const map = (profiles: Record<string, string>) => () =>
        delegateCapabilities(child, root, ['all'], {}, [], { profiles }, requireGrants);
      for (const name of ['missing', 'toString'])
        expect(map({ Builder: 'Runner', [name]: 'Scout' })).toThrow(
          new ConfigurationError(
            `Unknown child role mapping: ${name}. Child child has the roles Builder, Scout, text.`,
          ),
        );
      for (const name of ['Runer', 'toString'])
        expect(map({ Scout: 'text', Builder: name })).toThrow(
          new ConfigurationError(
            `Child child maps role Builder to ${name}, which is not a parent roster entry. The parent has the roles Runner, Scout, text.`,
          ),
        );
    }

    // Under requireGrants, the same delegation is refused as before.
    expect(() =>
      delegateCapabilities(child, root, ['all'], {}, [], { profiles: { Builder: 'text' } }, true),
    ).toThrow('Child role child.Builder exceeds parent role text: tools.');
    expect(() =>
      delegateCapabilities(child, root, ['all'], {}, [], { profiles: { Builder: 'Runner' } }, true),
    ).toThrow('Child role child.Builder exceeds parent role Runner: tools.');
    // A parent roster entry is pinned, and the pin check runs before the subset check.
    expect(() =>
      delegateCapabilities(child, root, ['all'], {}, [], { profiles: { Builder: 'Scout' } }, true),
    ).toThrow('Child role child.Builder exceeds parent role Scout: access.');
    const orphan = declaration(
      'child',
      defineRoster({ Orphan: { harness: 'claude', tools: ['Read'] } }),
    );
    expect(() => delegateCapabilities(orphan, root, [], {}, [], {}, true)).toThrow(
      'Child child role Orphan has no parent roster entry Orphan; declare one or map the role with options.profiles.',
    );
    expect(() => delegateCapabilities(orphan, root, [], {}, [], {}, false)).not.toThrow();
  });

  it('renames an override rule along a role map and keeps the order of the rules (#873)', () => {
    const reader = { harness: 'claude', tools: ['Read'], maxTurns: 40 } as const;
    const root = resolveCapabilities({ roster: defineRoster({ Judge: reader, Reader: reader }) });
    const child = delegateCapabilities(
      declaration('child', defineRoster({ Judge: reader, Critic: reader })),
      root,
      [],
      {},
      [
        { profile: 'Reader', maxTurns: 9 },
        { profile: '*', timeoutMs: 5_000 },
        { profile: 'Judge', maxTurns: 7 },
        { profile: 'Reader', maxTurns: 8 },
      ],
      { profiles: { Judge: 'Reader', Critic: 'Reader' } },
      true,
    );
    // The child's Judge stands for the parent's Reader, so the parent's Judge rule ends here. The
    // child has no Reader, so that rule also goes on by its own name, for the child's children.
    expect(child.overrides).toEqual([
      { profile: 'Critic', maxTurns: 9 },
      { profile: 'Judge', maxTurns: 9 },
      { profile: 'Reader', maxTurns: 9 },
      { profile: '*', timeoutMs: 5_000 },
      { profile: 'Critic', maxTurns: 8 },
      { profile: 'Judge', maxTurns: 8 },
      { profile: 'Reader', maxTurns: 8 },
    ]);
    expect(child.limits('Judge', { maxTurns: 40, timeoutMs: 60_000 })).toMatchObject({
      maxTurns: 8,
      timeoutMs: 5_000,
    });
  });
});

/** A fake harness whose requests are recorded; it answers `text` and optional extras. */
function fake(extra: { readonly permissionDenials?: number } = {}) {
  const invoke = vi
    .fn<Harness['invoke']>()
    .mockResolvedValue({ text: 'ok', sessionId: null, ...extra });
  return { invoke, harness: { invoke } };
}

describe('inline child delegation', () => {
  it('maps a child entry to a differently named parent entry, caps its limits and refuses direct or nested escalation', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const writer = defineWorkflow({
      name: 'writer',
      ...base,
      roster: defineRoster({
        Author: { harness: 'claude', tools: ['Read', 'Edit'], maxTurns: 99 },
      }),
      async run(ctx) {
        // A roster call sets no maxTurns, so the entry's own 99 is what the parent clamps; its
        // per-call deadline is the call-site limit the parent clamps too.
        await ctx.roster.Author.text('write', { prompt: 'x', timeoutMs: 99_000 });
        return null;
      },
    });
    // The nested workflow has no Editor of its own, so it cannot map Author onto the root's.
    const nested = defineWorkflow({
      name: 'nested',
      ...base,
      children: [writer],
      async run(ctx) {
        return ctx.workflow('writer', writer, null, { profiles: { Author: 'Editor' } as never });
      },
    });
    const root = defineWorkflow({
      name: 'parent',
      ...base,
      requireGrants: true,
      roster: defineRoster({
        Editor: {
          harness: 'claude',
          tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'],
          maxTurns: 3,
          timeoutMs: 3_000,
          model: 'parent-model',
        },
      }),
      async run(ctx) {
        await expect(ctx.workflow('missing', writer, null)).rejects.toThrow(
          'no parent roster entry Author',
        );
        await ctx.workflow('granted', writer, null, { profiles: { Author: 'Editor' } });
        await expect(ctx.workflow('nested', nested, null)).rejects.toThrow(
          'Child writer maps role Author to Editor, which is not a parent roster entry.',
        );
        return null;
      },
    });
    const run = await runs.run(root, {
      stateDir,
      runId: 'profiles',
      input: null,
      grants: ['Editor'],
      harness,
    });
    expect(run.status).toBe('completed');
    expect(invoke).toHaveBeenCalledTimes(1);
    const request = invoke.mock.calls[0]?.[0];
    expect(request?.harness).toBe('claude');
    expect(request?.options).toMatchObject({ maxTurns: 3 });
    expect(request?.options.model).toBe('parent-model');
    expect(invoke.mock.calls[0]?.[1].policy?.timeoutMs).toBe(3_000);
  });

  // A roster call cannot carry a denial policy (ADR 0063 section 1), so the original's weaker call
  // override is refused before inference as a key the call cannot set; the ceiling's call-time
  // refusal stays covered by the unit case above.
  it('keeps a failing parent denial policy in children and refuses a weaker entry or call', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake({ permissionDenials: 1 });
    const scout = { harness: 'claude', tools: ['Read', 'Grep', 'Glob'] } as const;
    const inheriting = defineWorkflow({
      name: 'inheriting',
      ...base,
      output: z.string(),
      roster: defineRoster({ Scout: scout }),
      async run(ctx) {
        const result = await ctx.roster.Scout.text('look', { prompt: 'x', onError: 'return' });
        return result.ok ? 'accepted' : result.error.kind;
      },
    });
    const weakening = defineWorkflow({
      name: 'weakening',
      ...base,
      roster: defineRoster({ Scout: { ...scout, onPermissionDenied: 'warn' } }),
      async run(ctx) {
        await ctx.roster.Scout.text('look', { prompt: 'x' });
        return null;
      },
    });
    const weakeningCall = defineWorkflow({
      name: 'weakening-call',
      ...base,
      roster: defineRoster({ Scout: scout }),
      async run(ctx) {
        // @ts-expect-error -- the denial policy is bound, never set per call.
        await ctx.roster.Scout.text('look', { prompt: 'x', onPermissionDenied: 'warn' });
        return null;
      },
    });
    const root = defineWorkflow({
      name: 'parent',
      ...base,
      requireGrants: true,
      output: z.string(),
      roster: defineRoster({ Scout: { ...scout, onPermissionDenied: 'fail' } }),
      async run(ctx) {
        await expect(ctx.workflow('weakening', weakening, null)).rejects.toThrow(
          'exceeds parent role Scout: onPermissionDenied',
        );
        await expect(ctx.workflow('weakening-call', weakeningCall, null)).rejects.toThrow(
          'A bound agent call cannot set onPermissionDenied',
        );
        return ctx.workflow('inheriting', inheriting, null);
      },
    });
    const run = await runs.run(root, { stateDir, runId: 'denials', input: null, harness });
    expect(run.output).toBe('permission');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(run.steps['weakening/look']).toBeUndefined();
    expect(run.steps['weakening-call/look']).toBeUndefined();
  });

  it('runs a child entry wider than its parent by default and refuses it under requireGrants', async ({
    stateDir,
    runs,
  }) => {
    const tools: string[][] = [];
    const harness = {
      invoke: (request: { readonly options: object }) => {
        tools.push((request.options as { readonly tools?: string[] }).tools ?? []);
        return Promise.resolve({ text: 'ok', sessionId: null });
      },
    };
    const builder = defineWorkflow({
      name: 'builder',
      ...base,
      roster: defineRoster({ Runner: { harness: 'claude', tools: ['Read', 'Edit', 'Bash'] } }),
      async run(ctx) {
        await ctx.roster.Runner.text('build', { prompt: 'x' });
        // A raw call-site capability is not compared to the parent either.
        await ctx.claude.text('fetch', { prompt: 'y', tools: ['WebFetch'] });
        return null;
      },
    });
    const parent = (requireGrants: boolean) =>
      defineWorkflow({
        name: 'parent',
        ...base,
        requireGrants,
        children: [builder],
        async run(ctx) {
          // Runner exceeds the text role, which matters only under requireGrants.
          return ctx.workflow('builder', builder, null, { profiles: { Runner: 'text' } });
        },
      });
    const run = await runs.run(parent(false), { stateDir, runId: 'open', input: null, harness });
    expect(run.status).toBe('completed');
    expect(tools).toEqual([['Read', 'Edit', 'Bash'], ['WebFetch']]);
    await expect(
      runs.run(parent(true), { stateDir, runId: 'opted', input: null, grants: ['all'], harness }),
    ).rejects.toThrow('Child role builder.Runner exceeds parent role text: tools.');
    const mapped = defineWorkflow({
      name: 'parent',
      ...base,
      requireGrants: true,
      children: [builder],
      defaults: { claude: { tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write'] } },
      async run(ctx) {
        return ctx.workflow('builder', builder, null, { profiles: { Runner: 'text' } });
      },
    });
    // The unpinned text role carries the old edit preset's tools, so the tools-subset check refuses Bash.
    await expect(
      runs.run(mapped, { stateDir, runId: 'mapped', input: null, grants: ['all'], harness }),
    ).rejects.toThrow('Child role builder.Runner exceeds parent role text: tools.');
    // The run-level flag turns the same layer on for a root that does not declare it.
    await expect(
      runs.run(
        { ...mapped, requireGrants: false },
        { stateDir, runId: 'flagged', input: null, grants: ['all'], requireGrants: true, harness },
      ),
    ).rejects.toThrow('Child role builder.Runner exceeds parent role text: tools.');
    expect(tools).toHaveLength(2);
  });

  it('refuses an unknown name in options.profiles before the child starts, in every run (#783)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const kid = defineWorkflow({
      name: 'kid',
      ...base,
      roster: defineRoster({ Judge: { harness: 'claude' } }),
      async run(ctx) {
        await ctx.roster.Judge.text('judge', { prompt: 'x' });
        return null;
      },
    });
    const cases = [
      [{ Judges: 'Reader' }, 'Unknown child role mapping: Judges.'],
      [
        { Judge: 'Reeder' },
        'Child kid maps role Judge to Reeder, which is not a parent roster entry.',
      ],
    ] as const;
    for (const [index, [profiles, message]] of cases.entries())
      for (const onError of ['throw', 'return'] as const) {
        const parent = defineWorkflow({
          name: 'parent',
          ...base,
          children: [kid],
          roster: defineRoster({ Reader: { harness: 'claude' } }),
          async run(ctx) {
            // The types refuse both names, so an untyped caller stands in here.
            await ctx.workflow('kid', kid, null, { profiles: profiles as never, onError });
            return null;
          },
        });
        const runId = `names-${String(index)}-${onError}`;
        const failure: unknown = await runs
          .run(parent, { stateDir, runId, input: null, harness })
          .catch((error: unknown) => error);
        // A setup mistake: it rejects even under onError: 'return', and no frame is recorded.
        expect(failure).toHaveProperty('message', expect.stringContaining(message));
        expect((failure as Error).cause).toBeInstanceOf(ConfigurationError);
        expect((await readRun({ stateDir, runId })).children ?? {}).toEqual({});
      }
    expect(invoke).not.toHaveBeenCalled();
  });

  it('needs no ceiling for an entry a narrower child leaves out, and lets a read-only Codex entry run under text (#784)', async ({
    stateDir,
    runs,
  }) => {
    const judges = defineRoster({
      Judge: { harness: 'claude', tools: ['Read'] },
      CodexJudge: { harness: 'codex' },
    });
    const both = defineWorkflow({
      ...base,
      name: 'both',
      input: z.object({ crossHarness: z.boolean() }),
      roster: judges,
      async run(ctx, { crossHarness }) {
        await ctx.roster.Judge.text('judge', { prompt: 'j' });
        if (crossHarness) await ctx.roster.CodexJudge.text('codex-judge', { prompt: 'j' });
        return null;
      },
    });
    const narrow = defineWorkflow({
      ...base,
      name: 'narrow',
      roster: defineRoster({ Judge: judges.Judge }),
      async run(ctx) {
        await ctx.roster.Judge.text('judge', { prompt: 'j' });
        return null;
      },
    });
    const { invoke, harness } = fake();
    const parent = defineWorkflow({
      ...base,
      name: 'parent',
      requireGrants: true,
      children: [both, narrow],
      roster: defineRoster({ Reader: { harness: 'claude', tools: ['Read'] } }),
      async run(ctx) {
        // The child is refused for the entry this input never reaches.
        await expect(
          ctx.workflow('refused', both, { crossHarness: false }, { profiles: { Judge: 'Reader' } }),
        ).rejects.toThrow('Child both role CodexJudge has no parent roster entry CodexJudge');
        expect(invoke).not.toHaveBeenCalled();
        await ctx.workflow('narrow', narrow, null, { profiles: { Judge: 'Reader' } });
        // The mapping delegates the entry: it does not withhold it.
        await ctx.workflow(
          'mapped',
          both,
          { crossHarness: true },
          { profiles: { Judge: 'Reader', CodexJudge: 'text' } },
        );
        return null;
      },
    });
    const run = await runs.run(parent, { stateDir, runId: 'narrow', input: null, harness });
    expect(run.status).toBe('completed');
    expect(invoke.mock.calls.map(([request]) => request.harness)).toEqual([
      'claude',
      'claude',
      'codex',
    ]);
  });

  it('passes run-wide grants on to children and leaves named grants with their role (#873)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const shell = { harness: 'claude', tools: ['Read', 'Bash'], allowedTools: ['Read'] } as const;
    const lander = defineWorkflow({
      name: 'lander',
      ...base,
      // Mechanic has the name of a parent entry and wider rules; Reviewer has no parent entry.
      roster: defineRoster({
        Reviewer: shell,
        Mechanic: { ...shell, allowedTools: ['Read', 'Bash(git rebase:*)'] },
      }),
      async run(ctx) {
        await ctx.roster.Reviewer.text('review', { prompt: 'x', addDirs: ['state'] });
        await ctx.roster.Mechanic.text('fix', { prompt: 'x', addDirs: ['state'] });
        // A raw call with elevated controls is covered as it is in the root.
        await ctx.claude.text('raw', { prompt: 'x', tools: ['Bash'] });
        return null;
      },
    });
    const ticket = defineWorkflow({
      name: 'ticket',
      ...base,
      children: [lander],
      roster: defineRoster({ Mechanic: shell }),
      async run(ctx) {
        await ctx.roster.Mechanic.text('implement', { prompt: 'x', addDirs: ['state'] });
        return ctx.workflow('land', lander, null);
      },
    });
    const root = defineWorkflow({
      name: 'burndown',
      ...base,
      requireGrants: true,
      children: [ticket],
      run: (ctx) => ctx.workflow('ticket', ticket, null),
    });
    const launch = (definition: typeof root, runId: string, grants: string[]) =>
      runs.run(definition, { stateDir, runId, input: null, harness, grants });

    // No grant, or one that does not cover the entries, refuses the first child before any call.
    for (const [index, grants] of [[], ['write']].entries())
      await expect(launch(root, `refused-${String(index)}`, grants)).rejects.toThrow(
        'Child ticket role Mechanic has no parent roster entry Mechanic; declare one or map the role with options.profiles. A grant of exec access for the whole run (--grant exec) also admits it.',
      );
    expect(invoke).not.toHaveBeenCalled();

    for (const [index, grants] of [['exec'], ['all']].entries()) {
      invoke.mockClear();
      const run = await launch(root, `covered-${String(index)}`, grants);
      expect(run.status).toBe('completed');
      expect(invoke.mock.calls.map(([request]) => request.stepId)).toEqual([
        'ticket/implement',
        'ticket/land/review',
        'ticket/land/fix',
        'ticket/land/raw',
      ]);
      expect(invoke.mock.calls[2]?.[0].options).toMatchObject({
        addDirs: ['state'],
        allowedTools: ['Read', 'Bash(git rebase:*)'],
      });
    }

    // The parent's own named grant covers its Mechanic there, not the child's entries.
    invoke.mockClear();
    const named = defineWorkflow({
      name: 'named',
      ...base,
      requireGrants: true,
      children: [lander],
      roster: defineRoster({ Mechanic: shell }),
      async run(ctx) {
        await ctx.roster.Mechanic.text('implement', { prompt: 'x' });
        return ctx.workflow('land', lander, null);
      },
    });
    await expect(
      runs.run(named, { stateDir, runId: 'named', input: null, harness, grants: ['Mechanic'] }),
    ).rejects.toThrow('Child lander role Reviewer has no parent roster entry Reviewer');
    expect(invoke).toHaveBeenCalledTimes(1);
    // The refusal names the way on: the same run resumes with the grant and reuses its work.
    const resumed = await runs.run(named, {
      stateDir,
      runId: 'named',
      input: null,
      harness,
      grants: ['exec'],
      resume: true,
    });
    expect(resumed.status).toBe('completed');
    expect(invoke.mock.calls.map(([request]) => request.stepId)).toEqual([
      'implement',
      'land/review',
      'land/fix',
      'land/raw',
    ]);
  });

  it('bounds network access in a child like the other classes (#779)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const web = { harness: 'claude', tools: ['Read', 'WebFetch'] } as const;
    const kid = (tools: readonly string[]) =>
      defineWorkflow({
        name: 'kid',
        ...base,
        roster: defineRoster({ Scout: { harness: 'claude', tools: [...tools] } }),
        async run(ctx) {
          await ctx.roster.Scout.text('look', { prompt: 'x' });
          return null;
        },
      });
    const launch = (
      runId: string,
      grants: string[],
      tools: readonly string[] = web.tools,
      scout: { harness: 'claude'; tools: readonly string[] } = {
        harness: 'claude',
        tools: ['Read'],
      },
    ) => {
      const child = kid(tools);
      const parent = defineWorkflow({
        name: 'parent',
        ...base,
        requireGrants: true,
        roster: defineRoster({ Scout: scout }),
        run: (ctx) => ctx.workflow('kid', child, null),
      });
      return runs.run(parent, { stateDir, runId, input: null, harness, grants });
    };
    // Read access in the parent does not delegate the network, and write is not above it.
    await expect(launch('read', [])).rejects.toThrow(
      'Child role kid.Scout exceeds parent role Scout: access. Delegate a sufficient parent roster entry explicitly. A grant of read+network access for the whole run (--grant network) also admits it.',
    );
    await expect(launch('write', ['write'])).rejects.toThrow('exceeds parent role Scout: access.');
    await expect(launch('edits', ['network'], ['Read', 'Edit'])).rejects.toThrow(
      'exceeds parent role Scout: access.',
    );
    expect(invoke).not.toHaveBeenCalled();
    expect((await launch('run-wide', ['network'])).status).toBe('completed');
    // A named grant of a parent role with the network delegates it.
    expect((await launch('named', ['Scout'], web.tools, web)).status).toBe('completed');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('holds a mapped role to its parent role under a run-wide grant too (#873)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const kid = (tools: string[]) =>
      defineWorkflow({
        name: 'kid',
        ...base,
        roster: defineRoster({ Judge: { harness: 'claude', tools } }),
        async run(ctx) {
          await ctx.roster.Judge.text('judge', { prompt: 'x', addDirs: ['state'] });
          return null;
        },
      });
    const parent = (child: ReturnType<typeof kid>) =>
      defineWorkflow({
        name: 'parent',
        ...base,
        requireGrants: true,
        roster: defineRoster({ Reader: { harness: 'claude', tools: ['Read'] } }),
        run: (ctx) => ctx.workflow('kid', child, null, { profiles: { Judge: 'Reader' } }),
      });
    const launch = (runId: string, tools: string[]) =>
      runs.run(parent(kid(tools)), { stateDir, runId, input: null, harness, grants: ['all'] });
    // The advice leaves the grant out: one would not lift a map.
    await expect(launch('wider', ['Read', 'Edit'])).rejects.toThrow(
      /^Child role kid\.Judge exceeds parent role Reader: access\. Delegate a sufficient parent roster entry explicitly\.$/u,
    );
    await expect(launch('call', ['Read'])).rejects.toThrow(
      'Child role kid.Judge exceeds parent role Reader: claude.addDirs.',
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps the model and limits a child role takes from its parent role when a grant is added (#873)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const edits = { harness: 'claude', tools: ['Read', 'Edit'] } as const;
    const first = defineWorkflow({
      name: 'first',
      ...base,
      roster: defineRoster({ Worker: { ...edits, maxTurns: 99 } }),
      async run(ctx) {
        await ctx.roster.Worker.text('work', { prompt: 'x' });
        return null;
      },
    });
    const second = defineWorkflow({
      name: 'second',
      ...base,
      roster: defineRoster({
        // The parent's Worker is a Claude role, so it supplies nothing to a Codex one.
        Worker: { harness: 'codex', sandbox: 'workspace-write' },
        Fixer: { ...edits, maxTurns: 99 },
      }),
      async run(ctx) {
        await ctx.roster.Worker.text('work', { prompt: 'x' });
        await ctx.roster.Fixer.text('fix', { prompt: 'x' });
        return null;
      },
    });
    const root = defineWorkflow({
      name: 'parent',
      ...base,
      requireGrants: true,
      roster: defineRoster({
        Worker: { ...edits, model: 'parent-model', maxTurns: 3, timeoutMs: 3_000 },
      }),
      async run(ctx) {
        await ctx.workflow('first', first, null);
        return ctx.workflow('second', second, null);
      },
    });
    const options = { stateDir, runId: 'added', input: null, harness };
    await expect(runs.run(root, { ...options, grants: ['Worker'] })).rejects.toThrow(
      'Child role second.Worker exceeds parent role Worker: harness (codex; the parent role is pinned to claude).',
    );
    // The completed step keeps its identity: a grant decides what is refused, not what is sent.
    const run = await runs.run(root, {
      ...options,
      grants: ['write'],
      profileOverrides: [{ profile: '*', maxTurns: 7 }],
      resume: true,
    });
    expect(run.status).toBe('completed');
    expect(invoke.mock.calls.map(([request]) => request.stepId)).toEqual([
      'first/work',
      'second/work',
      'second/fix',
    ]);
    expect(invoke.mock.calls[0]?.[0].options).toMatchObject({ model: 'parent-model', maxTurns: 3 });
    expect(invoke.mock.calls[1]?.[0].options.model).toBeUndefined();
    expect(invoke.mock.calls[1]?.[1].policy?.timeoutMs).toBe(300_000);
    // Fixer has no parent role, so its own limits hold, and the operator's '*' rule still applies.
    expect(invoke.mock.calls[2]?.[0].options).toMatchObject({ maxTurns: 7 });
  });

  it('hands override rules down past a child that lacks the role (#873)', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const shell = {
      harness: 'claude',
      tools: ['Read', 'Bash'],
      maxTurns: 200,
      maxBudgetUsd: 25,
    } as const;
    const land = defineWorkflow({
      name: 'land',
      ...base,
      roster: defineRoster({ Reviewer: shell, Judge: shell }),
      async run(ctx) {
        await ctx.roster.Reviewer.text('review', { prompt: 'x' });
        await ctx.roster.Judge.text('judge', { prompt: 'x' });
        return null;
      },
    });
    // Neither role of the landing child has an entry here.
    const ticket = defineWorkflow({
      name: 'ticket',
      ...base,
      children: [land],
      roster: defineRoster({ Mechanic: shell }),
      async run(ctx) {
        await ctx.roster.Mechanic.text('implement', { prompt: 'x' });
        return ctx.workflow('land', land, null);
      },
    });
    for (const requireGrants of [false, true]) {
      invoke.mockClear();
      const root = defineWorkflow({
        name: 'burndown',
        ...base,
        requireGrants,
        children: [ticket],
        roster: defineRoster({ Judge: shell }),
        run: (ctx) => ctx.workflow('ticket', ticket, null),
      });
      const run = await runs.run(root, {
        stateDir,
        runId: `rules-${String(requireGrants)}`,
        input: null,
        harness,
        grants: ['exec'],
        profileOverrides: [
          { profile: '*', maxTurns: 60, maxBudgetUsd: 1 },
          { profile: 'Judge', maxTurns: 7 },
        ],
      });
      expect(run.status).toBe('completed');
      expect(
        invoke.mock.calls.map(([request]) => {
          const { maxTurns, maxBudgetUsd } = request.options as ClaudeOptions;
          return [request.stepId, maxTurns, maxBudgetUsd];
        }),
      ).toEqual([
        ['ticket/implement', 60, 1],
        ['ticket/land/review', 60, 1],
        ['ticket/land/judge', 7, 1],
      ]);
    }
  });

  it('ignores a child definition requireGrants: the root decides for every child', async ({
    stateDir,
    runs,
  }) => {
    const { invoke, harness } = fake();
    const child = defineWorkflow({
      name: 'child',
      ...base,
      requireGrants: true,
      roster: defineRoster({ Fixer: { harness: 'claude', tools: ['Read', 'Edit'] } }),
      async run(ctx) {
        await ctx.roster.Fixer.text('fix', { prompt: 'x' });
        return null;
      },
    });
    const root = defineWorkflow({
      name: 'parent',
      ...base,
      children: [child],
      run: (ctx) => ctx.workflow('child', child, null),
    });
    const run = await runs.run(root, { stateDir, runId: 'child-flag', input: null, harness });
    expect(run.status).toBe('completed');
    expect(invoke).toHaveBeenCalledTimes(1);
    // validate --json publishes child requiredGrants only when the root opts in.
    expect(describeWorkflow(root).children[0]?.capabilities.requiredGrants).toEqual([]);
    expect(
      describeWorkflow({ ...root, requireGrants: true }).children[0]?.capabilities.requiredGrants,
    ).toEqual(['Fixer']);
  });
});

describe('registered harness delegation', () => {
  it('refuses a child entry with no parent entry and delegates the parent entry model (harness-registry.test.ts:232)', async ({
    stateDir,
    runs,
  }) => {
    // The options schema carries model, so a roster entry for this harness can set it.
    const tool = defineHarness({
      name: 'tool',
      revision: 1,
      options: z.object({
        prompt: z.string(),
        tools: z.array(z.string()).optional(),
        model: z.string().optional(),
      }),
      capabilities: { structuredOutput: 'none' },
      capabilityKeys: ['tools'],
      access: (options) => (options.tools?.length ? 'exec' : 'none'),
    });
    const invoke = vi
      .fn<HarnessAdapter['invoke']>()
      .mockResolvedValue({ text: 'done', sessionId: null });
    const adapters = { tool: { invoke } };
    const child = defineWorkflow({
      name: 'child',
      version: '1',
      input: z.null(),
      output: z.string(),
      requireGrants: true,
      harnesses: [tool],
      roster: defineRoster(
        { Worker: { harness: 'tool', tools: ['shell'] } },
        { harnesses: [tool] },
      ),
      async run(ctx) {
        return (await ctx.roster.Worker.text('work', { prompt: 'x' })).output;
      },
    });
    const shared = {
      name: 'registry',
      version: '1',
      input: z.null(),
      output: z.string(),
      requireGrants: true,
      harnesses: [tool],
      children: [child],
    } as const;
    const bare = defineWorkflow({
      ...shared,
      async run(ctx) {
        return ctx.workflow('child', child, null);
      },
    });
    await expect(
      runs.run(bare, { stateDir, runId: 'ungranted', input: null, adapters, grants: ['write'] }),
    ).rejects.toThrow('no parent roster entry Worker');
    expect(invoke).not.toHaveBeenCalled();
    // The worker is exec access, so only an exec grant for the whole run covers it (#873).
    const covered = { stateDir, runId: 'covered', input: null, adapters, grants: ['exec'] };
    expect((await runs.run(bare, covered)).output).toBe('done');
    const granted = defineWorkflow({
      ...shared,
      roster: defineRoster(
        { Worker: { harness: 'tool', tools: ['shell'], model: 'parent-model' } },
        { harnesses: [tool] },
      ),
      async run(ctx) {
        return ctx.workflow('child', child, null);
      },
    });
    const delegated = await runs.run(granted, {
      stateDir,
      runId: 'granted',
      input: null,
      adapters,
      grants: ['Worker'],
    });
    expect(delegated.output).toBe('done');
    expect(delegated.steps['child/work']?.request?.model).toBe('parent-model');
  });
});
