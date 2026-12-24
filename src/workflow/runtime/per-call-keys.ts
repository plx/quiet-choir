// An import-free leaf: model.ts derives the public PerCallOnlyKey type from this tuple, so it is in
// the Node-free authoring closure, and `bind` and rosters read the same tuple at runtime. The
// published declarations name the tuple, so it must not carry the tag that stripInternal removes: a
// consumer would see a missing export, or a silent `any` under skipLibCheck. It stays out of
// src/index.ts.

/**
 * Option keys that only a call may set (ADR 0063 section 1). `bind` rejects them and a roster entry
 * cannot set them. `addDirs`, `timeoutMs` and `idleTimeoutMs` are not here: they may be set on both
 * sides.
 */
export const perCallOnlyKeys = [
  'prompt',
  'schema',
  'cwd',
  'worktree',
  'onError',
  'throwOn',
  'retry',
  'answerBy',
  'images',
] as const;
