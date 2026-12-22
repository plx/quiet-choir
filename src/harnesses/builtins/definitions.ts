import type { BuiltInHarnesses } from '../../workflow/runtime/harness-model.js';
import type { z } from 'zod';
import { defineHarness } from '../definition.js';
import type { AgyOptions } from './agy-options.js';
import type { ClaudeOptions } from './claude-options.js';
import type { CodexOptions } from './codex-options.js';
import { agyCapabilityKeys, claudeCapabilityKeys, codexCapabilityKeys } from './capability-keys.js';
import {
  agyOptionsSchema,
  claudeOptionsSchema,
  codexOptionsSchema,
} from '../../workflow/runtime/options.js';
import { controlAccess, toolAccess } from '../../workflow/runtime/profiles.js';

/** Pure Claude contract; execution adapters are supplied outside the workflow core. */
export const claudeDefinition: BuiltInHarnesses['claude'] = defineHarness({
  name: 'claude',
  revision: 1,
  options: claudeOptionsSchema as z.ZodType<ClaudeOptions>,
  capabilities: { structuredOutput: 'native', sandbox: false, sessionResume: false },
  policy: ['timeoutMs', 'idleTimeoutMs', 'maxTurns', 'maxBudgetUsd', 'retry'],
  capabilityKeys: claudeCapabilityKeys,
  access: (options) => toolAccess(options.tools ?? []),
});

/** Pure Codex contract; adapter-native defaults never enter the registration schema. */
export const codexDefinition: BuiltInHarnesses['codex'] = defineHarness({
  name: 'codex',
  revision: 1,
  options: codexOptionsSchema as z.ZodType<CodexOptions>,
  capabilities: { structuredOutput: 'native', sandbox: true, sessionResume: false },
  policy: ['timeoutMs', 'idleTimeoutMs', 'retry'],
  capabilityKeys: codexCapabilityKeys,
  access: (options) => (options.sandbox === 'workspace-write' ? 'write' : 'read'),
});

/** Pure Antigravity CLI contract; execution adapters are supplied outside the workflow core. */
export const agyDefinition: BuiltInHarnesses['agy'] = defineHarness({
  name: 'agy',
  revision: 1,
  options: agyOptionsSchema as z.ZodType<AgyOptions>,
  capabilities: { structuredOutput: 'native', sandbox: true, sessionResume: false },
  policy: ['timeoutMs', 'idleTimeoutMs', 'retry'],
  capabilityKeys: agyCapabilityKeys,
  access: (options) => controlAccess('agy', options),
});
