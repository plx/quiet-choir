import {
  commonControlFields,
  claudeControlFields,
  codexControlFields,
  exposedToolSchema,
  validateExtraArgs,
  validateConfig,
  instructionConfig,
  validateClaudeSettings,
  rejectBypass,
} from './agent-controls.js';
import type { AnswerBy, ClaudeOptions, CodexOptions } from './model.js';
import { z } from 'zod';

import { agentRetryPolicySchema } from './policy.js';
import { environmentEdits } from './agent-environment.js';
import { resolveIsolation } from './agent-isolation.js';
import { throwOnSchema } from './step-error.js';
import { rejectRenamedEffort } from './effort-compat.js';

/** Validation for {@link AnswerBy}. @internal */
export const answerBySchema = z.enum(['report', 'native'] satisfies readonly AnswerBy[]);

const positiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const shared = {
  ...commonControlFields,
  prompt: z.string(),
  profile: z.string().min(1).optional(),
  onError: z.enum(['throw', 'return']).optional(),
  throwOn: throwOnSchema.optional(),
  model: z.string().optional(),
  cwd: z.string().optional(),
  timeoutMs: positiveInteger.max(2_147_483_647, 'must not exceed 2147483647ms').optional(),
  idleTimeoutMs: positiveInteger.max(2_147_483_647, 'must not exceed 2147483647ms').optional(),
  retry: agentRetryPolicySchema.optional(),
  answerBy: answerBySchema.optional(),
};

/** Validate explicit Claude options without supplying CliHarness defaults. */
export const claudeOptionsSchema: z.ZodType = z.strictObject({
  ...shared,
  ...claudeControlFields,
  tools: z.array(exposedToolSchema).optional(),
  allowedTools: z.array(z.string()).optional(),
  maxTurns: positiveInteger.optional(),
  maxBudgetUsd: z.number().positive().optional(),
});

/** Validate explicit Codex options without supplying CliHarness defaults. */
export const codexOptionsSchema: z.ZodType = z.strictObject({
  ...shared,
  sandbox: z.enum(['read-only', 'workspace-write']).optional(),
  ...codexControlFields,
  skipGitRepoCheck: z.boolean().optional(),
  structuredOutput: z.enum(['strict', 'compat']).optional(),
});

/**
 * Validate built-in Claude or Codex options with the same rules the runtime applies before a
 * checkpoint is created. Throws a descriptive error (redacting environment values) when invalid.
 * Pass `resolved: false` for authored options that profile defaults have not been merged into yet.
 */
export function validateAgentOptions(
  harness: 'claude' | 'codex',
  options: unknown,
  resolved = true,
): void {
  rejectRenamedEffort(`Invalid ${harness} options`, options);
  const result = (harness === 'claude' ? claudeOptionsSchema : codexOptionsSchema).safeParse(
    options,
  );
  if (!result.success) {
    const details = result.error.issues.map((issue) => {
      const path = issue.path.map(String).join('.') || 'options';
      if (issue.code === 'unrecognized_keys')
        return `${path}: Unrecognized key(s) ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}`;
      let value: unknown = options;
      for (const key of issue.path)
        value = value !== null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
      const rendered =
        issue.path[0] === 'env'
          ? '<redacted>'
          : typeof value === 'string'
            ? JSON.stringify(value)
            : String(value);
      return `${path}: ${issue.message} (got ${rendered})`;
    });
    throw new Error(`Invalid ${harness} options: ${details.join('; ')}`);
  }
  const controls = options as ClaudeOptions & CodexOptions;
  environmentEdits(controls.env);
  const isolation = resolveIsolation(controls).isolation;
  validateExtraArgs(harness, controls.extraArgs ?? []);
  if (harness === 'codex') {
    if (
      controls.networkAccess !== undefined &&
      controls.sandbox !== 'workspace-write' &&
      (resolved || controls.sandbox !== undefined)
    )
      throw new Error('networkAccess requires sandbox workspace-write.');
    if (
      (resolved || controls.isolation === 'restricted') &&
      isolation === 'restricted' &&
      controls.harnessProfile !== undefined
    )
      throw new Error(
        'harnessProfile selects a Codex user-config profile, which restricted isolation skips; select inherit or use config.',
      );
    // inherit loads config.toml, which can carry its own instructions; a private home drops it.
    if (controls.instructions === 'none' && isolation === 'inherit')
      throw new Error(
        "instructions 'none' requires restricted isolation; inherit loads CODEX_HOME configuration.",
      );
    validateConfig(
      controls.config ?? {},
      controls.instructions === 'none' ? instructionConfig : {},
    );
  } else {
    if (
      (resolved || controls.isolation === 'restricted') &&
      isolation === 'restricted' &&
      controls.strictMcpConfig === false
    )
      throw new Error(
        'restricted isolation requires strictMcpConfig; select inherit to load other MCP sources.',
      );
    validateClaudeSettings(controls.settings ?? {});
    rejectBypass(controls.agents ?? {});
    rejectBypass(controls.settings ?? {});
  }
}

/**
 * Why a built-in harness cannot review with these options, or undefined when it can. Each named
 * option would be dropped without a word, or would change what the reviewer may do or load
 * (ADR 0072). @internal
 */
export function reviewOptionProblem(
  harness: 'claude' | 'codex',
  options: ClaudeOptions | CodexOptions,
): string | undefined {
  if (harness === 'claude') {
    const claude = options as ClaudeOptions;
    for (const key of ['systemPrompt', 'appendSystemPrompt', 'agent', 'agents'] as const)
      if (claude[key] !== undefined)
        return `a Claude review takes no ${key}, because its reviewer has instructions of its own; pass the text as focus. The role std.roles.NativeReviewer is made for a review.`;
    if (claude.permissionMode !== undefined && claude.permissionMode !== 'dontAsk')
      return `a Claude review runs in permission mode dontAsk, in which its reviewer can only read, not in ${claude.permissionMode}.`;
    if (claude.onPermissionDenied === 'fail')
      return "a Claude review takes no onPermissionDenied 'fail': a reviewer that was refused a command can still finish its review. The refusals become a warning.";
    const needed = claude.disallowedTools?.find((rule) =>
      /^(?:Bash(?:\(\*?\))?|Skill(?:\(.*\))?)$/u.test(rule),
    );
    return needed === undefined
      ? undefined
      : `a Claude review needs the tools Bash and Skill; take ${needed} out of disallowedTools.`;
  }
  const { images, config } = options as CodexOptions;
  if (resolveIsolation(options).isolation === 'inherit')
    return "a Codex review takes no isolation 'inherit': it runs in a private CODEX_HOME without config.toml.";
  if (images?.length) return 'a Codex review takes no images.';
  for (const [key, use] of [
    ['developer_instructions', 'pass the text as focus'],
    ['review_model', 'set model'],
  ] as const)
    if (Object.hasOwn(config ?? {}, key))
      return `a review sets Codex config ${key} itself; ${use}.`;
  return undefined;
}

/** Copy data descriptors while omitting undefined top-level options and the live output schema. @internal */
export function optionData(options: object, structured: boolean): object {
  const descriptors = Object.getOwnPropertyDescriptors(options);
  for (const key of Reflect.ownKeys(descriptors)) {
    const descriptor = Reflect.get(descriptors, key) as PropertyDescriptor | undefined;
    if (
      (structured && key === 'schema') ||
      (descriptor && 'value' in descriptor && descriptor.value === undefined)
    )
      Reflect.deleteProperty(descriptors, key);
  }
  return Object.create(Object.getPrototypeOf(options) as object | null, descriptors) as object;
}
