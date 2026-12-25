import type {
  AgentWorktreeOptions,
  MergeRefusal,
  MergeResult,
  WorktreeChange,
  WorktreeHandle,
} from './worktree-model.js';
import { z } from 'zod';

const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const oid = z.string().regex(oidPattern);
const text = z
  .string()
  .min(1)
  .refine((value) => !value.includes('\0'), 'NUL is not allowed');
/** @internal */
export const worktreeBaseSchema = z.union([text, z.strictObject({ commit: oid })]);
/** @internal */
export const worktreeHandleSchema = z.strictObject({ id: text, path: text, base: oid });
/** @internal */
export const worktreeCreateSchema = z.strictObject({ base: worktreeBaseSchema.optional() });
/** Checkout selection of a command or a local step, which has no legacy spelling. @internal */
export const commandWorktreeSchema = z.union(
  [z.literal(true), worktreeCreateSchema, worktreeHandleSchema],
  'Expected true, { base } or a ctx.worktree handle',
);
const agentWorktreeOptionsSchema = worktreeCreateSchema.extend({
  access: z.enum(['read', 'write']).optional(),
});
/**
 * Every accepted agent checkout selection: the public `true`, `{ base?, access? }` and handle forms,
 * plus the pre-#340 `'worktree'` string and `{ kind: 'worktree', base? }` object, which still run so
 * recorded checkpoints resume unchanged. @internal
 */
export const worktreeSelectionSchema = z.union([
  z.literal(true),
  z.literal('worktree'),
  agentWorktreeOptionsSchema,
  z.strictObject({ kind: z.literal('worktree'), base: worktreeBaseSchema.optional() }),
  worktreeHandleSchema,
]);
/** The pre-#340 checkout selections that `isolation` used to carry, still accepted at runtime. @internal */
export const legacyWorktreeIsolationSchema = z.union([
  z.literal('worktree'),
  z.strictObject({ kind: z.literal('worktree'), base: worktreeBaseSchema.optional() }),
  worktreeHandleSchema,
]);
/**
 * Canonical checkout selection of any isolated effect: a fresh per-attempt checkout, whose default
 * `access` is left out, or a shared handle. @internal
 */
export type ResolvedWorktree = AgentWorktreeOptions | WorktreeHandle;
/** Normalize any accepted (including legacy) checkout selection to its canonical form. @internal */
export function resolveWorktree(value: unknown): ResolvedWorktree {
  const selection = worktreeSelectionSchema.parse(value);
  if (selection === true || selection === 'worktree') return {};
  if ('id' in selection) return selection;
  return {
    ...(selection.base === undefined ? {} : { base: selection.base }),
    ...('access' in selection && selection.access === 'read' ? { access: 'read' } : {}),
  };
}
/** @internal */
export const worktreeChangeSchema = z.strictObject({
  base: oid,
  commit: oid.nullable(),
  ref: text.nullable(),
  files: z.array(
    z.strictObject({ path: text, status: z.enum(['added', 'modified', 'deleted', 'renamed']) }),
  ),
});
/** @internal */
export const worktreeStepSchema = worktreeChangeSchema.extend({
  path: text,
  handleId: text.nullable(),
});
/** Persisted worktree diagnostics, independent of agent output shape. */
export interface WorktreeStep {
  /** Original resolved commit, pinned before the first invocation. */
  base: string;
  /** Captured commit, or null when unchanged from base. */
  commit: string | null;
  /** Owned pin, or null when no new commit was needed. */
  ref: string | null;
  /** File changes relative to the original base. */
  files: WorktreeChange['files'];
  /** Disposable absolute checkout root. */
  path: string;
  /** Shared handle identity, or null for a fresh per-call checkout. */
  handleId: string | null;
}

