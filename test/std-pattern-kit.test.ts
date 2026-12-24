// quiet-choir/std pattern-kit: the internal helpers the pattern modules share (defaults, option
// validation, ID-safe keyed records, the prompt record and settled-map options), exercised directly
// and through one real settled map so their typing composes with ctx.map. Type assertions are
// checked by `npm run typecheck`.
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import {
  defineWorkflow,
  runWorkflow,
  stepId,
  z,
  type JsonValue,
  type MapStepError,
  type Settled,
} from '../src/index.js';
import * as std from '../src/std/index.js';
import * as kit from '../src/std/pattern-kit.js';
import { ScriptedHarness, makeRoot, promptOf, removeRoot, runOptions } from './std-harness.js';

let root: string;
beforeEach(async () => {
  root = await makeRoot();
});
afterEach(async () => {
  await removeRoot(root);
});

describe('option validation', () => {
  it('accepts counts and rejects everything else with the option name', () => {
    expect(kit.DEFAULT_CONCURRENCY).toBe(4);
    expect(kit.positiveInt('seats', 3)).toBe(3);
    expect(() => kit.positiveInt('seats', 0)).toThrow(
      new TypeError('seats must be a positive integer; got 0.'),
    );
    expect(() => kit.positiveInt('seats', Number.NaN)).toThrow('got NaN.');
    expect(() => kit.positiveInt('seats', '3' as unknown as number)).toThrow('got "3".');
    expect(kit.nonNegativeInt('cap', 0)).toBe(0);
    expect(() => kit.nonNegativeInt('cap', -1)).toThrow(
      new TypeError('cap must be a nonnegative integer; got -1.'),
    );
    const keys = kit.nonEmpty('keys', ['a', 'b']);
    expectTypeOf(keys).toEqualTypeOf<readonly [string, ...string[]]>();
    expect(z.enum(keys).options).toEqual(['a', 'b']);
    expect(() => kit.nonEmpty('lenses', [])).toThrow(new TypeError('lenses must not be empty.'));
    expect(kit.statusOf(0)).toBe('complete');
    expect(kit.statusOf(2)).toBe('degraded');
  });
});

describe('placement', () => {
  it('records cwd, addDirs and the checkout selection, and nothing for policy alone', () => {
    expect(kit.placement(undefined)).toEqual({});
    expect(kit.placement({ timeoutMs: 5 })).toEqual({});
    expect(kit.placement({ cwd: 'pkg', addDirs: ['docs'] })).toEqual({
      placement: { cwd: 'pkg', addDirs: ['docs'], worktree: null },
    });
    const fresh = { placement: { cwd: null, addDirs: null, worktree: { base: 'HEAD' } } };
    expect(kit.placement({ worktree: true })).toEqual(fresh);
    expect(kit.placement({ worktree: {} })).toEqual(fresh);
    expect(kit.placement({ worktree: { base: 'main' } })).toEqual({
      placement: { cwd: null, addDirs: null, worktree: { base: 'main' } },
    });
    // Read access is part of the calls' identity, so a completed item must show it; the default is not.
    expect(kit.placement({ worktree: { access: 'read' } })).toEqual({
      placement: { cwd: null, addDirs: null, worktree: { base: 'HEAD', access: 'read' } },
    });
    expect(kit.placement({ worktree: { access: 'write' } })).toEqual(fresh);
  });

  it('treats the legacy worktree spelling like true and never throws on another value', () => {
    // Untyped callers may still pass the pre-#340 spelling the runtime accepts.
    const legacy = { worktree: 'worktree' } as unknown as kit.CallDefaults;
    expect(kit.placement(legacy)).toEqual(kit.placement({ worktree: true }));
    const odd = { worktree: 'elsewhere' } as unknown as kit.CallDefaults;
    expect(kit.placement(odd)).toEqual({
      placement: { cwd: null, addDirs: null, worktree: 'elsewhere' },
    });
    const none = { worktree: null } as unknown as kit.CallDefaults;
    expect(kit.placement(none)).toEqual({
      placement: { cwd: null, addDirs: null, worktree: null },
    });
  });
});

