import { z } from 'zod';
import { codexEffortValues } from './agent-controls.js';
import type { ResolvedRole, ProfileOverride } from './profiles-model.js';
import { retryOnSchema } from './step-error.js';

import type {
  AttemptPolicy,
  CodexOptions,
  ExecutionPolicy,
  PolicyOverride,
  AgentRetryPolicy,
} from './model.js';
export type { AttemptPolicy, ExecutionPolicy, PolicyOverride } from './model.js';
import { jsonValue } from './json.js';
import { validateStepId } from './identity.js';
import { legacyEffort, rejectRenamedEffort } from './effort-compat.js';

const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const duration = positive.max(2_147_483_647);
/** Shared retry validation; defaults are resolved by the runtime. @internal */
export const retryPolicySchema = z.strictObject({
  maxAttempts: positive,
  delayMs: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  on: z.array(retryOnSchema).optional(),
});
/** The same for an agent call, which also says what becomes of the last session. @internal */
export const agentRetryPolicySchema = retryPolicySchema.extend({
  session: z.enum(['continue', 'fresh']).optional(),
});
const limits = {
  timeoutMs: duration.optional(),
  idleTimeoutMs: duration.optional(),
  maxTurns: positive.optional(),
  maxBudgetUsd: z.number().positive().optional(),
  retry: agentRetryPolicySchema.optional(),
};
const codexEffort = z.enum(codexEffortValues);
const streaming = {
  maxRetainedBytes: positive.max(2_147_483_647).optional(),
  maxStreamBytes: positive.optional(),
  maxTranscriptBytes: positive.min(128).optional(),
  transcripts: z.enum(['on', 'on-failure', 'off']).optional(),
};
/** Checkpoint and adapter policy validator. @internal */
export const executionPolicySchema = z.strictObject({
  ...limits,
  ...streaming,
  maxOutputBytes: positive.optional(),
  killGraceMs: duration.optional(),
  binary: z.string().min(1).optional(),
});
/** Shared CLI, runtime, and checkpoint rule validator. @internal */
export const policyOverrideSchema = z
  .strictObject({
    match: z
      .string()
      .min(1)
      .max(512)
      .regex(/^[a-zA-Z0-9_./:*-]+$/u)
      .optional(),
    kind: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,31}$/u)
      .refine((name) => name !== 'sleep', 'Sleep does not accept execution overrides.')
      .optional(),
    maxOutputBytes: positive.max(2_147_483_647).optional(),
    ...streaming,
    ...limits,
    model: z.string().min(1).optional(),
    // Codex-only: claude, step and exec rules reject it, and unscoped rules skip other kinds.
    effort: codexEffort.optional(),
  })
  .superRefine((rule, context) => {
    const invalid =
      rule.kind === 'step'
        ? [
            'timeoutMs',
            'idleTimeoutMs',
            'maxTurns',
            'maxBudgetUsd',
            'model',
            'effort',
            'maxOutputBytes',
          ]
        : rule.kind === 'exec'
          ? ['idleTimeoutMs', 'maxTurns', 'maxBudgetUsd', 'model', 'effort']
          : rule.kind === 'codex'
            ? ['maxTurns', 'maxBudgetUsd']
            : rule.kind === 'claude'
              ? ['effort']
              : [];
    if (rule.kind === 'step' || rule.kind === 'exec') invalid.push(...Object.keys(streaming));
    for (const key of invalid) {
      if (Reflect.get(rule, key) !== undefined)
        context.addIssue({
          code: 'custom',
          path: [key],
          message: `Does not apply to ${String(rule.kind)} steps`,
        });
    }
    if ((rule.kind === 'step' || rule.kind === 'exec') && rule.retry?.session !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['retry', 'session'],
        message: `Does not apply to ${rule.kind} steps`,
      });
  });

/** Saved rules: rules written before #341 spell the Codex effort reasoningEffort. @internal */
export const storedPolicyOverrideSchema: z.ZodType<z.output<typeof policyOverrideSchema>> =
  z.preprocess(legacyEffort, policyOverrideSchema);