/** @internal */
export const worktreeLedgerSchema = z.object({
  namespace: z.uuid(),
  repo: text,
  root: text,
  caches: z.record(
    text,
    z.object({
      path: text,
      stepId: text,
      attempt: z.number().int().positive(),
      state: z.enum(['planned', 'ready', 'removed']),
      outcome: z.enum(['running', 'completed', 'failed']),
      setupPaths: z.array(text).optional(),
      preparedPaths: z.array(text).optional(),
      // Revision 37 (#23).
      readTree: oid.optional(),
      created: z
        .object({ steps: z.array(z.enum(['files', 'hook'])), paths: z.array(text) })
        .optional(),
      preparing: z.literal(true).optional(),
      copied: z
        .object({ names: z.array(text), omitted: z.number().int().positive().optional() })
        .optional(),
    }),
  ),
  handles: z.record(
    text,
    z.object({
      handle: worktreeHandleSchema,
      latest: oid,
      ref: text,
    }),
  ),
  refs: z.record(text, oid),
});
/** Runtime-owned cache and ref ledger, serialized with the run. */
export interface WorktreeLedger {
  /** Unique per-run namespace, also distinct across separate state containers. */
  readonly namespace: string;
  /** Canonical source checkout root. */
  readonly repo: string;
  /** Canonical cache container, pinned on first live use. */
  readonly root: string;
  /** Owned directories keyed by their path digest. */
  readonly caches: Record<
    string,
    {
      /** Absolute checkout root. */
      readonly path: string;
      /** Latest effect that this cache was prepared for. */
      readonly stepId: string;
      /** Its attempt. A later one that goes on with the session of this one uses the cache as it is. */
      readonly attempt: number;
      /** Last saved directory lifecycle; inspect also checks current existence. */
      state: 'planned' | 'ready' | 'removed';
      /** Last effect outcome, used by automatic retention policy. */
      outcome: 'running' | 'completed' | 'failed';
      /**
       * Untracked paths that the latest preparation left (ignored files that were copied, the hook
       * `worktree.created` and `worktrees.setup`), relative to the checkout root (a new directory is
       * one entry); capture never stages them. Absent when there are none.
       */
      setupPaths?: readonly string[];
      /**
       * Everything Git ignores or does not track that preparation put in this shared checkout,
       * named as `git status --ignored=matching` does, relative to the checkout root. A snapshot
       * never contains it. Absent while a preparation runs: after one that did not finish, the next
       * preparation counts everything it finds, even if nothing prepares checkouts any more. So a
       * handle that was never prepared has an empty list. A per-call checkout has the list only for an
       * agent call that a later attempt may finish or go on with, and only until its files are captured.
       * For such a call the list also names what was uncommitted in the submodules before its agent
       * started, so that a later attempt does not take it for the agent's.
       */
      preparedPaths?: readonly string[];
      /**
       * The tree of a read-only call's checkout before its agent started, which the call must leave
       * as it is. Saved like the `preparedPaths` of a per-call checkout, and for the same reason.
       */
      readTree?: string;
      /**
       * Which of the steps that run once in a checkout have finished in this one, and every path they
       * left there, named as in `preparedPaths`. The reset of a shared checkout before an effect keeps
       * these paths. Absent when none has finished; then they run before the next effect. A per-call
       * checkout has it like its `preparedPaths`.
       */
      created?: {
        /** `files`: the ignored files were copied. `hook`: `worktree.created` succeeded. */
        readonly steps: readonly ('files' | 'hook')[];
        /** Relative to the checkout root, also the untracked ones inside a submodule. */
        readonly paths: readonly string[];
      };
      /**
       * The copying or the hook has started in this shared checkout, and the preparation has not
       * finished. The next effect makes the checkout again. In a checkout that an effect has used,
       * only these two count; in a new one `worktrees.setup` does as well.
       */
      preparing?: true;
      /** The ignored files that were copied into this checkout, by name, never their contents. */
      copied?: {
        /** Relative to the checkout root, at most 50. A whole ignored directory is one name. */
        readonly names: readonly string[];
        /** How many more there were. */
        readonly omitted?: number | undefined;
      };
    }
  >;
  /** Shared checkout identities and latest committed snapshots. */
  readonly handles: Record<
    string,
    {
      /** Stable JSON handle belonging to this run. */
      readonly handle: WorktreeHandle;
      /** Latest completed tree commit, including the original base when unchanged. */
      latest: string;
      /** Ref keeping that snapshot reachable. */
      ref: string;
    }
  >;
  /** Owned ref names and expected commit IDs; clean --refs uses compare-and-delete. */
  readonly refs: Record<string, string>;
}

/** Characters git cannot keep in an ident's name or email. */
const identUnsafe = /[\r\n\0<>]/u;
const identField = (field: string, blank: string) =>
  z
    .string()
    .refine((value) => value.trim() !== '', `${field} must not be ${blank}`)
    .refine(
      (value) => !identUnsafe.test(value),
      `${field} must not contain newlines, NUL or angle brackets`,
    );