describe('keyed', () => {
  it('pairs items with unique ID-safe keys and their labels', () => {
    expect(kit.keyed(['p', 'q'])).toEqual([
      { key: '0', label: '0', item: 'p', index: 0 },
      { key: '1', label: '1', item: 'q', index: 1 },
    ]);
    const records = kit.keyed(['a', 'a', 'src/x.ts'], (item) => item);
    expect(records.map((record) => record.key)).toEqual(['a', 'a.2', stepId('src/x.ts')]);
    expect(records.map((record) => record.label)).toEqual(['a', 'a', 'src/x.ts']);
  });
});

describe('PromptRecord', () => {
  it('is a key, a prompt and an optional placement, and a settled-map item', () => {
    expectTypeOf<kit.PromptRecord>().toEqualTypeOf<{
      readonly key: string;
      readonly prompt: string;
      readonly placement?: JsonValue;
    }>();
    expectTypeOf(kit.settledMap<kit.PromptRecord>({}, 'test/1').key)
      .parameter(0)
      .toEqualTypeOf<kit.PromptRecord>();
  });

  it('stays out of std and std.patterns, which re-exports only CallDefaults and throwOn from the kit', () => {
    expectTypeOf<std.patterns.CallDefaults>().toEqualTypeOf<kit.CallDefaults>();
    // Each directive covers one name lookup and no assertion, so exporting the type leaves it unused.
    // @ts-expect-error -- not public.
    expectTypeOf<std.PromptRecord>();
    // @ts-expect-error -- not public.
    expectTypeOf<std.patterns.PromptRecord>();
    // @ts-expect-error -- not public.
    expectTypeOf<std.patterns.Keyed<string>>();
    // @ts-expect-error -- not public.
    expectTypeOf<std.patterns.FanOutOptions>();
    expect(Object.keys(kit).filter((name) => name in std || name in std.patterns)).toEqual([
      'throwOn',
    ]);
  });
});

describe('settledMap', () => {
  it('builds settled options keyed by record key, with the default concurrency', () => {
    const options = kit.settledMap<{ key: string }>({ version: 'v1' }, 'test/1');
    expect(options).toMatchObject({
      concurrency: 4,
      onError: 'return',
      version: 'v1',
      mapperVersion: 'test/1',
    });
    expect(options.key?.({ key: 'k' }, 0)).toBe('k');
    expect(() => kit.settledMap({ concurrency: 0 }, 'test/1')).toThrow(
      'concurrency must be a positive integer; got 0.',
    );
  });

  it('drives a real settled map over keyed prompt records', async () => {
    const workflow = defineWorkflow({
      name: 'kit-map',
      version: '1',
      input: z.null(),
      output: z.unknown(),
      async run(ctx) {
        const agent = ctx.claude.bind({});
        const records = kit
          .keyed(['alpha', 'beta', 'alpha'], (item) => item)
          .map(({ key, item }) => ({ key, prompt: `say ${item}` }));
        const results = await ctx.map(
          'lens',
          records,
          kit.settledMap({ concurrency: 2 }, 'test/1'),
          (record) => agent.value('read', { prompt: record.prompt }),
        );
        expectTypeOf(results).toEqualTypeOf<Settled<string, MapStepError>[]>();
        return results;
      },
    });
    const harness = new ScriptedHarness((request) => `re:${promptOf(request)}`);
    const result = await runWorkflow(workflow, { ...runOptions(root), harness, input: null });
    expect([...harness.ids()].sort()).toEqual([
      'lens/alpha.2/read',
      'lens/alpha/read',
      'lens/beta/read',
    ]);
    expect(result.output).toEqual([
      { ok: true, value: 're:say alpha' },
      { ok: true, value: 're:say beta' },
      { ok: true, value: 're:say alpha' },
    ]);
  });
});
