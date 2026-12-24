// An import-free leaf, so defineHarness and the profile resolver read one list without a cycle.

/**
 * The resource limits a role owns. Launch policy (`--profile Name.limit=`, `--policy`) may change
 * them on any resume, so a registered harness cannot list one in `capabilityKeys`. @internal
 */
export const roleLimitKeys = ['timeoutMs', 'idleTimeoutMs', 'maxTurns', 'maxBudgetUsd'] as const;

/**
 * Registered-harness options that a roster entry's options (or `defaults.harnesses.<name>`) cannot
 * set: the prompt and role selection, per-call placement and error handling, and the limits, which
 * an entry sets as role limits. Such a key never reaches a capability manifest: `defineHarness`
 * refuses all of them in `sensitiveOptions`, and the limits and `profile` in `capabilityKeys`.
 * @internal
 */
export const profileForbiddenHarnessOptions: readonly string[] = Object.freeze([
  'prompt',
  'profile',
  'cwd',
  'onError',
  'throwOn',
  'retry',
  'answerBy',
  'worktree',
  ...roleLimitKeys,
]);