/** @internal */
export const identitySchema = z.strictObject({
  name: identField('commit.author.name', 'empty'),
  email: identField('commit.author.email', 'empty'),
});
/** @internal */
export const mergeCommitSchema = z.strictObject({
  message: z
    .string()
    .refine((value) => value.trim() !== '', 'commit.message must contain non-whitespace text')
    .refine((value) => !value.includes('\0'), 'commit.message must not contain NUL'),
  author: z.union([z.enum(['quiet-choir', 'git-config']), identitySchema]).optional(),
});
/**
 * The merge result as step identity hashes it: frozen, so that a completed merge recorded before
 * `base` (#768) keeps its fingerprint. Results are validated with {@link mergeResultSchema}.
 * @internal
 */
export const mergeResultIdentitySchema = z.object({
  commit: oid,
  merged: z.array(oid),
  conflicts: z.array(z.object({ commit: oid, files: z.array(text) })),
});
/** A merge result, whose `base` is absent when it was recorded before #768. @internal */
export const mergeResultSchema = mergeResultIdentitySchema.extend({ base: oid.exactOptional() });

const missingBase = 'older merge results and std.patterns results have no base';
/** @internal */
export const mergeOptionsSchema = z
  .strictObject({
    strategy: z.enum(['rebase', 'merge', 'squash']).optional(),
    onConflict: z.enum(['report', 'fail']).optional(),
    target: z.union([z.enum(['ref', 'checkout']), z.strictObject({ branch: text })]).optional(),
    commit: mergeCommitSchema.optional(),
    // Exact, so that a missing `base` passed here never runs an unpinned merge instead.
    onto: z
      .string(`onto must be a full commit ID; ${missingBase}`)
      .regex(oidPattern, 'onto must be a full commit ID')
      .exactOptional(),
    from: mergeResultIdentitySchema
      .extend({ base: z.string(`from.base is missing; ${missingBase}`).regex(oidPattern) })
      .exactOptional(),
    onError: z.enum(['throw', 'return']).optional(),
  })
  .refine(
    ({ from, onto, strategy, onConflict, commit }) =>
      from === undefined ||
      [onto, strategy, onConflict, commit].every((option) => option === undefined),
    'from publishes a result as it is, so it takes no onto, strategy, onConflict or commit',
  )
  .refine(
    ({ from, target }) => from === undefined || target === 'checkout' || typeof target === 'object',
    "from needs target: 'checkout' or a branch",
  );

/** Validation for a saved {@link MergeRefusal}. @internal */
export const mergeRefusalSchema = z.enum([
  'conflict',
  'dirty-target',
  'target-moved',
  'branch-changed',
  'branch-occupied',
  'invalid-target',
  'target-exists',
  'no-base',
  'input-unavailable',
  'publish-refused',
] satisfies readonly MergeRefusal[]);

/** @internal */
export const mergePreparationSchema = z.object({
  base: oid,
  ref: text,
  target: z.enum(['ref', 'branch', 'checkout']),
  expected: oid.nullable(),
  checkoutBranch: text.nullable(),
  changes: z.array(worktreeChangeSchema),
  date: z.iso.datetime(),
  commit: z
    .object({ message: z.string(), author: identitySchema, committer: identitySchema })
    .optional(),
  result: mergeResultSchema.optional(),
});
/** A resolved git ident without its timestamp. */
export interface MergeIdentity {
  /** Ident name. */
  readonly name: string;
  /** Ident email, without angle brackets. */
  readonly email: string;
}
/** Resolved integration inputs and publication intent, pinned across interrupted attempts. */
export interface MergePreparation {
  /** Resolved starting commit; never re-resolved on retry. */
  readonly base: string;
  /** Target ref, or HEAD for explicit checkout publication. */
  readonly ref: string;
  /** Publication mode. */
  readonly target: 'ref' | 'branch' | 'checkout';
  /** Expected prior target value; null requires that the ref is absent. */
  readonly expected: string | null;
  /** Expected checkout branch; null represents detached HEAD. */
  readonly checkoutBranch: string | null;
  /** Source changes, with shared handles resolved while holding their locks. */
  readonly changes: readonly WorktreeChange[];
  /** Fixed commit date across retries and resumes. */
  readonly date: string;
  /**
   * Resolved `MergeOptions.commit`, recorded before the first commit and pinned across retries
   * and resumes; absent when no commit was requested or nothing could merge.
   */
  readonly commit?: {
    /** Message of the final integration commit. */
    readonly message: string;
    /** Author of every commit the merge creates. */
    readonly author: MergeIdentity;
    /** Committer of every commit the merge creates. */
    readonly committer: MergeIdentity;
  };
  /** Computed clean result saved before target publication. */
  result?: MergeResult;
}
