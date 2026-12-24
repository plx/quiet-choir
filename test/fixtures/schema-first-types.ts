/* eslint-disable @typescript-eslint/require-await -- Compile the original inference regressions without changing callback shapes. */
// Compiled by both the repository's TypeScript 7 and the CLI's packaged TypeScript 6.
import {
  defineHarness,
  defineRoster,
  defineWorkflow,
  z,
  type Agent,
  type AgentClient,
  type BindExcess,
  type BindOptions,
  type BoundCallOptions,
  type ClaudeOptions,
  type DeadlineOutcome,
  type ErrorMode,
  type PollContext,
  type IsolatedAgentResult,
  type PollOutcome,
  type AgentResult,
  type Review,
  type Settled,
  type WorkflowContext,
} from '../../src/index.js';

const reviewed = {
  ...{ revision: 1, options: z.object({ prompt: z.string() }) },
  capabilities: { structuredOutput: 'none', review: 'native' },
} as const;

/** Only a harness that declares a review has the method, and it takes a target instead of a prompt. */
export const reviews = defineWorkflow({
  name: 'reviews',
  version: '1',
  input: z.null(),
  output: z.null(),
  harnesses: [
    defineHarness({ ...reviewed, name: 'own' }),
    defineHarness({ ...reviewed, name: 'none', capabilities: { structuredOutput: 'native' } }),
  ],
  async run(ctx) {
    const target = { base: 'main' };
    const { output } = await ctx.codex.review('r', { target, focus: 'x', model: 'm' });
    const verdict: 'pass' | 'fail' = output.verdict;
    // Findings are data that a later step can take as its input.
    await ctx.step('s', { input: output.findings, schema: z.null(), run: () => null });
    const isolated: IsolatedAgentResult<Review> = await ctx.codex
      .bind({ model: 'm' })
      .review('w', { target: { commit: 'HEAD' }, worktree: true, timeoutMs: 1 });
    const settled = await ctx.codex.review('t', { target, onError: 'return' });
    // Claude Code's review has the same form, also on a bound agent.
    const other: AgentResult<Review> = await ctx.claude
      .bind({ effort: 'low' })
      .review('c', { target });
    if (!settled.ok) keep(settled.error.kind);
    await ctx.agent('own').review('o', { target });
    await ctx.agent('own').bind({}).review('b', { target });
    // Each rejected call fits on one line, as in polls().
    // @ts-expect-error A review has a target instead of a prompt.
    await ctx.codex.review('p', { target, prompt: 'x' });
    // @ts-expect-error A review needs a target.
    await ctx.codex.review('n', { focus: 'x' });
    // @ts-expect-error A target is a base or a commit, not both.
    await ctx.codex.review('2', { target: { base: 'a', commit: 'b' } });
    // @ts-expect-error Codex's reviewer takes no images.
    await ctx.codex.review('i', { target, images: ['a.png'] });
    // @ts-expect-error A bound agent keeps its model.
    await ctx.codex.bind({ model: 'm' }).review('m', { target, model: 'n' });
    // @ts-expect-error A harness without a review of its own has no such method.
    keep(ctx.agent('none').review);
    // @ts-expect-error A text-only harness with a review still has no schema calls.
    keep(ctx.agent('own').object);
    keep(verdict, isolated, other);
    return null;
  },
});

/** Marks compile-only bindings as used without the `void` operator. */
function keep(...values: unknown[]): unknown[] {
  return values;
}

export const literal = defineWorkflow({
  name: 'literal',
  version: '1',
  input: z.object({}),
  output: z.object({ verdict: z.enum(['pass', 'fail']) }),
  async run(ctx, input) {
    keep(ctx, input);
    return { verdict: 'pass' };
  },
});

