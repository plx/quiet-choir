// Type-level contracts for bound agents (ADR 0063 sections 1-2, #578). The workflows are
// constructed but never run: typecheck (`npm run typecheck`) is the assertion, with one
// `@ts-expect-error` per rejected key and `expectTypeOf` for inferred results.
import { expect, expectTypeOf, it } from 'vitest';
import {
  defineHarness,
  defineRoster,
  defineWorkflow,
  z,
  type Agent,
  type AgentClient,
  type ReviewingAgentClient,
  type AgentResult,
  type BindOptions,
  type BoundCallOptions,
  type BoundDefaultKey,
  type BoundOptionsOf,
  type CodexOptions,
  type PerCallOnlyKey,
} from '../src/index.js';

const base = { version: '1', input: z.null(), output: z.null() } as const;
const prompt = 'x';
const Review = z.object({ verdict: z.string() });
const third = defineHarness({
  name: 'third',
  revision: 1,
  options: z.object({
    prompt: z.string(),
    thinking: z.string().optional(),
    timeoutMs: z.number().optional(),
  }),
  capabilities: { structuredOutput: 'native' },
  access: () => 'none',
});
const plain = defineHarness({
  ...third,
  name: 'plain',
  capabilities: { structuredOutput: 'none' },
});
/** A registration whose schema requires two of the both-sides keys. */
const strictDeadline = defineHarness({
  name: 'deadline',
  revision: 1,
  options: z.object({
    prompt: z.string(),
    timeoutMs: z.number(),
    addDirs: z.array(z.string()),
  }),
  capabilities: { structuredOutput: 'native' },
  access: () => 'none',
});
const plainDeadline = defineHarness({
  ...strictDeadline,
  name: 'plain-deadline',
  capabilities: { structuredOutput: 'none' },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the case under test (#885).
const untypedOptions: z.ZodType<any> = z.object({
  prompt: z.string(),
  mode: z.string(),
  addDirs: z.array(z.string()).optional(),
});
const untyped = defineHarness({
  name: 'untyped',
  revision: 1,
  options: untypedOptions,
  capabilities: { structuredOutput: 'native' },
  capabilityKeys: ['mode', 'addDirs'],
});
const plainUntyped = defineHarness({
  ...untyped,
  name: 'plain-untyped',
  capabilities: { structuredOutput: 'none' },
});

/** A helper that takes any structured agent, as a team slot or roster entry will. */
async function reviewWith(agent: Agent): Promise<{ verdict: string }> {
  return agent.value('review', { prompt, schema: Review });
}
/** A helper that takes any agent, text-only included. */
async function summarize(agent: Agent<{ structuredOutput: 'none' }>): Promise<string> {
  return agent.value('summary', { prompt });
}

export const bound = defineWorkflow({
  ...base,
  name: 'bound-types',
  harnesses: [third, plain, strictDeadline, plainDeadline],
  async run(ctx) {
    const reviewer = ctx.claude.bind({ model: 'opus', effort: 'high', tools: ['Read', 'Grep'] });
    // For Claude the bound call options are exactly BoundCallOptions, in both directions.
    expectTypeOf(reviewer).toExtend<ReviewingAgentClient<BoundCallOptions>>();
    expectTypeOf<ReviewingAgentClient<BoundCallOptions>>().toExtend<typeof reviewer>();
    // What it can do besides does not stop it from being an ordinary agent.
    expectTypeOf(reviewer).toExtend<AgentClient<BoundCallOptions>>();
    expectTypeOf(await reviewer.value('v', { prompt, schema: Review })).toEqualTypeOf<{
      verdict: string;
    }>();
    expectTypeOf(await reviewer.value('t', { prompt })).toEqualTypeOf<string>();
    expectTypeOf(await reviewer.object('o', { prompt, schema: Review })).toEqualTypeOf<
      AgentResult<{ verdict: string }>
    >();

    // Placement and policy stay per call; both-sides keys are accepted on both sides.
    await reviewer.text('placed', {
      prompt,
      cwd: 'pkg',
      worktree: true,
      addDirs: ['docs'],
      onError: 'throw',
      retry: { maxAttempts: 2 },
      timeoutMs: 1,
      idleTimeoutMs: 1,
    });
    ctx.claude.bind({ addDirs: ['a'], timeoutMs: 1, idleTimeoutMs: 1 });

    // @ts-expect-error -- model is fixed by bind.
    await reviewer.text('t', { prompt, model: 'haiku' });
    // @ts-expect-error -- tools are fixed by bind.
    await reviewer.text('t', { prompt, tools: ['Bash'] });
    // @ts-expect-error -- effort is fixed by bind.
    await reviewer.text('t', { prompt, effort: 'low' });
    // @ts-expect-error -- the profile option was removed (#726).
    await reviewer.text('t', { prompt, profile: 'scout' });
    // @ts-expect-error -- object needs a schema.
    await reviewer.object('o', { prompt });

    // @ts-expect-error -- prompt is per call.
    ctx.claude.bind({ prompt });
    // @ts-expect-error -- cwd is per call.
    ctx.claude.bind({ cwd: 'pkg' });
    // @ts-expect-error -- worktree is per call.
    ctx.claude.bind({ worktree: true });
    // @ts-expect-error -- onError is per call.
    ctx.claude.bind({ onError: 'return' });
    // @ts-expect-error -- retry is per call.
    ctx.claude.bind({ retry: { maxAttempts: 2 } });
    // @ts-expect-error -- the schema is per call.
    ctx.claude.bind({ schema: Review });
    // @ts-expect-error -- the profile option was removed (#726); bind cannot set it.
    ctx.claude.bind({ profile: 'scout' });
    // @ts-expect-error -- nor on a registered harness.
    ctx.agent('third').bind({ profile: 'scout' });

    // Codex: images are a per-call attachment.
    const mechanic = ctx.codex.bind({ model: 'gpt-5-codex', sandbox: 'workspace-write' });
    await mechanic.text('look', { prompt, images: ['shot.png'] });
    // @ts-expect-error -- images cannot be bound.
    ctx.codex.bind({ images: ['shot.png'] });
    // @ts-expect-error -- the sandbox is fixed by bind.
    await mechanic.text('t', { prompt, sandbox: 'read-only' });

    // Built-in bound agents are assignable to the structured Agent.
    await reviewWith(reviewer);
    await reviewWith(mechanic);
    // The default capabilities are the built-ins' NativeHarnessCapabilities.
    const asAgent: Agent = mechanic;
    await reviewWith(asAgent);

    // A registered harness binds over its own schema.
    const deep = ctx.agent('third').bind({ thinking: 'deep' });
    expectTypeOf(await deep.value('v', { prompt, schema: Review })).toEqualTypeOf<{
      verdict: string;
    }>();
    await reviewWith(deep);
    // @ts-expect-error -- thinking is fixed by bind.
    await deep.text('t', { prompt, thinking: 'shallow' });
    // @ts-expect-error -- the registration declares no addDirs, so its bound agent has none.
    await deep.text('t', { prompt, addDirs: ['a'] });

    // A both-sides key the schema requires is optional on calls once bind supplies it, and on
    // re-binds; one bind leaves unset stays required per call.
    // @ts-expect-error -- a raw call must spell the required timeoutMs and addDirs.
    await ctx.agent('deadline').text('raw', { prompt });
    const timed = ctx.agent('deadline').bind({ timeoutMs: 1000, addDirs: ['docs'] });
    expectTypeOf(await timed.value('x', { prompt, schema: Review })).toEqualTypeOf<{
      verdict: string;
    }>();
    await timed.text('t', { prompt });
    await timed.text('t', { prompt, timeoutMs: 1, addDirs: ['more'] });
    await reviewWith(timed);
    const retimed = timed.bind({ idleTimeoutMs: 1 });
    await retimed.text('t', { prompt });
    expectTypeOf(timed.bind({})).toEqualTypeOf<typeof timed>();
    const rooted = ctx.agent('deadline').bind({ addDirs: ['docs'] });
    await rooted.text('t', { prompt, timeoutMs: 1 });
    // @ts-expect-error -- bind left timeoutMs unset, so each call still supplies it.
    await rooted.text('t', { prompt });
    await rooted.bind({ timeoutMs: 1 }).text('t', { prompt });
    // Only a bound value that is definitely set supplies the default: an optional or undefined
    // one is absent at runtime, so the call must still spell timeoutMs.
    const maybe: { timeoutMs?: number } = {};
    const optionalTimed = ctx.agent('deadline').bind(maybe);
    // @ts-expect-error -- an optional bound timeoutMs may be unset, so each call supplies it.
    await optionalTimed.text('t', { prompt, addDirs: ['docs'] });
    await optionalTimed.text('t', { prompt, addDirs: ['docs'], timeoutMs: 1 });
    // @ts-expect-error -- an optional bound timeoutMs leaves it required on a re-bound call too.
    await optionalTimed.bind({ addDirs: ['docs'] }).text('t', { prompt });
    // @ts-expect-error -- exactOptionalPropertyTypes: the schema's timeoutMs is not undefined.
    const unsetTimed = ctx.agent('deadline').bind({ timeoutMs: undefined });
    // @ts-expect-error -- a bound undefined counts as absent, so each call supplies timeoutMs.
    await unsetTimed.text('t', { prompt, addDirs: ['docs'] });
    await ctx
      .agent('deadline')
      .bind({ timeoutMs: 5 })
      .text('t', { prompt, addDirs: ['docs'] });
    expectTypeOf(optionalTimed.bind({})).toEqualTypeOf<typeof optionalTimed>();
    expectTypeOf(unsetTimed.bind({})).toEqualTypeOf<typeof unsetTimed>();
    const plainTimed = ctx.agent('plain-deadline').bind({ timeoutMs: 1, addDirs: ['docs'] });
    expectTypeOf(await plainTimed.value('t', { prompt })).toEqualTypeOf<string>();
    await summarize(plainTimed.bind({}));
    // @ts-expect-error -- the text-only agent bound without addDirs still needs them per call.
    await ctx.agent('plain-deadline').bind({ timeoutMs: 1 }).text('t', { prompt });

    // A text-only registration binds to a text-only agent.
    const quiet = ctx.agent('plain').bind({ thinking: 'deep' });
    expectTypeOf(await quiet.value('t', { prompt })).toEqualTypeOf<string>();
    expectTypeOf(quiet).not.toHaveProperty('object');
    // @ts-expect-error -- a text-only agent has no schema-bearing value.
    await quiet.value('v', { prompt, schema: Review });
    await summarize(quiet);
    await summarize(reviewer);
    // @ts-expect-error -- a text-only agent is not a structured Agent.
    await reviewWith(quiet);
    await summarize(quiet.bind({ timeoutMs: 1 }));
    // @ts-expect-error -- a re-bound text-only agent stays text-only.
    await reviewWith(quiet.bind({ timeoutMs: 1 }));

    // An Agent binds again over the both-sides keys only.
    const layered = reviewer.bind({ addDirs: ['c'], timeoutMs: 2, idleTimeoutMs: 3 });
    await reviewWith(layered);
    // @ts-expect-error -- a re-bound agent still fixes the model.
    await layered.text('t', { prompt, model: 'haiku' });
    // @ts-expect-error -- the model was fixed by the first bind.
    reviewer.bind({ model: 'haiku' });
    // @ts-expect-error -- prompt stays per call on a re-bind.
    reviewer.bind({ prompt });
    // @ts-expect-error -- a fixed key is refused alongside a both-sides one.
    reviewer.bind({ model: 'haiku', timeoutMs: 1 });
    // A non-strict client is unchanged: one call shape, with addDirs.
    expectTypeOf(layered).toEqualTypeOf<typeof reviewer>();
    return null;
  },
});

export const strict = defineWorkflow({
  ...base,
  name: 'bound-strict',
  strictProfiles: true,
  async run(ctx) {
    // @ts-expect-error -- strict: tools belong to a roster entry, bound or raw.
    ctx.claude.bind({ tools: ['Read'] });
    // @ts-expect-error -- strict: the Codex sandbox belongs to a roster entry.
    ctx.codex.bind({ sandbox: 'workspace-write' });
    const scout = ctx.claude.bind({ model: 'opus' });
    await scout.text('t', { prompt });
    await scout.value('v', { prompt, schema: Review });
    await reviewWith(scout);
    // Strict Claude addDirs belong to a roster entry, bound or raw (#707).
    // @ts-expect-error -- strict: bind cannot set addDirs.
    ctx.claude.bind({ addDirs: ['runs/a'] });
    // @ts-expect-error -- strict: nor can bind with a model.
    ctx.claude.bind({ model: 'opus', addDirs: ['runs/a'] });
    // @ts-expect-error -- strict: a bound agent's call cannot pass addDirs.
    await scout.text('t', { prompt, addDirs: ['runs/a'] });
    // @ts-expect-error -- strict: nor can a structured call.
    await scout.value('v', { prompt, schema: Review, addDirs: ['runs/a'] });
    await ctx
      .within('x')
      .claude.bind({ model: 'opus' })
      // @ts-expect-error -- strict: the within scope keeps the refusal.
      .text('t', { prompt, addDirs: ['a'] });
    await ctx
      .agent('claude')
      .bind({ model: 'opus' })
      // @ts-expect-error -- strict: so does ctx.agent('claude').
      .text('t', { prompt, addDirs: ['a'] });
    expectTypeOf(scout.bind({ timeoutMs: 1 })).toEqualTypeOf<typeof scout>();
    // @ts-expect-error -- strict: a re-bind cannot set addDirs either.
    scout.bind({ addDirs: ['runs/a'] });
    return null;
  },
});

/** Options typed `any` name no key, so a bound agent takes every bound call key (#885). */
export const boundUntyped = defineWorkflow({
  ...base,
  name: 'bound-untyped',
  harnesses: [untyped, plainUntyped],
  roster: defineRoster(
    { Any: { harness: 'untyped', mode: 'a' }, Plain: { harness: 'plain-untyped', mode: 'a' } },
    { harnesses: [untyped, plainUntyped] },
  ),
  async run(ctx) {
    const agent = ctx.agent('untyped').bind({ mode: 'a' });
    expectTypeOf(agent).toEqualTypeOf<Agent>();
    await agent.text('t', { prompt });
    await agent.text('placed', { prompt, cwd: 'docs', addDirs: ['a'], timeoutMs: 1 });
    expectTypeOf(await agent.value('v', { prompt, cwd: 'docs', schema: Review })).toEqualTypeOf<{
      verdict: string;
    }>();
    expectTypeOf(
      (await agent.object('o', { prompt, worktree: true, schema: Review })).worktree,
    ).not.toBeNullable();
    await reviewWith(agent.bind({ timeoutMs: 1 }));
    // @ts-expect-error -- mode is fixed by bind.
    await agent.value('t', { prompt, mode: 'b' });
    // @ts-expect-error -- a bound call key keeps its type.
    await agent.value('t', { prompt, cwd: 1 });
    // @ts-expect-error -- the prompt stays required.
    await agent.value('t', { cwd: 'docs' });

    expectTypeOf(ctx.roster.Any).toEqualTypeOf<Agent>();
    await ctx.roster.Any.text('t', { prompt, cwd: 'docs' });

    const quiet = ctx.agent('plain-untyped').bind({ mode: 'a' });
    expectTypeOf(await quiet.value('t', { prompt, cwd: 'docs' })).toEqualTypeOf<string>();
    expectTypeOf(quiet).not.toHaveProperty('object');
    await summarize(ctx.roster.Plain);
    return null;
  },
});

export const strictUntyped = defineWorkflow({
  ...base,
  name: 'strict-untyped',
  strictProfiles: true,
  harnesses: [untyped],
  async run(ctx) {
    const agent = ctx.agent('untyped').bind({ timeoutMs: 1 });
    await agent.value('t', { prompt, cwd: 'docs' });
    // @ts-expect-error -- strict: addDirs belong to a roster entry, also with options typed any.
    await agent.value('t', { prompt, addDirs: ['a'] });
    return null;
  },
});

it('derives the bind and bound option types from the client options', () => {
  // Spelled out, because the type is derived from the tuple that bind and rosters read.
  expectTypeOf<PerCallOnlyKey>().toEqualTypeOf<
    | 'prompt'
    | 'schema'
    | 'cwd'
    | 'worktree'
    | 'onError'
    | 'throwOn'
    | 'retry'
    | 'answerBy'
    | 'images'
  >();
  expectTypeOf<BoundOptionsOf<CodexOptions>>().toHaveProperty('images');
  expectTypeOf<BindOptions<CodexOptions>>().not.toHaveProperty('images');
  expectTypeOf<BindOptions<CodexOptions>>().toHaveProperty('sandbox');
  expectTypeOf<BindOptions<BoundCallOptions>>().toEqualTypeOf<
    Omit<
      BoundCallOptions,
      'prompt' | 'cwd' | 'worktree' | 'onError' | 'throwOn' | 'retry' | 'answerBy'
    >
  >();
  // Only a definitely set both-sides key supplies a default.
  expectTypeOf<BoundDefaultKey<{ timeoutMs: 5; addDirs: string[] }>>().toEqualTypeOf<
    'timeoutMs' | 'addDirs'
  >();
  expectTypeOf<BoundDefaultKey<{ timeoutMs?: number }>>().toBeNever();
  expectTypeOf<BoundDefaultKey<{ timeoutMs: number | undefined }>>().toBeNever();
  expectTypeOf<BoundDefaultKey<{ model: 'opus' }>>().toBeNever();
  expectTypeOf<BoundDefaultKey<unknown>>().toBeNever();
  expect(bound.name).toBe('bound-types');
  expect(strict.strictProfiles).toBe(true);
  expect([boundUntyped.name, strictUntyped.name]).toEqual(['bound-untyped', 'strict-untyped']);
});
