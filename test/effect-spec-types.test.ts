// Type-level contract for constructing a fresh durable effect (#828). Typecheck
// (`npm run typecheck`) is the assertion: `expectTypeOf` pins the metadata every kind requires, by name
// and type, and the names it allows; `@ts-expect-error` marks rejected specifications. Every rejected
// object is held in a variable first, where excess-property checks do not apply.
import { expect, expectTypeOf, it } from 'vitest';

import { z } from '../src/index.js';
import type { EffectSpec } from '../src/workflow/runtime/effect-spec.js';
import type { ExecSummary } from '../src/workflow/runtime/exec-model.js';
import type { StepIdentity } from '../src/workflow/runtime/identity.js';
import type {
  AttemptPolicy,
  ErrorMode,
  JsonInput,
  JsonValue,
  StepDefinition,
} from '../src/workflow/runtime/model.js';
import type { RequestSummary } from '../src/workflow/runtime/observability-model.js';
import type { StepRecord } from '../src/workflow/runtime/record.js';

type Spec = EffectSpec<null, 'throw'>;
type FreshKind = Spec['kind'];

const schema = z.null();
const execution: AttemptPolicy = {
  policy: { retry: { maxAttempts: 1, delayMs: 100 } },
  sources: {},
  requestedModel: null,
  effort: null,
};
const base = { id: 'effect', schema, execution, action: () => null };
const identity = { kind: 'digest' };
const request: RequestSummary = {
  harness: 'claude',
  model: null,
  profile: null,
  limits: {
    timeoutMs: null,
    maxTurns: null,
    maxBudgetUsd: null,
    sandbox: null,
    killGraceMs: null,
  },
  tools: null,
  cwd: '/repo',
  structured: false,
  promptSha256: 'digest',
  promptPreview: 'prompt',
};
const exec: ExecSummary = {
  command: ['true'],
  cwd: '/repo',
  envSha256: 'digest',
  inheritEnv: true,
  inputSha256: 'digest',
  okExitCodes: [0],
  structured: false,
};
const local: StepDefinition<null> = { input: null, schema, run: () => null };

/** A valid value for every field that only some kinds take. */
const fields = {
  dependencies: null,
  identity,
  identitySchema: schema,
  request,
  legacyDependencies: null,
  legacySchema: schema,
  exec,
  meta: { label: 'x' },
  local,
  wakeAt: 0,
  onError: 'throw' as const,
  isolation: { value: {}, cwd: '/repo' },
  rehearsalSynthesized: true,
  unresolvedPath: new Error('ENOTDIR'),
};

/** The least each kind can be constructed from. */
const minimal = {
  agent: {
    ...base,
    kind: 'agent',
    dependencies: null,
    identity,
    request,
    legacyDependencies: null,
    legacySchema: schema,
  },
  exec: { ...base, kind: 'exec', identity, exec },
  step: { ...base, kind: 'step', dependencies: null, local },
  'read-file': { ...base, kind: 'read-file', identity },
  'write-file': { ...base, kind: 'write-file', identity },
  merge: { ...base, kind: 'merge', dependencies: null },
  worktree: { ...base, kind: 'worktree', dependencies: null },
  sleep: { ...base, kind: 'sleep', dependencies: 5, wakeAt: 5 },
} satisfies { readonly [K in FreshKind]: Extract<Spec, { readonly kind: K }> };

/** The runner's `effect()` signature, without its behavior. */
function construct<T, TMode extends ErrorMode = 'throw'>(spec: EffectSpec<T, TMode>): string {
  return spec.kind;
}

type Fields = typeof fields;
type Minimal = typeof minimal;
/**
 * Fields whose removal from the least specification of `K` makes it unassignable, with the type `K`
 * declares: a field widened to accept undefined or null is still required, but supplies nothing.
 */
type RequiredFields<K extends FreshKind> = {
  -readonly [
    F in keyof Fields & keyof Minimal[K] as Omit<Minimal[K], F> extends Spec ? never : F
  ]: Extract<Spec, { readonly kind: K }>[F];
};
/** Fields that can be added to the least specification of `K`; every other field is refused. */
type OptionalFields<K extends FreshKind> = {
  [F in Exclude<keyof Fields, keyof Minimal[K]>]: Minimal[K] & Pick<Fields, F> extends Spec
    ? F
    : never;
}[Exclude<keyof Fields, keyof Minimal[K]>];

it('constructs every fresh kind, and only those', () => {
  expect([
    construct(minimal.agent),
    construct(minimal.exec),
    construct(minimal.step),
    construct(minimal['read-file']),
    construct(minimal['write-file']),
    construct(minimal.merge),
    construct(minimal.worktree),
    construct(minimal.sleep),
  ]).toEqual(Object.keys(minimal));

  // Records keep the original format-one kinds, and questions and waits register their own.
  expectTypeOf<Exclude<StepRecord['kind'], FreshKind>>().toEqualTypeOf<
    'claude' | 'codex' | 'ask' | 'wait'
  >();
  const claude = { ...minimal.agent, kind: 'claude' as const };
  // @ts-expect-error a historical kind is never constructed.
  construct(claude);
  const ask = { ...base, kind: 'ask' as const, dependencies: null };
  // @ts-expect-error a question does not go through effect().
  construct(ask);
});