/** Validate all rules before workflow effects, including authorization of model changes. @internal */
export function validatePolicy(value: unknown, allowModelOverride: boolean): PolicyOverride[] {
  if (Array.isArray(value))
    value.forEach((rule: unknown, index) => {
      rejectRenamedEffort(`Invalid execution policy rule ${String(index)}`, rule);
    });
  const parsed = z.array(policyOverrideSchema).safeParse(jsonValue(value));
  if (!parsed.success) throw new Error(`Invalid execution policy: ${parsed.error.message}`);
  if (
    !allowModelOverride &&
    parsed.data.some((rule) => rule.model !== undefined || rule.effort !== undefined)
  )
    throw new Error(
      'Model and effort policy overrides require allowModelOverride (--allow-model-override).',
    );
  return parsed.data as PolicyOverride[];
}

/**
 * Match a step ID against the glob syntax policy rules and fork invalidation use: `*` matches
 * within one `/` segment and `**` across segments.
 */
export function matchesStepGlob(pattern: string, id: string): boolean {
  let expression = '^';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern.charAt(i);
    if (char === '*' && pattern[i + 1] === '*') {
      i++;
      if (pattern[i + 1] === '/') {
        expression += '(?:.*/)?';
        i++;
      } else expression += '.*';
    } else if (char === '*') expression += '[^/]*';
    else expression += char === '.' ? '\\.' : char;
  }
  return new RegExp(`${expression}$`, 'u').test(id);
}

/** The per-harness agent limits: Claude's turn and spend caps, or Codex's effort. */
const claudeLimitKeys = ['maxTurns', 'maxBudgetUsd'] as const;

/**
 * The harness-specific limit keys an agent call records and passes on: `effort` for Codex,
 * `maxTurns` and `maxBudgetUsd` for Claude, and for a registered harness whichever of `maxTurns`
 * and `maxBudgetUsd` its options schema declares (`optionKeys` are that schema's top-level keys).
 * Keying on the registration rather than the adapter keeps records independent of whether an
 * adapter is available, as on replay or under rehearsal. Effort stays Codex-only. @internal
 */
export function agentLimitKeys(harness: string, optionKeys: readonly string[]): readonly string[] {
  if (harness === 'codex') return ['effort'];
  if (harness === 'claude') return claudeLimitKeys;
  return claudeLimitKeys.filter((key) => optionKeys.includes(key));
}

/**
 * Resolve policy without importing any adapter into the core. `limitKeys` lists the harness-specific
 * agent limits that apply (see {@link agentLimitKeys}); its default treats every non-Codex agent kind
 * like Claude. Other keys such as `timeoutMs`, `model`, output limits and retry are unaffected.
 * @internal
 */
