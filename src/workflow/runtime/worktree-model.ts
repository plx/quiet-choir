import type { WorktreeFiles } from './hooks-model.js';
import type { ErrorMode, StepContext, StepError } from './model.js';

/** A ref resolved once, or an explicitly pinned commit. */
export type WorktreeBase =
  | string
  | {
      /** Full Git commit object ID. */
      readonly commit: string;
    };

/** A run-owned shared checkout, returned by ctx.worktree and safe to checkpoint as JSON. */
export interface WorktreeHandle {
  /** Opaque identity belonging to the creating run. */
  readonly id: string;
  /** Cache path, rebuilt from the pinned snapshot when missing. */
  readonly path: string;
  /** Original resolved commit; never re-resolved from a moving ref on resume. */
  readonly base: string;
}

/**
 * A captured change remains usable after its cache directory has been removed. On a shared handle it
 * is cumulative: everything that differs from the handle's base after the effect, whichever effect
 * changed it. An effect that changed nothing repeats the previous receipt's `commit`.
 */
export interface WorktreeChange {
  /** Commit from which this change was captured. */
  readonly base: string;
  /** Snapshot commit, or null when the tree equals the base. */
  readonly commit: string | null;
  /** Run-owned ref keeping the snapshot reachable, or null for an unchanged tree. */
  readonly ref: string | null;
  /** Changes relative to base; renamed entries name the destination. */
  readonly files: readonly {
    /** Repository-relative path. */
    readonly path: string;
    /** Git change category. */
    readonly status: 'added' | 'modified' | 'deleted' | 'renamed';
  }[];
}

/**
 * Base for a run-owned checkout: a shared handle from `ctx.worktree`, or the own checkout of an agent
 * call, a command or a local step (`worktree: { base }`).
 */
export interface WorktreeCreateOptions {
  /** Ref or commit, resolved once and pinned before the checkout is first used; default HEAD. */
  readonly base?: WorktreeBase;
}

/**
 * Checkout of a command or a local step: `true` for a fresh detached worktree from HEAD for each
 * attempt, `{ base }` for one from another ref or commit, or a `ctx.worktree` handle, which
 * serializes the effect on that shared checkout. What the effect writes in a fresh checkout is
 * thrown away with it, so that suits tests and probes. When the files matter, as for a formatter,
 * pass a handle: it keeps them for later effects and `ctx.merge`.
 */
export type CommandWorktree = true | WorktreeCreateOptions | WorktreeHandle;

/** An agent call's own checkout: where it starts, and whether the call may change it. */
export interface AgentWorktreeOptions extends WorktreeCreateOptions {
  /**
   * `'write'` (the default) captures what the agent changed. `'read'` declares that the call only
   * reads: a changed checkout fails the attempt with kind `permission`, naming the files, and nothing
   * is committed or pinned. Files that capture leaves out (ignored files, what `worktrees.setup`
   * created or modified, and `worktrees.captureExclude` matches) do not count. It is a check after
   * the call, not a sandbox: it neither removes tools nor sees a change outside the checkout. Only
   * `'read'` enters the step identity.
   */
  readonly access?: 'read' | 'write' | undefined;
}

/**
 * Live dependency-provisioning context; setup is not a durable workflow callback, so it has no
 * `exec`.
 */
export interface WorktreeSetupContext extends Omit<StepContext, 'exec'> {
  /** Absolute root of the isolated checkout. */
  readonly path: string;
  /** Pinned commit used to prepare this checkout. */
  readonly base: string;
  /** Owning workflow run. */
  readonly runId: string;
  /** Fully qualified durable effect ID. */
  readonly stepId: string;
}

/**
 * Run-wide cache policy, independent of the semantic identity of an isolated call. It can be
 * declared on the root workflow definition (`defineWorkflow({ worktrees })`) and supplied as
 * `RunOptions.worktrees` (the CLI's `--worktree-keep`, `--worktree-root` and `--worktree-files`); a
 * field the options set replaces the definition's field. No field enters step identity or the
 * workflow fingerprint.
 */