export const widened = defineWorkflow({
  name: 'widened',
  version: '1',
  input: z.object({ n: z.number().optional() }),
  output: z.object({ n: z.number() }),
  // @ts-expect-error A callback cannot widen the output schema to include undefined.
  async run(_ctx, input) {
    return { n: input.n };
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- A harness whose options are typed any (#885).
const anyOptions: z.ZodType<any> = z.object({ prompt: z.string(), mode: z.string() });

export const boundAny = defineWorkflow({
  name: 'bound-any',
  version: '1',
  input: z.null(),
  output: z.string(),
  harnesses: [
    defineHarness({
      name: 'anyh',
      revision: 1,
      options: anyOptions,
      capabilities: { structuredOutput: 'native' },
    }),
  ],
  async run(ctx) {
    const agent = ctx.agent('anyh').bind({ mode: 'a' });
    // @ts-expect-error A bound call key keeps its type.
    await agent.text('wrong', { prompt: 'x', cwd: 1 });
    await agent.text('text', { prompt: 'x' });
    return agent.value('value', { prompt: 'x', cwd: 'docs' });
  },
});

/** Generic helpers over `bind` compile, for a raw client and for a bound agent (#926). */
export function bindClaude<const B extends BindOptions<ClaudeOptions>>(
  client: AgentClient<ClaudeOptions>,
  options: B & BindExcess<B, ClaudeOptions>,
): unknown {
  return client.bind(options);
}
export function rebind<const B extends BindOptions<BoundCallOptions> & object>(
  agent: Agent,
  options: B & BindExcess<B, BoundCallOptions>,
): Agent {
  return agent.bind(options);
}

export const boundExcess = defineWorkflow({
  name: 'bound-excess',
  version: '1',
  input: z.null(),
  output: z.null(),
  roster: defineRoster({ Reviewer: { harness: 'claude', tools: ['Read'] } }),
  async run(ctx) {
    const { Reviewer } = ctx.roster;
    const agent: Agent = ctx.claude.bind({ model: 'opus' });
    const quiet: Agent<{ structuredOutput: 'none' }> = agent;
    // A variable that holds only unknown keys, whose type shares none with the options (#926).
    const unknownOnly = { allowedTools: ['Read'], model: 'x' };
    // @ts-expect-error A bound agent binds only the both-sides keys again.
    agent.bind(unknownOnly);
    // @ts-expect-error Nor does a text-only one.
    quiet.bind(unknownOnly);
    // @ts-expect-error Nor does a helper with the constraint that bind has.
    rebind(agent, unknownOnly);
    const denied = { allowedTools: ['Read'], disallowedTools: [] };
    // @ts-expect-error A Claude entry's agent adds allowed rules and nothing else.
    Reviewer.bind(denied);
    const misspelled = { modle: 'opus' };
    // @ts-expect-error A raw client refuses a misspelled option in a variable too.
    ctx.claude.bind(misspelled);
    // @ts-expect-error So does a Claude entry's agent.
    Reviewer.bind(misspelled);
    const mixed = { addDirs: ['docs'], model: 'x' };
    // @ts-expect-error One known key does not admit an unknown one.
    agent.bind(mixed);

    const known = { addDirs: ['docs'], timeoutMs: 1 };
    const none = {};
    keep(agent.bind(known), quiet.bind(known), Reviewer.bind(known), rebind(agent, known));
    keep(agent.bind(none), Reviewer.bind(none), ctx.claude.bind(none), agent.bind({}));
    keep(Reviewer.bind({ allowedTools: ['Read(docs/**)'], timeoutMs: 1 }));
    const options = { model: 'opus', tools: ['Read'] };
    keep(ctx.claude.bind(options), bindClaude(ctx.claude, options));
    return null;
  },
});

/** Compile-only assertions; never execute this function. */
export async function types(ctx: WorkflowContext, mode: ErrorMode): Promise<void> {
  await ctx.step('wrong', {
    input: null,
    schema: z.number(),
    // @ts-expect-error A callback cannot widen the step schema to include undefined.
    run: () => (Math.random() > 0.5 ? 1 : undefined),
  });
  await ctx.step('async-literal', {
    input: null,
    schema: z.enum(['a', 'b']),
    // @ts-expect-error Zero-argument async callbacks widen a bare literal; use as const.
    run: async () => 'a',
  });
  const ambiguous = { prompt: 'p', schema: Math.random() > 0.5 ? z.number() : undefined };
  // @ts-expect-error An optional schema must not silently infer a text response.
  await ctx.claude.value('ambiguous', ambiguous);
  const step: 'a' | 'b' = await ctx.step('literal', {
    input: { omitted: undefined },
    schema: z.enum(['a', 'b']),
    run: async () => 'a' as const,
  });
  const object: { n: number } = await ctx.claude.value('object', {
    prompt: 'p',
    schema: z.object({ n: z.number() }),
  });
  const text: string = await ctx.codex.value('text', { prompt: 'p' });
  const settled: Settled<{ n: number }> = await ctx.codex.value('settled', {
    prompt: 'p',
    schema: z.object({ n: z.number() }),
    onError: 'return',
  });
  const dynamic: { n: number } | Settled<{ n: number }> = await ctx.claude.value('dynamic', {
    prompt: 'p',
    schema: z.object({ n: z.number() }),
    onError: mode,
  });
  const settledText: Settled<string> = await ctx.claude.value('settled-text', {
    prompt: 'p',
    onError: 'return',
  });
  const dynamicText: string | Settled<string> = await ctx.codex.value('dynamic-text', {
    prompt: 'p',
    onError: mode,
  });
  keep(step, object, text, settled, dynamic, settledText, dynamicText);
}

/**
 * Compile-only checkout selections of commands and local steps (#772): `true`, `{ base }` and a
 * handle, but no `access`, since their changes are never captured. Never execute this function.
 */
export async function checkouts(ctx: WorkflowContext): Promise<void> {
  const step = { input: null, schema: z.null(), run: () => null };
  for (const worktree of [true, { base: 'main' }, await ctx.worktree('tree')] as const) {
    await ctx.exec('exec', ['true'], { worktree });
    await ctx.exec.json('json', ['true'], { worktree, schema: z.null() });
    await ctx.step('step', { ...step, worktree });
  }
  // @ts-expect-error Read access belongs to agent calls.
  await ctx.exec('exec', ['true'], { worktree: { access: 'read' } });
  // @ts-expect-error Read access belongs to agent calls.
  await ctx.step('step', { ...step, worktree: { access: 'read' } });
}

type Color = PollOutcome<'green' | 'red'> | DeadlineOutcome;

/**
 * Compile-only poll assertions (#320): observer and command callbacks, with and without
 * parameters, keep literal terminal values from conditional and statement returns without
 * `as const`, while `T` still comes only from `schema`. Never execute this function.
 */
export async function polls(ctx: WorkflowContext, ready: boolean): Promise<void> {
  const color = z.enum(['green', 'red']);
  const poll = { input: null, schema: color, every: 1_000, timeoutMs: 60_000 };
  const argv: [string, ...string[]] = ['gh', 'pr', 'checks'];
  const command = { command: argv, output: z.object({ ok: z.boolean() }) };
  const observedConditional: Color = await ctx.poll('observed-conditional', {
    ...poll,
    observe: async () => (ready ? { done: true, value: 'green' } : { done: false }),
  });
  const observedStatements: Color = await ctx.poll('observed-statements', {
    ...poll,
    observe: async () => {
      if (ready) return { done: true, value: 'green' };
      return { done: false };
    },
  });
  const contextConditional: Color = await ctx.poll('context-conditional', {
    ...poll,
    observe: async (context) =>
      context.previous.checks > 2 ? { done: true, value: 'red' } : { done: false },
  });
  const contextStatements: Color = await ctx.poll('context-statements', {
    ...poll,
    observe: async (context) => {
      if (context.previous.checks > 2) return { done: true, value: 'red' };
      return { done: false, note: context.previous.checks };
    },
  });
  const doneConditional: Color = await ctx.poll('done-conditional', {
    ...poll,
    ...command,
    done: () => (ready ? { done: true, value: 'green' } : { done: false }),
  });
  const doneStatements: Color = await ctx.poll('done-statements', {
    ...poll,
    ...command,
    done: () => {
      if (ready) return { done: true, value: 'green' };
      return { done: false };
    },
  });
  const outputConditional: Color = await ctx.poll('output-conditional', {
    ...poll,
    ...command,
    done: (output) => (output.ok ? { done: true, value: 'green' } : { done: false }),
  });
  const outputStatements: Color = await ctx.poll('output-statements', {
    ...poll,
    ...command,
    done: (output) => {
      if (output.ok) return { done: true, value: 'green' };
      return { done: false };
    },
  });
  const asyncDone: Color = await ctx.poll('async-done', {
    ...poll,
    ...command,
    done: async (output) => (output.ok ? { done: true, value: 'green' } : { done: false }),
  });
  // A callback that is not async may wrap its result in Promise.resolve, with or without a
  // parameter, and a callback with a parameter may build its value with a nested generic call such
  // as map: each keeps the schema's contextual literal types, as with the explicit overloads.
  const resolved: Color = await ctx.poll('resolved', {
    ...poll,
    observe: () => Promise.resolve(ready ? { done: true, value: 'green' } : { done: false }),
  });
  const contextResolved: Color = await ctx.poll('context-resolved', {
    ...poll,
    observe: (context) =>
      Promise.resolve(
        context.previous.checks > 0 ? { done: true, value: 'green' } : { done: false },
      ),
  });
  const outputResolved: Color = await ctx.poll('output-resolved', {
    ...poll,
    ...command,
    done: (output) => Promise.resolve(output.ok ? { done: true, value: 'green' } : { done: false }),
  });
  const states = { ...poll, schema: z.array(z.object({ state: color })) };
  const contextMapped = await ctx.poll('context-mapped', {
    ...states,
    observe: async (context) => ({
      done: true,
      value: [context.previous.checks].map(() => ({ state: 'green' })),
    }),
  });
  const outputMapped = await ctx.poll('output-mapped', {
    ...states,
    ...command,
    done: (output) => ({ done: true, value: [output.ok].map(() => ({ state: 'red' })) }),
  });
  const mapped: { state: 'green' | 'red' }[][] = [contextMapped, outputMapped].flatMap((outcome) =>
    outcome.by === 'poll' ? [outcome.value] : [],
  );
  // A rest parameter gets the explicit overloads' parameter types, also beside another callback
  // without annotations. An annotated observer gets no contextual return type, so its
  // Promise.reject result stays Promise<never>, as before the inferred overload existed; these calls
  // are not assigned, because an annotated result type would supply `T` to Promise.reject.
  const restObserved: Color = await ctx.poll('rest-observed', {
    ...poll,
    observe: async (...args) =>
      args[0].previous.checks > 2 ? { done: true, value: 'green' } : { done: false },
  });
  const restDone: Color = await ctx.poll('rest-done', {
    ...poll,
    ...command,
    done: (...[output, previous]) =>
      output.ok && previous.checks > 0 ? { done: true, value: 'green' } : { done: false },
  });
  const restClassified: Color = await ctx.poll('rest-classified', {
    ...poll,
    ...command,
    onError: {
      tolerate: 1,
      classify: (error) => (error instanceof TypeError ? 'fatal' : 'transient'),
    },
    done: async (...args) => (args[0].ok ? { done: true, value: 'red' } : { done: false }),
  });
  await ctx.poll('rejected', {
    ...poll,
    observe: (context: PollContext) => Promise.reject(new Error(String(context.previous.checks))),
  });
  await ctx.poll('async-rejected', {
    ...poll,
    observe: async (context: PollContext) =>
      Promise.reject(new Error(String(context.previous.checks))),
  });
  // Each rejected call fits on one line: TypeScript 6 reports it at the call, TypeScript 7 at the
  // callback.
  const numeric = { ...poll, schema: z.number() };
  const noted = { ...poll, noteSchema: z.object({ seen: z.boolean() }) };
  // @ts-expect-error 'blue' is not in the enum schema.
  await ctx.poll('blue', { ...poll, observe: async () => ({ done: true, value: 'blue' }) });
  // @ts-expect-error 'blue' is not in the enum schema.
  await ctx.poll('blue-done', { ...poll, ...command, done: () => ({ done: true, value: 'blue' }) });
  // @ts-expect-error A string value does not match a number schema.
  await ctx.poll('numeric', { ...numeric, observe: async () => ({ done: true, value: 'one' }) });
  // @ts-expect-error The note must match noteSchema.
  await ctx.poll('noted', { ...noted, observe: async () => ({ done: false, note: { seen: 1 } }) });
  // An all-optional (weak) object schema or noteSchema still rejects a primitive, which matches no
  // property: TypeScript skips its weak-type check where the callback meets the schema's type.
  const weak = { ...poll, schema: z.object({ n: z.number().optional() }) };
  const weakNoted = { ...poll, noteSchema: z.object({ seen: z.boolean().optional() }) };
  // @ts-expect-error A string is not a value of an all-optional object schema.
  await ctx.poll('weak', { ...weak, observe: async () => ({ done: true, value: 'x' }) });
  // @ts-expect-error A string is not a value of an all-optional object schema.
  await ctx.poll('weak-done', { ...weak, ...command, done: () => ({ done: true, value: 'x' }) });
  // @ts-expect-error A number is not a note of an all-optional object noteSchema.
  await ctx.poll('weak-note', { ...weakNoted, observe: async () => ({ done: false, note: 1 }) });
  // @ts-expect-error A string is not a note of an all-optional object noteSchema.
  await ctx.poll('wn-done', { ...weakNoted, ...command, done: () => ({ done: false, note: 'x' }) });
  const weakValues: (PollOutcome<{ n?: number | undefined }> | DeadlineOutcome)[] = [
    await ctx.poll('weak-full', {
      ...weak,
      observe: async () => ({ done: true, value: { n: 1 } }),
    }),
    await ctx.poll('weak-empty', { ...weak, observe: async () => ({ done: true, value: {} }) }),
    await ctx.poll('weak-full-done', {
      ...weak,
      ...command,
      done: () => (ready ? { done: true, value: { n: 1 } } : { done: true, value: {} }),
    }),
  ];
  await ctx.poll('weak-noted', {
    ...weakNoted,
    observe: async () =>
      ready ? { done: false, note: { seen: true } } : { done: false, note: {} },
  });
  await ctx.poll('weak-noted-done', {
    ...weakNoted,
    ...command,
    done: () => ({ done: false, note: { seen: false } }),
  });
  // A parameter annotation cannot supply the note type, which comes only from noteSchema. Both
  // compilers report these at the callback.
  type Seen = PollContext<{ seen: boolean }>;
  await ctx.poll('seen', {
    ...poll,
    // @ts-expect-error Without noteSchema the context's note is any JSON value.
    observe: async (context: Seen) => ({ done: false, note: context.previous.note }),
  });
  await ctx.poll('seen-done', {
    ...poll,
    ...command,
    // @ts-expect-error Without noteSchema the previous note is any JSON value.
    done: (_output, previous: Seen['previous']) => ({ done: false, note: previous.note }),
  });
  // ctx.wait poll sources with zero-parameter conditional callbacks, written inline.
  const waited = await ctx.wait('waited', {
    timeoutMs: 60_000,
    poll: {
      input: null,
      schema: color,
      every: 1_000,
      observe: async () => (ready ? { done: true, value: 'green' } : { done: false }),
    },
  });
  const waitedDone = await ctx.wait('waited-done', {
    timeoutMs: 60_000,
    poll: {
      input: null,
      schema: color,
      every: 1_000,
      command: argv,
      output: z.object({ ok: z.boolean() }),
      done: () => (ready ? { done: true, value: 'red' } : { done: false }),
    },
  });
  // The same built by spreading. These need `observe?: never` as the first member of
  // CommandPollSource (src/workflow/runtime/wait-model.ts). Otherwise TypeScript 7.0 rejects every
  // spread command source, and TypeScript 6 the noted one, because an observer poll with the same
  // note type comes earlier in this file.
  const spreadDone: Color = await ctx.wait('spread-done', {
    poll: {
      ...poll,
      ...command,
      done: () => (ready ? { done: true, value: 'red' } : { done: false }),
    },
  });
  const spreadParameters: Color = await ctx.wait('spread-parameters', {
    poll: {
      ...poll,
      ...command,
      done: (output, previous) => {
        const checks: number = previous.checks;
        return output !== null && checks > 0 ? { done: true, value: 'green' } : { done: false };
      },
    },
  });
  const spreadNoted: Color = await ctx.wait('spread-noted', {
    poll: {
      ...noted,
      ...command,
      done: (_output, previous) => {
        const seen: boolean | undefined = previous.note?.seen;
        return seen ? { done: true, value: 'red' } : { done: false, note: { seen: true } };
      },
    },
  });
  const spreadObserved: Color = await ctx.wait('spread-observed', {
    poll: {
      ...noted,
      observe: async () => (ready ? { done: true, value: 'red' } : { done: false }),
    },
  });
  const seen = { ...noted, ...command };
  // @ts-expect-error The note must match noteSchema.
  await ctx.wait('seen', { poll: { ...seen, done: () => ({ done: false, note: { seen: 1 } }) } });
  const waitedColor: Color = waited;
  const waitedDoneColor: Color = waitedDone;
  keep(
    observedConditional,
    observedStatements,
    contextConditional,
    contextStatements,
    doneConditional,
    doneStatements,
    outputConditional,
    outputStatements,
    asyncDone,
    resolved,
    contextResolved,
    outputResolved,
    mapped,
    restObserved,
    restDone,
    restClassified,
    weakValues,
    waitedColor,
    waitedDoneColor,
    spreadDone,
    spreadParameters,
    spreadNoted,
    spreadObserved,
  );
}

type Numbers = PollOutcome<number[]> | DeadlineOutcome;

/**
 * Compile-only poll assertions for array and tuple results: the inferred overload captures a
 * callback's result as a `const` type parameter, which makes an array literal a readonly tuple, and
 * still accepts it against array and tuple schemas and an array `noteSchema`, in both forms. A
 * wrong element type is still rejected. Never execute this function.
 */
export async function pollArrays(ctx: WorkflowContext, ready: boolean): Promise<void> {
  const poll = { input: null, every: 1_000, timeoutMs: 60_000 };
  const argv: [string, ...string[]] = ['gh', 'pr', 'checks'];
  const command = { command: argv, output: z.object({ ok: z.boolean() }) };
  const numbers = { ...poll, schema: z.array(z.number()) };
  const nested = { ...poll, schema: z.object({ ids: z.array(z.string()) }) };
  const pair = { ...poll, schema: z.tuple([z.string(), z.number()]) };
  const listed = { ...poll, schema: z.number(), noteSchema: z.array(z.string()) };
  const observedArray: Numbers = await ctx.poll('observed-array', {
    ...numbers,
    observe: async () => (ready ? { done: true, value: [1, 2] } : { done: false }),
  });
  const doneArray: Numbers = await ctx.poll('done-array', {
    ...numbers,
    ...command,
    done: () => (ready ? { done: true, value: [1, 2] } : { done: false }),
  });
  const contextArray: Numbers = await ctx.poll('context-array', {
    ...numbers,
    observe: async (context) => ({ done: true, value: [context.previous.checks] }),
  });
  const observedNested = await ctx.poll('observed-nested', {
    ...nested,
    observe: async () => {
      if (ready) return { done: true, value: { ids: ['a', 'b'] } };
      return { done: false };
    },
  });
  const doneNested = await ctx.poll('done-nested', {
    ...nested,
    ...command,
    done: (output) => (output.ok ? { done: true, value: { ids: ['a'] } } : { done: false }),
  });
  const observedPair = await ctx.poll('observed-pair', {
    ...pair,
    observe: async () => ({ done: true, value: ['a', 1] }),
  });
  const donePair = await ctx.poll('done-pair', {
    ...pair,
    ...command,
    done: () => ({ done: true, value: ['a', 1] }),
  });
  await ctx.poll('observed-note', {
    ...listed,
    observe: async () => (ready ? { done: true, value: 1 } : { done: false, note: ['a', 'b'] }),
  });
  await ctx.poll('done-note', {
    ...listed,
    ...command,
    done: () => (ready ? { done: true, value: 1 } : { done: false, note: ['a', 'b'] }),
  });
  // Without noteSchema a note is any JSON value, readonly literals included.
  await ctx.poll('json-note', {
    ...numbers,
    observe: async () => ({ done: false, note: [1, { ids: ['a'] }] }),
  });
  // The outcome keeps the schema's own (mutable) types: the runtime parses the value with schema.
  const ids: { ids: string[] } | undefined =
    observedNested.by === 'poll' ? observedNested.value : undefined;
  const pairs: [string, number] | undefined = donePair.by === 'poll' ? donePair.value : undefined;
  // Each rejected call fits on one line, as in polls().
  // @ts-expect-error A string element does not match a number array schema.
  await ctx.poll('strings', { ...numbers, observe: async () => ({ done: true, value: ['x'] }) });
  // @ts-expect-error A string element does not match a number array schema.
  await ctx.poll('str', { ...numbers, ...command, done: () => ({ done: true, value: ['x'] }) });
  // @ts-expect-error A nested element must match its array schema.
  await ctx.poll('nest', { ...nested, observe: async () => ({ done: true, value: { ids: [1] } }) });
  // @ts-expect-error A tuple's elements must match in order.
  await ctx.poll('pair-wrong', { ...pair, observe: async () => ({ done: true, value: [1, 'a'] }) });
  // @ts-expect-error A tuple's length must match.
  await ctx.poll('pair', { ...pair, observe: async () => ({ done: true, value: ['a', 1, 2] }) });
  // @ts-expect-error The note's elements must match noteSchema.
  await ctx.poll('note-wrong', { ...listed, observe: async () => ({ done: false, note: [1] }) });
  // @ts-expect-error The note's elements must match noteSchema.
  await ctx.poll('note', { ...listed, ...command, done: () => ({ done: false, note: [1] }) });
  keep(observedArray, doneArray, contextArray, doneNested, observedPair, ids, pairs);
}