export function resolvePolicy(
  id: string,
  kind: string,
  callSite: {
    readonly [K in keyof Omit<PolicyOverride, 'match' | 'kind'>]?: PolicyOverride[K] | undefined;
  },
  defaults: ExecutionPolicy,
  overrides: readonly PolicyOverride[],
  matched: Set<number>,
  profile?: ResolvedRole,
  profileOverrides: readonly ProfileOverride[] = [],
  limitKeys: readonly string[] = kind === 'codex' ? ['effort'] : claudeLimitKeys,
): AttemptPolicy {
  const agent = !['step', 'sleep', 'exec'].includes(kind);
  validateStepId(id);
  executionPolicySchema.parse(defaults);
  const retrySchema = agent ? agentRetryPolicySchema : retryPolicySchema;
  if (callSite.retry !== undefined && !retrySchema.safeParse(callSite.retry).success)
    throw new Error(
      `Retry policy requires positive integer maxAttempts, a nonnegative finite delayMs, ${agent ? "valid error kinds in on, and 'continue' or 'fresh' as session" : 'and valid error kinds in on'}.`,
    );
  const policy: AttemptPolicy['policy'] = {
    retry: { maxAttempts: 1, delayMs: 100 },
  };
  const sources: Record<string, string> = {
    'retry.maxAttempts': 'runtime',
    'retry.delayMs': 'runtime',
  };
  if (agent) {
    Object.assign(policy, { transcripts: 'on', maxTranscriptBytes: 64 * 1024 * 1024 });
    sources['transcripts'] = 'runtime';
    sources['maxTranscriptBytes'] = 'runtime';
  }
  // Only the call limits a local step. A rule without a kind has always left them alone.
  if (kind === 'step' && callSite.timeoutMs !== undefined) {
    if (!duration.safeParse(callSite.timeoutMs).success)
      throw new Error('A step timeoutMs must be a positive integer of at most 2147483647.');
    Object.assign(policy, { timeoutMs: callSite.timeoutMs });
    sources['timeoutMs'] = 'call-site';
  }
  let requestedModel: string | null = null;
  let effort: CodexOptions['effort'] | null = null;
  const applicable = new Set<string>(['retry']);
  if (agent) {
    for (const key of [
      'timeoutMs',
      'idleTimeoutMs',
      'model',
      'maxOutputBytes',
      'killGraceMs',
      'binary',
      ...Object.keys(streaming),
    ])
      applicable.add(key);
    for (const key of limitKeys) applicable.add(key);
  }
  if (kind === 'exec') {
    applicable.add('timeoutMs');
    applicable.add('maxOutputBytes');
  }
  const apply = (
    values: {
      readonly [K in keyof (ExecutionPolicy & PolicyOverride)]?:
        (ExecutionPolicy & PolicyOverride)[K] | undefined;
    },
    source: string,
  ): void => {
    if (agent && values.maxOutputBytes !== undefined && values.maxRetainedBytes === undefined) {
      Object.assign(policy, { maxRetainedBytes: values.maxOutputBytes });
      sources['maxRetainedBytes'] = source;
    }
    for (const [key, value] of Object.entries(values) as [string, unknown][]) {
      if (value === undefined || !applicable.has(key)) continue;
      if (key === 'retry') {
        for (const [field, limit] of Object.entries(value as AgentRetryPolicy) as [
          string,
          AgentRetryPolicy[keyof AgentRetryPolicy] | undefined,
        ][]) {
          // A rule without a kind also meets steps and commands, which have no session.
          if (limit === undefined || (field === 'session' && !agent)) continue;
          Object.assign(policy.retry, { [field]: limit });
          sources[`retry.${field}`] = source;
        }
      } else {
        if (key === 'model') requestedModel = value as string;
        else if (key === 'effort') effort = value as CodexOptions['effort'];
        else {
          Object.assign(policy, { [key]: value });
          if (key === 'maxRetainedBytes') {
            Object.assign(policy, { maxOutputBytes: value });
            sources['maxOutputBytes'] = source;
          }
        }
        sources[key] = source;
      }
    }
  };
  apply(defaults, kind === 'exec' ? 'runtime' : 'harness');
  if (profile) apply(profile, `profile:${profile.name}`);
  apply(callSite, 'call-site');
  if (profile)
    profileOverrides.forEach((rule, index) => {
      if (rule.profile === '*' || rule.profile === profile.name)
        apply(rule, `profile-override:${String(index)}`);
    });
  if (kind !== 'sleep')
    overrides.forEach((rule, index) => {
      if (
        (rule.kind === undefined || rule.kind === kind) &&
        matchesStepGlob(rule.match ?? '**', id)
      ) {
        matched.add(index);
        apply(rule, `override:${String(index)}`);
      }
    });
  if (agent && policy.maxRetainedBytes !== undefined) {
    Object.assign(policy, { maxOutputBytes: policy.maxRetainedBytes });
    sources['maxOutputBytes'] = sources['maxRetainedBytes'] ?? 'harness';
  }
  return {
    policy,
    sources,
    requestedModel,
    effort,
    ...(profile ? { profile: profile.name } : {}),
  };
}