export interface WorktreePolicy {
  /**
   * Cache container; defaults to project-specific state outside the checkout. A run pins its root on
   * first live use; a different root on a later resume is reported as a worktree warning and ignored.
   */
  readonly root?: string;
  /**
   * Which checkouts to keep. By default (`'failed'`) a completed per-call attempt's checkout is
   * removed as soon as its result is saved, a `ctx.worktree` handle's when the execution ends, and a
   * failed attempt's when the run completes. `'none'` also removes a failed attempt's once no retry
   * goes on with its session there, so a resume finds none. `'all'` keeps every checkout.
   */
  readonly keep?: 'all' | 'failed' | 'none';
  /**
   * How ignored files, such as `.env`, get into a new checkout, once per checkout and before the
   * hook `worktree.created` and `setup`. By default (`'auto'`) waft copies them if the repository's
   * main worktree has a `.worktreeinclude`. Agents in the checkout can read the copies. A snapshot
   * never contains them.
   */
  readonly files?: WorktreeFiles;
  /**
   * Provision dependencies after creation/reset; honor the supplied cancellation signal. Ignored and
   * untracked files that setup creates are left out of the captured snapshot, also when the agent
   * commits them, with a warning; a new directory counts as a whole. Tracked files that setup
   * modifies are captured.
   */
  readonly setup?: (context: WorktreeSetupContext) => void | Promise<void>;
  /**
   * Git glob pathspecs, relative to the repository root, for files that stay out of the captured
   * snapshot, also when the agent stages or commits them: `tmp/**` matches everything under `tmp`,
   * and `*.log` matches top-level logs only, because `*` stays within one directory (prefix `**` and
   * a slash to match at any depth). A matching tracked file keeps the content it had before the call
   * in the captured snapshot.
   */
  readonly captureExclude?: readonly string[];
}

/**
 * Message and identity for the commits an integration creates, so a published branch can back a
 * pull request. Isolated-attempt snapshot commits always keep the fixed `quiet-choir` identity.
 */
export interface MergeCommitOptions {
  /**
   * Message of the final commit: the squash commit, or the last clean integrate commit for
   * `rebase` and `merge`. Intermediate commits keep their generated messages. It must contain
   * non-whitespace text and no NUL. When nothing merges (unchanged inputs, or every input
   * conflicted) no commit is created and this has no effect.
   */
  readonly message: string;
  /**
   * Author and committer of every commit the merge creates. `'quiet-choir'` (the default) is
   * `quiet-choir <quiet-choir@localhost>`. `'git-config'` reads `git var GIT_AUTHOR_IDENT` and
   * `GIT_COMMITTER_IDENT` in the repository, which come from `user.name` and `user.email` in git
   * config because quiet-choir strips every `GIT_*` variable from git's environment; it fails the
   * step when git cannot produce an identity, with no fallback. An explicit name and email are
   * used for both author and committer and may not contain newlines, NUL or angle brackets. The
   * identity is resolved once when the merge is prepared and recorded, so a retry or resume
   * reproduces the same commit ID.
   */
  readonly author?:
    | 'quiet-choir'
    | 'git-config'
    | {
        /** Author and committer name. */
        readonly name: string;
        /** Author and committer email, without angle brackets. */
        readonly email: string;
      };
}