it('pins what each kind requires and allows, and refuses every other field', () => {
  // Complete: a new field that only some kinds take must join `fields`, and so this table.
  expectTypeOf<keyof Fields>().toEqualTypeOf<
    Exclude<keyof Spec, keyof typeof base | 'kind' | 'phase'>
  >();
  expectTypeOf<{
    [K in FreshKind]: { required: RequiredFields<K>; optional: OptionalFields<K> };
  }>().toEqualTypeOf<{
    agent: {
      required: {
        dependencies: JsonInput;
        identity: StepIdentity;
        request: RequestSummary;
        legacyDependencies: JsonValue;
        legacySchema: z.ZodType;
      };
      optional: 'onError' | 'isolation' | 'rehearsalSynthesized';
    };
    exec: {
      required: { identity: StepIdentity; exec: ExecSummary };
      optional: 'meta' | 'onError' | 'isolation' | 'rehearsalSynthesized';
    };
    step: {
      required: { dependencies: JsonInput; local: StepDefinition<null> };
      optional: 'onError' | 'isolation' | 'rehearsalSynthesized';
    };
    'read-file': {
      required: { identity: StepIdentity };
      optional: 'onError' | 'unresolvedPath';
    };
    'write-file': {
      required: { identity: StepIdentity };
      optional: 'onError' | 'unresolvedPath';
    };
    merge: {
      required: { dependencies: JsonInput };
      optional: 'identitySchema' | 'onError' | 'rehearsalSynthesized';
    };
    worktree: { required: { dependencies: JsonInput }; optional: 'rehearsalSynthesized' };
    sleep: { required: { dependencies: JsonInput; wakeAt: number }; optional: never };
  }>();
});

it('rejects a specification without the metadata of its kind', () => {
  const { dependencies, legacyDependencies, legacySchema } = fields;
  const agent = {
    ...base,
    kind: 'agent' as const,
    dependencies,
    identity,
    legacyDependencies,
    legacySchema,
  };
  // @ts-expect-error an agent call needs its request summary.
  construct(agent);
  const nullRequest = { ...agent, request: null };
  // @ts-expect-error null is not a request summary.
  construct(nullRequest);
  const command = { ...base, kind: 'exec' as const, identity };
  // @ts-expect-error a command needs its exec summary.
  construct(command);
  const nullExec = { ...command, exec: null };
  // @ts-expect-error null is not an exec summary.
  construct(nullExec);
  const step = { ...base, kind: 'step' as const, dependencies };
  // @ts-expect-error a local step needs its definition.
  construct(step);
  const nullLocal = { ...step, local: null };
  // @ts-expect-error null is not a step definition.
  construct(nullLocal);
  const readFile = { ...base, kind: 'read-file' as const };
  // @ts-expect-error a read needs the identity naming its path.
  construct(readFile);
  const writeFile = { ...base, kind: 'write-file' as const };
  // @ts-expect-error a write needs the identity naming its path and content.
  construct(writeFile);
  const merge = { ...base, kind: 'merge' as const };
  // @ts-expect-error a merge needs its inputs as dependencies.
  construct(merge);
  const worktree = { ...base, kind: 'worktree' as const };
  // @ts-expect-error a worktree needs its settings as dependencies.
  construct(worktree);
  const sleep = { ...base, kind: 'sleep' as const, dependencies: 5 };
  // @ts-expect-error a sleep needs its deadline.
  construct(sleep);
  const nullDeadline = { ...sleep, wakeAt: null };
  // @ts-expect-error null is not a deadline.
  construct(nullDeadline);
});

it("rejects another kind's metadata", () => {
  const agent = { ...minimal.agent, exec };
  // @ts-expect-error an agent call has no exec summary.
  construct(agent);
  const command = { ...minimal.exec, request };
  // @ts-expect-error a command has no agent request.
  construct(command);
  const step = { ...minimal.step, wakeAt: 5 };
  // @ts-expect-error a local step has no deadline.
  construct(step);
  const readFile = { ...minimal['read-file'], dependencies: null };
  // @ts-expect-error a read is identified by `identity` alone.
  construct(readFile);
  const writeFile = { ...minimal['write-file'], local };
  // @ts-expect-error a write has no local definition.
  construct(writeFile);
  const merge = { ...minimal.merge, isolation: fields.isolation };
  // @ts-expect-error a merge does not run inside worktree isolation.
  construct(merge);
  const worktree = { ...minimal.worktree, onError: 'return' as const };
  // @ts-expect-error a worktree handle has no settled form.
  construct(worktree);
  const sleep = { ...minimal.sleep, request };
  // @ts-expect-error a sleep has no agent request.
  construct(sleep);
  const undefinedRequest = { ...minimal.sleep, request: undefined };
  // @ts-expect-error the field must be absent, not undefined.
  construct(undefinedRequest);
});