/** Explicit integration policy; only checkout targets modify the caller's working tree. */
export interface MergeOptions {
  /** Reapply each snapshot in order, retain merge parents, or squash into one commit. Default rebase. */
  readonly strategy?: 'rebase' | 'merge' | 'squash';
  /** Return conflict data (default), or reject without publishing the integration target. */
  readonly onConflict?: 'report' | 'fail';
  /**
   * Publish a run-owned ref by default, an unoccupied branch, or the explicitly selected checkout. A
   * checkout with uncommitted changes to tracked files is refused; untracked files stay as they are,
   * and the merge is refused only when it would overwrite one.
   */
  readonly target?:
    | 'ref'
    | 'checkout'
    | {
        /** Branch name under refs/heads; cannot be checked out in any worktree. */
        readonly branch: string;
      };
  /**
   * Message and author for the integration commits; omitted keeps the generated messages and the
   * fixed `quiet-choir` identity. Supplying it changes the step identity.
   */
  readonly commit?: MergeCommitOptions;
  /**
   * Full ID of the commit the integration starts from, instead of the target's current value (HEAD
   * for `'ref'`), such as the `base` of an earlier {@link MergeResult}. A checkout or an existing
   * branch that is not at this commit when the merge is prepared is refused (`target-moved`), so
   * equal inputs and options give the tree that the earlier merge gave. Supplying it changes the
   * step identity.
   */
  readonly onto?: string;
  /**
   * Publish this earlier result as it is: fast-forward the target to exactly `from.commit`, without
   * integrating anything. It needs an empty `changes`, a `'checkout'` or branch `target`, and a
   * result with a `base`; only `onError` combines with it. The target must still be at `from.base`
   * or already at `from.commit`, otherwise the merge is refused (`target-moved`); a missing branch
   * is created. Its `base` and `commit` enter the step identity.
   */
  readonly from?: MergeResult;
  /**
   * Throw failures by default, or save the final failure and return it as `Settled` with a
   * {@link MergeStepError}, such as an `onConflict: 'fail'` conflict, a dirty checkout target or a
   * target that moved. Cancellation, configuration and checkpoint failures still reject.
   * `'return'` changes the step identity.
   */
  readonly onError?: ErrorMode | undefined;
}

/** Ordered, durable integration outcome. */
export interface MergeResult {
  /** Last clean integration commit, including all successfully applied inputs. */
  readonly commit: string;
  /**
   * The commit the integration started from: the target's value when the merge was prepared, HEAD,
   * or `onto`. Absent only from a result recorded before this field existed.
   */
  readonly base?: string;
  /** Successfully applied input commits, in caller-supplied order. */
  readonly merged: readonly string[];
  /** Inputs that could not be integrated; file lists can be empty for directory-level conflicts. */
  readonly conflicts: readonly {
    /** Source snapshot which conflicted. */
    readonly commit: string;
    /** Conflicted paths reported by Git, never inferred from marker text. */
    readonly files: readonly string[];
  }[];
}

/**
 * Why a merge was refused:
 *
 * - `conflict`: an input conflicted under `onConflict: 'fail'`.
 * - `dirty-target`: the checkout target has uncommitted changes to tracked files.
 * - `target-moved`: the target does not hold the commit that `onto` or `from` names, or that it
 *   held when the merge was prepared.
 * - `branch-changed`: another branch was checked out after the merge was prepared.
 * - `branch-occupied`: the target branch is checked out in a worktree.
 * - `invalid-target`: the target is not a valid branch name, or it is a symbolic ref.
 * - `target-exists`: the run-owned target ref exists, but this run did not record it.
 * - `no-base`: there is no commit to start from, because `HEAD` has none.
 * - `input-unavailable`: an input commit, `onto` or `from.commit` is not in the repository.
 * - `publish-refused`: the target could not be fast-forwarded, for example because Git would
 *   overwrite an untracked or ignored file.
 */
export type MergeRefusal =
  | 'conflict'
  | 'dirty-target'
  | 'target-moved'
  | 'branch-changed'
  | 'branch-occupied'
  | 'invalid-target'
  | 'target-exists'
  | 'no-base'
  | 'input-unavailable'
  | 'publish-refused';

/**
 * Saved failure of a settled merge. The added fields are absent when the failure is not a refusal
 * (for example a Git command that could not start), or was saved before these fields existed.
 */
export interface MergeStepError extends StepError {
  /** Why the merge was refused. */
  readonly reason?: MergeRefusal;
  /** `conflict` only: every input that conflicts, in input order, as in {@link MergeResult}. */
  readonly conflicts?: MergeResult['conflicts'];
  /** The refused target: `HEAD` for the checkout, otherwise the full ref name. */
  readonly target?: string;
  /**
   * `target-moved`: the commit the target had to hold, or null for a ref that must not exist.
   * `branch-changed`: the full ref of the branch that was checked out, or null for a detached HEAD.
   */
  readonly expected?: string | null;
  /** What was found instead of `expected`, in the same form. */
  readonly actual?: string | null;
}
