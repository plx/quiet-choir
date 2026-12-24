/**
 * Dry-run synthesis of worktree isolation and integration (ADR 0016, #148, #310, #312).
 *
 * A rehearsal never creates refs, worktrees or cache directories, and writes no object into the
 * repository. It resolves the repository and the base commit a real run would pin with `rev-parse`,
 * through a read-only {@link WorktreeGit} that refuses every command outside a short exact allowlist
 * before it reaches the process runner. Before a run has a worktree ledger, the first isolation or
 * merge also makes the real ledger's checks through it, with the real messages: Git older than 2.38
 * fails, a cache root inside the checkout (once existing symlinks are resolved) fails, and a
 * checkout with uncommitted changes records the real warning. Every merge first makes the real
 * merge's target checks (`checkMergeTarget`): an invalid branch name, a branch checked out in a
 * worktree or a symbolic-ref branch, and a dirty `checkout` target fail as in a real run. The
 * worktree listing they need waits only for the in-process administration queue, never the
 * repository's lock file. Neither `status` read (the source checkout's, or a `checkout` target's)
 * runs in a partial clone, or with a populated submodule (which `status` recurses into and
 * which can itself be a partial clone), on Git older than 2.44, which ignores `GIT_NO_LAZY_FETCH`:
 * the rehearsal refuses instead. An effect with a fresh checkout is planned in an absolute
 * placeholder directory that is never created, and an agent call returns an unchanged change; a merge
 * whose inputs are all unchanged returns the real no-op integration (`commit` is the target's current
 * commit). `ctx.worktree` returns a placeholder handle at the real base (#681). Its tree never
 * changes, so effects on it are planned in its directory and a merge of it integrates nothing. An
 * effect on a handle that a dry-run resume replays leaves the handle's latest recorded snapshot.
 *
 * A merge over captured commits (a completed isolated step replayed by a dry-run resume or reused
 * by a dry-run fork, or a replayed `ctx.worktree` handle from the copied ledger) is previewed with
 * the real integration code (`computeIntegration`). The first such merge creates one temporary
 * object directory for the rest of the rehearsal; from then on every rehearsal Git command runs
 * through a quarantined {@link WorktreeGit} that writes objects only there, reads the repository's
 * objects as an alternate, runs only `rev-parse`, `merge-base`, `merge-tree`, `commit-tree`,
 * `diff-tree` and `var`, and makes Git itself refuse ref updates. {@link WorktreeRehearsal.dispose}
 * removes the directory when the run ends, so a preview's commit exists only during the rehearsal.
 * A configured custom merge driver, or a configured clean, smudge or process filter while
 * `merge.renormalize` is set, refuses the preview before any `merge-tree`, since Git would run it
 * outside the quarantine. So does a partial clone on Git older than 2.44, which ignores
 * `GIT_NO_LAZY_FETCH` and could fetch missing objects from the promisor remote into the repository.
 * A preview into a `checkout` target fails where Git would refuse the real fast-forward because an
 * untracked file is in its way (#759). Previews into a `branch` or `checkout` target leave an
 * in-memory tip that later previews and fresh isolation bases start from, as they would after the
 * real merge moved the target. A merge whose step already recorded its preparation (`step.merge`,
 * kept by a merge that failed or was interrupted) is previewed from that record as a real resume
 * continues it: the recorded result, or the recorded inputs on the recorded base with the recorded
 * date and identity, then the real checks before publication (#512).
 *
 * The accepted-replay preflight's probe (#217) constructs this class with `probe` and no process
 * runner, so it never resolves a repository and issues no Git command at all, and it can replay past
 * worktree effects to a changed completed step. Any merge reports every captured input commit as
 * merged with no conflicts. The probe reports none of these
 * values, so low-fidelity placeholders (the forty-zero commit, uncreated paths) suffice; they can
 * still steer the copy onto a branch the real run would not take (ADR 0006's path-parity caveat).
 */
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix, relative, resolve } from 'node:path';
import { WorktreeGit, addedEntries, commitId } from '../../worktrees/git.js';
import { CheckpointError } from './checkpoint.js';
import { ConfigurationError } from './configuration-error.js';
import { filePath } from './files.js';
import type { ProcessRunner } from './exec-model.js';
import { commandText, hookCommand } from './configuration-layers.js';
import { digest } from './json.js';
import { resolveReview, type ReviewedCommits } from './review.js';
import type { ReviewTarget } from './review-model.js';
import { refusedMerge } from './merge-refusal.js';
import type { HarnessInvocation, StepContext } from './model.js';
import { rawTreeChanges } from './worktree-capture.js';
import {
  checkDescent,
  checkMergeTarget,
  checkPublication,
  commitTree,
  computeIntegration,
  listed,
  mergeCommits,
  mergeStart,
  pinnedBase,
  preparedResult,
  publishedResult,
  resolveCommit,
  unavailableMergeInput,
  type IntegrationRuntime,
  type TargetCheckRuntime,
} from './worktree-merge.js';
import type { AttemptRecord, RunRecord, StepRecord } from './record.js';
import type { RunOptions } from './runner.js';
import type {
  MergeOptions,
  MergeResult,
  WorktreeBase,
  WorktreeChange,
  WorktreeHandle,
  WorktreePolicy,
} from './worktree-model.js';
import type { MergePreparation, ResolvedWorktree, WorktreeStep } from './worktree-schema.js';
import { resolveWorktree } from './worktree-schema.js';
import { filesCommand, mainWorktree, type PreparationSettings } from './worktree-preparation.js';
import {
  defaultWorktreeRoot,
  gitVersionRefusal,
  handleChange,
  isolatedCwdOutsideMessage,
  ownedHandle,
  pinnedRootWarning,
  queueAdministration,
  rootInsideCheckoutMessage,
  uncommittedSourceWarning,
  unresolvedBaseMessage,
  within,
  type WorktreeLease,
} from './worktrees.js';

/** One synthesized worktree effect, as reported to `RunOptions.rehearsal.onWorktree`. @internal */
export type RehearsalWorktreeEvent = Parameters<
  NonNullable<NonNullable<RunOptions['rehearsal']>['onWorktree']>
>[0];

/** The base reported outside a Git working tree: forty zeros, never a real commit. @internal */
export const placeholderCommit = '0'.repeat(40);

/** The refusal of an isolated local step whose callback would run in a dry-run. @internal */
export function unstubbedStepMessage(id: string): string {
  return `Step ${id} runs its callback in a worktree, and dry-run never creates one. Stub the step with --stub-steps, give its output under "steps" in the fixture file, or rehearse it with a fixture harness in a temporary repository, where the callback runs for real.`;
}

/** The refusal of a command with a `worktree` that a rehearsal would start for real. @internal */
export function unansweredCommandMessage(id: string): string {
  return `Command ${id} has a worktree, and dry-run never creates one. Pass a RunOptions.execRunner that answers commands; without it, the command would start for real in a directory that is missing or belongs to a real run.`;
}

/** The refusal of a merge preview over captured commits without a repository. @internal */
export const previewNeedsRepositoryMessage =
  'Dry-run needs the Git repository to preview a merge of captured commits or a worktree handle; the workflow cwd is not in a Git working tree, or no process runner resolved it.';

/**
 * The refusal of a merge preview while custom merge drivers are configured: `merge-tree` would run
 * them, and a driver is an arbitrary command that can write outside the quarantine. @internal
 */
export function customMergeDriversMessage(names: readonly string[]): string {
  return `Dry-run cannot preview a merge of captured commits while custom merge drivers are configured (${names.join(', ')}): Git would run them, and they can write outside the preview's quarantine.`;
}

/**
 * The refusal of a merge preview while `merge.renormalize` is set and clean, smudge or process
 * filters are configured: `merge-tree` would run them on every renormalized blob, and a filter is
 * an arbitrary command that can write outside the quarantine. @internal
 */
export function customMergeFiltersMessage(names: readonly string[]): string {
  return `Dry-run cannot preview a merge of captured commits while merge.renormalize is set and filters are configured (${names.join(', ')}): Git would run them, and they can write outside the preview's quarantine.`;
}

/**
 * The refusal of a merge preview, or of a `git status` read of the source checkout (the ledger's
 * dirty-source check or a `checkout` target's check), in a partial clone on Git older than 2.44: it
 * ignores `GIT_NO_LAZY_FETCH`, so a missing object would be fetched from the promisor remote into
 * the repository. @internal
 */
export function partialCloneGitMessage(version: string, read: 'preview' | 'status'): string {
  return read === 'preview'
    ? `Dry-run cannot preview a merge of captured commits in a partial clone with ${version}: merge previews in a partial clone need Git 2.44 or later, the first to honor GIT_NO_LAZY_FETCH, so the preview cannot fetch missing objects from the promisor remote into the repository.`
    : `Dry-run cannot read the source checkout's status in a partial clone with ${version}: git status in a partial clone needs Git 2.44 or later, the first to honor GIT_NO_LAZY_FETCH, so the read cannot fetch missing objects from the promisor remote into the repository.`;
}

/**
 * The refusal of a `git status` read of the source checkout (the ledger's dirty-source check or a
 * `checkout` target's check) with a populated submodule on Git older than 2.44: `status`
 * recurses into submodules, any of which can be a partial clone, and older Git ignores
 * `GIT_NO_LAZY_FETCH`, so a missing object would be fetched from a promisor remote into the
 * submodule's repository. @internal
 */
export function submodulesGitMessage(version: string): string {
  return `Dry-run cannot read the source checkout's status, which has populated submodules, with ${version}: git status recurses into submodules, which can be partial clones, so it needs Git 2.44 or later, the first to honor GIT_NO_LAZY_FETCH, to keep the read from fetching missing objects from a promisor remote into a submodule's repository.`;
}

/** The mode of a tree or index entry that is a submodule's commit. */
const gitlinkMode = '160000';

/**
 * Whether `ls-files --stage -z` output lists a gitlink (mode 160000) whose `<path>/.git` exists in
 * the checkout at `repo`, as it does for a populated submodule, which `git status` recurses into.
 */
async function populatedSubmodule(repo: string, entries: string): Promise<boolean> {
  const paths = new Set<string>();
  for (const entry of entries.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab !== -1 && entry.startsWith(`${gitlinkMode} `)) paths.add(entry.slice(tab + 1));
  }
  for (const path of paths) if (await holdsRepository(join(repo, path))) return true;
  return false;
}

/** Whether `directory` has a `.git` of its own, as a submodule or another nested repository does. */
function holdsRepository(directory: string): Promise<boolean> {
  return lstat(join(directory, '.git')).then(
    () => true,
    () => false,
  );
}

/** What a checkout holds in the place of a path that a merge adds. */
interface Occupant {
  readonly path: string;
  readonly directory: boolean;
  /**
   * Whether it is inside a nested repository. Git lists no such file as untracked, but overwrites
   * none. This does not look for one that the outer repository tracks all the same, which it can if
   * `git init` ran in a tracked directory.
   */
  readonly nested: boolean;
}

/**
 * What the checkout at `repo` holds where a merge adds `path`: that path, or the first thing on the
 * way to it that is not a directory. That can be a symbolic link, which Git does not follow, so the
 * walk starts at the root. Undefined when nothing is there.
 */
async function occupant(repo: string, path: string): Promise<Occupant | undefined> {
  let at = '';
  let nested = false;
  for (const name of path.split('/')) {
    nested ||= at !== '' && (await holdsRepository(join(repo, at)));
    at = posix.join(at, name);
    const found = await lstat(join(repo, at)).catch(() => undefined);
    if (!found) return undefined;
    const directory = found.isDirectory();
    if (at === path || !directory) return { path: at, directory, nested };
  }
  return undefined;
}

/** Whether `git --version` output names Git 2.44 or later, the first to honor `GIT_NO_LAZY_FETCH`. */
function honorsNoLazyFetch(version: string): boolean {
  const match = /^git version (\d+)\.(\d+)/u.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= 44);
}

/** Read-only base resolution and synthesis for one rehearsal run. @internal */
export class WorktreeRehearsal {
  /**
   * The read-only driver, never replaced: the ledger and merge target checks run through it even
   * after a merge preview has swapped {@link git} for the quarantined driver, which refuses them.
   */
  private readonly readOnly: WorktreeGit | undefined;
  /** The read-only driver, replaced by the quarantined one once a merge preview creates it. */
  private git: WorktreeGit | undefined;
  private repository: Promise<string | null> | undefined;
  /** The real ledger's initialization checks (see {@link initialize}), memoized once they pass. */
  private initialization: Promise<void> | undefined;
  /** The canonical cache root (see {@link canonicalRoot}). */
  private canonical: Promise<string> | undefined;
  /** The canonical common Git directory, which keys the in-process administration queue. */
  private commonDir: Promise<string> | undefined;
  private readonly revisions = new Map<string, Promise<string | null>>();
  /** The run's quarantined driver, created by the first merge preview that needs one. */
  private quarantine: Promise<WorktreeGit> | undefined;
  /** The run's partial-clone check (see {@link lazyFetches}), memoized once it answers. */
  private lazyFetch: Promise<string | null> | undefined;
  /** The run's populated-submodule check (see {@link submoduleLazyFetches}), memoized likewise. */
  private submoduleLazyFetch: Promise<string | null> | undefined;
  /** The quarantine's temporary object directory, removed by {@link dispose}. */
  private objects: string | undefined;
  private disposed = false;
  private readonly runner: ProcessRunner | undefined;
  /**
   * The last previewed commit of each `branch` or `checkout` target, by target ref
   * (`refs/heads/<branch>`, or `HEAD` for a detached checkout), so later previews into the same
   * target build on it as the real merges would. In memory only: no ref is ever written.
   */
  private readonly tips = new Map<string, string>();
  /** The checked-out branch's ref, or `HEAD` when detached; resolved once per run. */
  private checkout: Promise<string> | undefined;
  /**
   * The tail of the run's merge previews, which run one at a time in call order, as real merges do
   * under the run's integration lock, so concurrent previews into one target chain like them.
   */
  private integration: Promise<void> = Promise.resolve();

  /**
   * @param probe - Set only for the accepted-replay probe: also give a merge of captured commits or
   *   handles a placeholder result, instead of a preview. Pass no `runner` with it, so no Git command
   *   can be issued.
   */
  public constructor(
    private readonly record: RunRecord,
    runner: ProcessRunner | undefined,
    private readonly policy: WorktreePolicy,
    private readonly save: () => Promise<void>,
    private readonly invocation: (
      id: string,
      context: Omit<StepContext, 'exec'>,
    ) => HarnessInvocation,
    private readonly runSignal?: AbortSignal,
    private readonly probe = false,
    private readonly settings: PreparationSettings = { files: 'off' },
  ) {
    this.runner = runner;
    this.readOnly = runner === undefined ? undefined : new WorktreeGit(runner, true);
    this.git = this.readOnly;
  }

  /**
   * The canonical repository top level, or null when there is no process runner, the cwd is not in
   * a Git working tree, Git is missing, or the runner answers with nothing (a synthesizing runner).
   * Memoized per run, so concurrent isolated calls share one spawn.
   */
  private repo(invocation: HarnessInvocation): Promise<string | null> {
    const git = this.git;
    if (!git) return Promise.resolve(null);
    const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
    this.repository ??= (async () => {
      let top: string;
      try {
        top = await git.text(this.record.cwd, ['rev-parse', '--show-toplevel'], shared);
      } catch (cause) {
        if (cause instanceof CheckpointError || shared.signal.aborted) throw cause;
        return null;
      }
      return top && isAbsolute(top) ? realpath(top) : null;
    })().catch((error: unknown) => {
      this.repository = undefined;
      throw error;
    });
    return this.repository;
  }

  /**
   * The checks the real `RunWorktrees.ledger()` makes when it creates a run's ledger, in its order:
   * the Git version (with the shared {@link gitVersionRefusal}), the cache root (outside the
   * checkout) and the source checkout's status (any output records the shared
   * {@link uncommittedSourceWarning}). Only a run without a ledger makes them. A real run with one
   * recovers it instead and keeps its pinned cache root, so the only check left is whether the
   * policy asks for another root, which records the shared {@link pinnedRootWarning}. An empty `--version` answer (a synthesizing runner) skips the version
   * check, and a failure to run it is left to the placeholder path that a missing Git already
   * takes. The status read is refused instead in a partial clone or with a populated submodule
   * on Git older than 2.44 (see {@link refuseLazyFetch}). Memoized once it passes, so concurrent
   * effects share one check.
   */
  private initialize(repo: string, invocation: HarnessInvocation): Promise<void> {
    const git = this.readOnly;
    if (!git) return Promise.resolve();
    const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
    this.initialization ??= (async () => {
      const ledger = this.record.worktrees;
      if (ledger !== undefined) {
        const relocated = await pinnedRootWarning(this.record.cwd, this.policy.root, ledger.root);
        if (relocated !== null) await this.warn(relocated);
        return;
      }
      let version = '';
      try {
        version = await git.text(this.record.cwd, ['--version'], shared);
      } catch (cause) {
        if (cause instanceof CheckpointError || shared.signal.aborted) throw cause;
      }
      const refusal = version === '' ? null : gitVersionRefusal(version);
      if (refusal !== null) throw new ConfigurationError(refusal);
      if (within(repo, await this.canonicalRoot(repo)))
        throw new ConfigurationError(rootInsideCheckoutMessage);
      await this.refuseLazyFetch(repo, shared, 'status');
      const status = await git.text(
        repo,
        ['status', '--porcelain', '--untracked-files=normal', '--no-renames'],
        shared,
      );
      if (status) await this.warn(uncommittedSourceWarning);
    })().catch((error: unknown) => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  /** Record a warning the real run would record, once, in the temporary checkpoint. */
  private async warn(message: string): Promise<void> {
    this.record.worktreeWarnings = [...new Set([...(this.record.worktreeWarnings ?? []), message])];
    await this.save();
  }

  /**
   * The canonical common Git directory, resolved as the real run resolves the key of its
   * administration lock, so the rehearsal's listing queues behind the same in-process entry.
   * Memoized per run, cleared on failure.
   */
  private commonGitDir(repo: string, invocation: HarnessInvocation): Promise<string> {
    const git = this.readOnly;
    if (!git) return Promise.reject(new Error('Dry-run merge check requires a process runner.'));
    this.commonDir ??= (async () =>
      realpath(
        await git.text(
          repo,
          ['rev-parse', '--path-format=absolute', '--git-common-dir'],
          invocation,
        ),
      ))().catch((error: unknown) => {
      this.commonDir = undefined;
      throw error;
    });
    return this.commonDir;
  }

  /**
   * The real merge's target checks (`checkMergeTarget`), through the read-only driver. The worktree
   * listing waits for the in-process administration queue only: the repository's lock file would
   * be a write, so a `worktree add` in another process can still race it. A `checkout` target's
   * status read is refused instead in a partial clone or with a populated submodule on Git older
   * than 2.44 (see {@link refuseLazyFetch}); a `branch` target's checks read no objects.
   */
  private async checkTarget(
    repo: string,
    target: NonNullable<MergeOptions['target']>,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const checks = this.targetChecks(repo, invocation);
    if (!checks) return;
    const kind = typeof target === 'object' ? 'branch' : target;
    const ref = typeof target === 'object' ? `refs/heads/${target.branch}` : 'HEAD';
    if (kind === 'checkout') await this.refuseLazyFetch(repo, invocation, 'status');
    await checkMergeTarget(checks, kind, ref, invocation);
  }

  /**
   * What the real merge's target checks need, on the read-only driver, which the quarantined one
   * never replaces; undefined without a process runner.
   */
  private targetChecks(
    repo: string,
    invocation: HarnessInvocation,
  ): TargetCheckRuntime | undefined {
    const git = this.readOnly;
    if (!git) return undefined;
    // The memoized common directory is shared by every merge, so it runs on the run's signal; the
    // checks themselves follow the merge's scope signal, as the real merge's do.
    const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
    return {
      git,
      repo,
      administer: async (work) =>
        queueAdministration(await this.commonGitDir(repo, shared), invocation.signal, work),
    };
  }

  /** The commit `revision` names, or null when it does not resolve. Memoized per revision. */
  private revision(
    repo: string,
    revision: string,
    invocation: HarnessInvocation,
  ): Promise<string | null> {
    const git = this.git;
    if (!git) return Promise.resolve(null);
    let resolved = this.revisions.get(revision);
    if (!resolved) {
      const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
      resolved = (async () => {
        const result = await git.run(
          repo,
          ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`],
          shared,
          { codes: [0, 1, 128] },
        );
        return result.code === 0 ? commitId(result.stdout.trim()) : null;
      })().catch((error: unknown) => {
        this.revisions.delete(revision);
        throw error;
      });
      this.revisions.set(revision, resolved);
    }
    return resolved;
  }

  /**
   * The ref a `checkout` target moves: the checked-out branch's full ref, or `HEAD` when it is
   * detached (or unborn, when no merge can run anyway). Memoized per run.
   */
  private checkoutRef(repo: string, invocation: HarnessInvocation): Promise<string> {
    const git = this.git;
    if (!git) return Promise.resolve('HEAD');
    const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
    this.checkout ??= (async () => {
      const result = await git.run(repo, ['rev-parse', '--symbolic-full-name', 'HEAD'], shared, {
        codes: [0, 128],
      });
      const ref = result.stdout.trim();
      return result.code === 0 && ref.startsWith('refs/heads/') ? ref : 'HEAD';
    })().catch((error: unknown) => {
      this.checkout = undefined;
      throw error;
    });
    return this.checkout;
  }

  /** The commit at `ref`: the last preview into it in this rehearsal, otherwise the repository's. */
  private async tip(
    repo: string,
    ref: string,
    invocation: HarnessInvocation,
  ): Promise<string | null> {
    return this.tips.get(ref) ?? this.revision(repo, ref, invocation);
  }

  /** The commit HEAD's branch is at, counting earlier `checkout` previews of this rehearsal. */
  private async headTip(repo: string, invocation: HarnessInvocation): Promise<string | null> {
    const previewed =
      this.tips.size === 0 ? undefined : this.tips.get(await this.checkoutRef(repo, invocation));
    return previewed ?? this.revision(repo, 'HEAD', invocation);
  }

  /**
   * The commit a named base resolves to, counting earlier `branch` and `checkout` previews of this
   * rehearsal: a name for a previewed branch (one only a preview created included), or for a
   * detached `HEAD`, resolves to the previewed tip, as it would after the real merges moved or
   * created it. Anything else resolves in the repository.
   */
  private async named(
    repo: string,
    revision: string,
    invocation: HarnessInvocation,
  ): Promise<string | null> {
    const git = this.git;
    if (!git || this.tips.size === 0) return this.revision(repo, revision, invocation);
    const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
    const result = await git.run(
      repo,
      ['rev-parse', '--verify', '--quiet', '--symbolic-full-name', '--end-of-options', revision],
      shared,
      { codes: [0, 1, 128] },
    );
    // A branch only a preview created does not resolve in the repository; its name still does.
    const ref =
      result.code === 0
        ? result.stdout.trim()
        : revision.startsWith('refs/')
          ? revision
          : `refs/heads/${revision}`;
    if (ref === 'HEAD') return this.headTip(repo, invocation);
    return this.tips.get(ref) ?? this.revision(repo, revision, invocation);
  }

  /** A fresh isolation's base, from the rehearsal's view of the repository (see {@link named}). */
  private async base(
    repo: string,
    base: WorktreeBase | undefined,
    invocation: HarnessInvocation,
  ): Promise<string> {
    const commit =
      base === undefined
        ? await this.headTip(repo, invocation)
        : typeof base === 'string'
          ? await this.named(repo, base, invocation)
          : await this.revision(repo, base.commit, invocation);
    if (commit === null) throw new ConfigurationError(unresolvedBaseMessage(base));
    return commit;
  }

  /**
   * The cache root a real run would use: the copied ledger's pinned root, which a real resume keeps
   * whatever `worktrees.root` says, otherwise the policy's by path arithmetic only (nothing is
   * created or resolved).
   */
  private root(repo: string | null): string {
    if (this.record.worktrees !== undefined) return this.record.worktrees.root;
    return this.policy.root === undefined
      ? defaultWorktreeRoot(repo ?? this.record.cwd)
      : resolve(this.record.cwd, this.policy.root);
  }

  /**
   * The cache root with existing symlinks resolved, as the real ledger canonicalizes it before its
   * containment check (`filePath`, which only reads with `realpath` and `lstat` and creates
   * nothing), so a root that reaches the checkout through a symlink fails and one that leaves it
   * through a symlink passes, as in a real run. Memoized per run, cleared on failure.
   */
  private canonicalRoot(repo: string): Promise<string> {
    this.canonical ??= filePath(
      this.record.cwd,
      this.policy.root ?? defaultWorktreeRoot(repo),
      true,
    ).catch((error: unknown) => {
      this.canonical = undefined;
      throw error;
    });
    return this.canonical;
  }

  /**
   * The base that a checkout of `step` starts from: the one an earlier attempt recorded, else `base`
   * in the rehearsal's view of the repository, else the placeholder commit.
   */
  private async start(
    repo: string | null,
    base: WorktreeBase | undefined,
    step: StepRecord,
    invocation: HarnessInvocation,
  ): Promise<{ base: string; baseSource: 'resolved' | 'recorded' | 'placeholder' }> {
    if (step.worktree !== undefined) return { base: step.worktree.base, baseSource: 'recorded' };
    if (repo === null) return { base: placeholderCommit, baseSource: 'placeholder' };
    return { base: await this.base(repo, base, invocation), baseSource: 'resolved' };
  }

  /** An absolute path in the cache layout of a real run, for a checkout that is never created. */
  private placeholder(repo: string | null, key: string): string {
    return join(this.root(repo), `${this.record.id}-dry-run`, digest(key));
  }

  /**
   * What a real run would do first in a new checkout of `repo`, without doing it. It only reads: it
   * looks for waft's files in the main worktree and for waft on PATH, so a missing waft fails the
   * rehearsal as it fails the real run, and an unusable main worktree gives the real warning.
   * Undefined without a repository.
   */
  private async preparation(
    repo: string | null,
    invocation: HarnessInvocation,
  ): Promise<Extract<RehearsalWorktreeEvent, { kind: 'isolation' }>['preparation']> {
    const checks = repo === null ? undefined : this.targetChecks(repo, invocation);
    if (checks === undefined) return undefined;
    const { files, hook } = this.settings;
    const main = files === 'auto' ? await mainWorktree(checks, invocation) : null;
    const copies = await filesCommand(files, checks.repo, main, (message) => this.warn(message));
    const command = hookCommand(hook);
    return {
      files: copies?.name ?? null,
      hook: command === null ? null : commandText(command),
    };
  }

  /**
   * `ctx.worktree` without a checkout: after the real run's ledger checks, a placeholder handle at
   * the commit a real one would pin. Its directory is never created, and its tree never changes.
   * The temporary checkpoint's `step.worktree` is what later tells it from a foreign handle. The
   * accepted-replay probe has no repository to look in, so it keeps a commit that the base names.
   */
  public async handle(
    id: string,
    base: WorktreeBase | undefined,
    context: Omit<StepContext, 'exec'>,
    step: StepRecord,
    attempt: AttemptRecord,
  ): Promise<{ handle: WorktreeHandle; event: RehearsalWorktreeEvent }> {
    const invocation = this.invocation(id, context);
    const repo = await this.repo(invocation);
    if (repo !== null) await this.initialize(repo, invocation);
    const start = await this.start(repo, base, step, invocation);
    const preparation = await this.preparation(repo, invocation);
    const handle: WorktreeHandle = {
      id: `dry-run:${digest([id, step.fingerprint])}`,
      path: this.placeholder(repo, `handle:${id}`),
      base: this.probe && typeof base === 'object' ? base.commit : start.base,
    };
    step.worktree = attempt.worktree = {
      base: handle.base,
      path: handle.path,
      handleId: handle.id,
      commit: null,
      ref: null,
      files: [],
    };
    await this.save();
    return {
      handle,
      event: {
        kind: 'isolation',
        stepId: id,
        attempt: context.attempt,
        base: handle.base,
        baseSource: start.baseSource,
        cwd: handle.path,
        ...(preparation && { preparation }),
      },
    };
  }

  /**
   * What a real effect or merge would find on `handle`: the latest snapshot of a handle of the
   * resumed run, from the copied ledger, or no change for a placeholder of this rehearsal. Any
   * other handle fails with the real run's ownership error. No rehearsed effect changes either, so
   * this is also what an effect on the handle leaves.
   */
  private handleState(handle: WorktreeHandle): { change: WorktreeChange; recorded: boolean } {
    const steps = Object.values(this.record.steps);
    const { worktrees: ledger } = this.record;
    const recorded = ledger !== undefined && Object.hasOwn(ledger.handles, handle.id);
    const created = steps.some(
      ({ kind, worktree }) =>
        kind === 'worktree' &&
        worktree?.handleId === handle.id &&
        worktree.path === handle.path &&
        worktree.base === handle.base,
    );
    if (created && !recorded)
      return { change: { base: handle.base, commit: null, ref: null, files: [] }, recorded };
    const change = handleChange(ownedHandle(handle, ledger));
    if (change.commit === null) return { change, recorded };
    // The receipt of the effect that made the snapshot lists its files, without asking Git.
    const { files } =
      steps.find(
        ({ worktree }) => worktree?.handleId === handle.id && worktree.commit === change.commit,
      )?.worktree ?? change;
    return { change: { ...change, files }, recorded };
  }

  /**
   * Plan an attempt with a `worktree` without creating a checkout: record its base and directory in
   * the temporary checkpoint and return a lease whose capture reports that nothing changed. A fresh
   * checkout gets a placeholder directory, and a handle's is the one the handle names.
   */
  public async isolate(
    id: string,
    isolation: ResolvedWorktree,
    logicalCwd: string,
    context: Omit<StepContext, 'exec'>,
    step: StepRecord,
    attempt: AttemptRecord,
  ): Promise<{ lease: WorktreeLease; event: RehearsalWorktreeEvent }> {
    const parsed = resolveWorktree(isolation);
    const invocation = this.invocation(id, context);
    const repo = await this.repo(invocation);
    // Checks the cache root only without a ledger: a real resume keeps the root its ledger pinned,
    // and warns when the policy asks for another.
    if (repo !== null) await this.initialize(repo, invocation);
    let state: WorktreeStep;
    let baseSource: 'resolved' | 'recorded' | 'placeholder';
    // Whether a real run would prepare the checkout: a new one, or that of a handle of the resumed
    // run, which is usually gone.
    let unprepared = true;
    if ('id' in parsed) {
      const { change, recorded } = this.handleState(parsed);
      const cache = this.record.worktrees?.caches[digest(parsed.path)];
      unprepared = recorded && (cache?.created === undefined || cache.preparing === true);
      baseSource = recorded ? 'recorded' : repo === null ? 'placeholder' : 'resolved';
      state = { ...change, files: [...change.files], path: parsed.path, handleId: parsed.id };
    } else {
      const start = await this.start(repo, parsed.base, step, invocation);
      baseSource = start.baseSource;
      state = {
        base: start.base,
        path: this.placeholder(repo, `attempt:${id}:${String(context.attempt)}`),
        handleId: null,
        commit: null,
        ref: null,
        files: [],
      };
    }
    const preparation = unprepared ? await this.preparation(repo, invocation) : undefined;
    let inside = '';
    if (repo !== null) {
      const canonical = await realpath(logicalCwd);
      if (!within(repo, canonical)) throw new ConfigurationError(isolatedCwdOutsideMessage);
      inside = relative(repo, canonical);
    }
    step.worktree = attempt.worktree = state;
    await this.save();
    const cwd = resolve(state.path, inside);
    const none = (): void => {
      /* No cache, handle or lock exists to settle. */
    };
    return {
      lease: {
        cwd,
        capture: () => Promise.resolve(state),
        completed: none,
        failed: none,
        release: none,
        retire: () => Promise.resolve(),
      },
      event: {
        kind: 'isolation',
        stepId: id,
        attempt: context.attempt,
        base: state.base,
        baseSource,
        cwd,
        ...(preparation && { preparation }),
      },
    };
  }

  /**
   * The commits of a rehearsed review, with the checks of the real one. A name that is no commit is
   * refused; what depends on the work of earlier steps, such as an empty range, is a warning. A call
   * with a worktree looks from the commit that its checkout would have. Where the rehearsal has only
   * placeholders (no process runner, no repository, or a checkout of a placeholder commit), so has the
   * review.
   */
  public async review(
    target: ReviewTarget,
    cwd: string,
    step: StepRecord,
    invocation: HarnessInvocation,
  ): Promise<ReviewedCommits> {
    const { git, readOnly } = this;
    const { worktree } = step;
    const repo =
      worktree === undefined
        ? await readOnly
            ?.text(cwd, ['rev-parse', '--show-toplevel'], invocation)
            .catch((cause: unknown) => {
              if (cause instanceof CheckpointError || invocation.signal.aborted) throw cause;
              return null;
            })
        : await this.repo(invocation);
    const head = worktree && (worktree.commit ?? worktree.base);
    if (!git || !readOnly || !repo || head === placeholderCommit)
      return {
        target: target.base === undefined ? 'commit' : 'base',
        from: placeholderCommit,
        to: placeholderCommit,
        root: cwd,
        // A checkout has its own warning, and nobody reads those of the probe.
        warnings:
          readOnly && worktree === undefined
            ? [`${cwd} is in no Git working tree, so a real review would be refused.`]
            : [],
      };
    // Only a checkout that exists has a status to read.
    if (head === undefined) await this.refuseLazyFetch(repo, invocation, 'status');
    return resolveReview(target, {
      git: head === undefined ? readOnly : git,
      cwd: worktree === undefined ? cwd : repo,
      invocation,
      rehearsal: { head },
    });
  }

  /**
   * Refuse a merge preview or a `status` read in a partial clone when Git is older than 2.44 (see
   * {@link lazyFetches}), with the message for `read`; a `status` read is also refused with an
   * populated submodule (see {@link submoduleLazyFetches}), since `status` recurses into
   * submodules while `merge-tree` does not. It runs before the preview runs any other command, and
   * in place of the status read.
   */
  private async refuseLazyFetch(
    repo: string,
    invocation: HarnessInvocation,
    read: 'preview' | 'status',
  ): Promise<void> {
    const version = await this.lazyFetches(repo, invocation);
    if (version !== null) throw new ConfigurationError(partialCloneGitMessage(version, read));
    if (read !== 'status') return;
    const submodules = await this.submoduleLazyFetches(repo, invocation);
    if (submodules !== null) throw new ConfigurationError(submodulesGitMessage(submodules));
  }

  /**
   * The `git --version` output (or a stand-in when it is empty) when the repository is a partial
   * clone (`extensions.partialClone` or a `remote.<name>.promisor` is configured) and Git is older
   * than 2.44, otherwise null: older Git ignores `GIT_NO_LAZY_FETCH`, so a missing object would be
   * fetched from the promisor remote into the repository. Both reads go through the read-only
   * driver; `--version` runs only in a partial clone. Memoized per run, cleared on failure.
   */
  private lazyFetches(repo: string, invocation: HarnessInvocation): Promise<string | null> {
    this.lazyFetch ??= this.olderGitWith(
      repo,
      invocation,
      '^(extensions\\.partialclone|remote\\..*\\.promisor)$',
    ).catch((error: unknown) => {
      this.lazyFetch = undefined;
      throw error;
    });
    return this.lazyFetch;
  }

  /**
   * The `git --version` output (or a stand-in when it is empty) when a submodule is populated (the
   * index has a gitlink whose `<path>/.git` exists, whatever the submodule's configuration says)
   * and Git is older than 2.44, otherwise null: `status` recurses into populated submodules, any of
   * which can be a partial clone, so this conservatively refuses without reading the submodules'
   * own configuration. The index listing goes through the read-only driver on the run's signal;
   * `--version` runs only when a submodule is populated. Memoized per run, cleared on failure.
   */
  private submoduleLazyFetches(
    repo: string,
    invocation: HarnessInvocation,
  ): Promise<string | null> {
    this.submoduleLazyFetch ??= (async () => {
      const git = this.readOnly;
      if (!git) return null;
      const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
      const index = await git.run(repo, ['ls-files', '--stage', '-z'], shared);
      return (await populatedSubmodule(repo, index.stdout))
        ? this.olderGit(git, repo, shared)
        : null;
    })().catch((error: unknown) => {
      this.submoduleLazyFetch = undefined;
      throw error;
    });
    return this.submoduleLazyFetch;
  }

  /**
   * The `git --version` output (or a stand-in when it is empty) when a configuration name matches
   * `pattern` and Git is older than 2.44, otherwise null. Both reads go through the read-only
   * driver on the run's signal; `--version` runs only when a name matches.
   */
  private async olderGitWith(
    repo: string,
    invocation: HarnessInvocation,
    pattern: string,
  ): Promise<string | null> {
    const git = this.readOnly;
    if (!git) return null;
    const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
    const names = await git.run(repo, ['config', '--name-only', '--get-regexp', pattern], shared, {
      codes: [0, 1],
    });
    if (names.code !== 0 || names.stdout.trim() === '') return null;
    return this.olderGit(git, repo, shared);
  }

  /** The `git --version` output (or a stand-in when it is empty) when Git is older than 2.44, otherwise null. */
  private async olderGit(
    git: WorktreeGit,
    repo: string,
    invocation: HarnessInvocation,
  ): Promise<string | null> {
    const version = await git.text(repo, ['--version'], invocation);
    return honorsNoLazyFetch(version) ? null : version || 'an unknown Git version';
  }

  /**
   * The run's quarantined driver: a fresh `0700` temporary object directory with the repository's
   * object directory (read through the read-only driver first) as its alternate. Created once and
   * shared by every later rehearsal Git command, so a preview's commit stays resolvable by later
   * steps of the same rehearsal.
   */
  private quarantined(repo: string, invocation: HarnessInvocation): Promise<WorktreeGit> {
    const { git, runner } = this;
    if (!git || !runner) throw new Error('Dry-run merge preview requires a process runner.');
    if (this.disposed) throw new Error('Dry-run merge preview ran after the rehearsal ended.');
    const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
    this.quarantine ??= (async () => {
      // Read-only and before any merge-tree: Git would run a configured driver during the preview.
      const drivers = await git.run(
        repo,
        ['config', '--name-only', '--get-regexp', '^merge\\..*\\.driver$'],
        shared,
        { codes: [0, 1] },
      );
      const names = drivers.stdout.split('\n').filter((name) => name !== '');
      if (drivers.code === 0 && names.length)
        throw new ConfigurationError(customMergeDriversMessage(names));
      // With merge.renormalize, merge-tree runs clean and smudge filters, which are commands too.
      const renormalize = await git.run(
        repo,
        ['config', '--type=bool', '--get', 'merge.renormalize'],
        shared,
        { codes: [0, 1] },
      );
      if (renormalize.code === 0 && renormalize.stdout.trim() === 'true') {
        const filters = await git.run(
          repo,
          ['config', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'],
          shared,
          { codes: [0, 1] },
        );
        const commands = filters.stdout.split('\n').filter((name) => name !== '');
        if (filters.code === 0 && commands.length)
          throw new ConfigurationError(customMergeFiltersMessage(commands));
      }
      const alternate = await git.text(
        repo,
        ['rev-parse', '--path-format=absolute', '--git-path', 'objects'],
        shared,
      );
      if (!isAbsolute(alternate))
        throw new Error('Git did not report an absolute object directory.');
      const objects = await mkdtemp(join(tmpdir(), 'quiet-choir-rehearsal-objects-'));
      this.objects = objects;
      const quarantined = new WorktreeGit(runner, { quarantine: { objects, alternate } });
      this.git = quarantined;
      return quarantined;
    })().catch((error: unknown) => {
      this.quarantine = undefined;
      throw error;
    });
    return this.quarantine;
  }

  /**
   * Remove the quarantine's temporary object directory, if a merge preview created one. Called once
   * the run has drained; idempotent, and a removal failure is ignored (the directory is under the
   * system temporary directory).
   */
  public async dispose(): Promise<void> {
    this.disposed = true;
    await this.quarantine?.catch(() => undefined);
    const objects = this.objects;
    this.objects = undefined;
    if (objects !== undefined)
      await rm(objects, { recursive: true, force: true }).catch(() => undefined);
  }

  /**
   * The integration a real merge would compute, after the real merge's checks: the ledger checks
   * of a run without a ledger (see {@link initialize}) and the target checks (`checkMergeTarget`),
   * for a no-op merge too, so an invalid, checked-out or symbolic branch target and a dirty
   * `checkout` target fail with the real error. Unchanged inputs return the no-op result: nothing
   * merged, no conflicts, and the target's current commit (an existing branch target, otherwise
   * HEAD). `onto` and `from` pin the start and refuse a target that moved, as in the real merge
   * (`mergeStart`, #768). A `branch` or `checkout` target's current commit is the last preview into
   * it in this rehearsal, if any, and a resolved preview into one (a no-op included, which creates a
   * missing branch) becomes its tip for later previews and fresh isolation bases, as the real merge
   * would move it; a `ref` target moves nothing, so it reads but never sets a tip. Previews run one at a
   * time in call order, as real merges do under the run's integration lock. Captured commits and
   * handles (resolved from the copied ledger as a real merge does) are previewed with the real
   * integration in the run's quarantine, dated `date` (the attempt's start, as in a real run), so
   * `merged` and `conflicts` match a real merge while the commit is discarded after the rehearsal.
   * A `step` that recorded its preparation is previewed from it instead (see
   * {@link previewPrepared}).
   * Nothing is pinned, recorded in `step.merge` or published, and no repository lock is taken: the
   * target check's worktree listing waits only for this process's administration queue.
   * Under the probe, any inputs merge cleanly onto the placeholder commit: every captured
   * commit is reported merged, in order, and a handle contributes nothing, since its latest commit
   * is unknown without Git.
   */
  public async merge(
    id: string,
    inputs: readonly (WorktreeChange | WorktreeHandle)[],
    options: MergeOptions,
    context: Omit<StepContext, 'exec'>,
    step: StepRecord,
    date: string,
  ): Promise<{ result: MergeResult; event: RehearsalWorktreeEvent }> {
    const target = options.target ?? 'ref';
    const kind = typeof target === 'object' ? 'branch' : target;
    const event = (
      result: MergeResult,
      baseSource: 'resolved' | 'recorded' | 'placeholder',
    ): { result: MergeResult; event: RehearsalWorktreeEvent } => ({
      result,
      event: {
        kind: 'merge',
        stepId: id,
        attempt: context.attempt,
        commit: result.commit,
        inputs: inputs.length,
        target: kind,
        baseSource,
        merged: [...result.merged],
        conflicts: result.conflicts.map((conflict) => ({
          commit: conflict.commit,
          files: [...conflict.files],
        })),
      },
    });
    if (this.probe) {
      const merged = inputs.flatMap((input) =>
        'id' in input || input.commit === null ? [] : [input.commit],
      );
      return event({ ...this.placeholderResult(options), merged }, 'placeholder');
    }
    const previous = this.integration;
    let done = (): void => undefined;
    this.integration = new Promise<void>((resolve) => {
      done = resolve;
    });
    try {
      await previous;
      return event(...(await this.preview(id, inputs, options, context, step, date, target)));
    } finally {
      done();
    }
  }

  /** The result of a merge that has no repository to compute in: what it pins, else placeholders. */
  private placeholderResult(options: MergeOptions): MergeResult {
    const base = pinnedBase(options) ?? placeholderCommit;
    return { base, commit: options.from?.commit ?? base, merged: [], conflicts: [] };
  }

  /** {@link merge} outside the probe, run in its turn: the result and its base source. */
  private async preview(
    id: string,
    inputs: readonly (WorktreeChange | WorktreeHandle)[],
    options: MergeOptions,
    context: Omit<StepContext, 'exec'>,
    step: StepRecord,
    date: string,
    target: NonNullable<MergeOptions['target']>,
  ): Promise<[MergeResult, 'resolved' | 'recorded' | 'placeholder']> {
    const prepared = step.merge;
    // The same ownership check and mapping as a real merge. No rehearsed effect changes a handle, so
    // the copied ledger holds exactly what a real resume would merge.
    const changes =
      prepared?.changes ??
      inputs.map((input) => ('id' in input ? this.handleState(input).change : input));
    const invocation = this.invocation(id, context);
    const repo = await this.repo(invocation);
    if (repo === null) {
      if (
        changes.some((change) => change.commit !== null) ||
        (options.from !== undefined && options.from.commit !== placeholderCommit)
      )
        throw new ConfigurationError(previewNeedsRepositoryMessage);
      return [this.placeholderResult(options), 'placeholder'];
    }
    // The real merge's ledger and target checks come first, in its order, whatever the inputs.
    await this.initialize(repo, invocation);
    if (prepared)
      return [await this.previewPrepared(id, repo, prepared, options, invocation), 'recorded'];
    await this.checkTarget(repo, target, invocation);
    // Before the preview resolves anything: older Git could lazy-fetch a captured commit.
    if (changes.some((change) => change.commit !== null) || pinnedBase(options) !== undefined)
      await this.refuseLazyFetch(repo, invocation, 'preview');
    // The ref a real merge would move. A checkout target on a branch uses the branch's ref, so a
    // fresh isolation based on that branch's name sees the preview (a branch target naming the
    // checked-out branch fails the target check above, as in a real run).
    const moved =
      typeof target === 'object'
        ? `refs/heads/${target.branch}`
        : target === 'checkout'
          ? await this.checkoutRef(repo, invocation)
          : null;
    const tip = moved === null ? null : await this.tip(repo, moved, invocation);
    // The target as the real merge names it, whatever branch the checkout is on.
    const label = target === 'checkout' ? 'HEAD' : moved;
    const head = mergeStart(options, label, tip, tip ?? (await this.headTip(repo, invocation)));
    for (const commit of mergeCommits(changes, options))
      if ((await this.revision(repo, commit, invocation)) !== commit) throw unavailableMergeInput();
    if (options.from) {
      const { commit } = options.from;
      const git = this.git;
      // `from` always has a checkout or branch target, so `moved` is the ref it moves.
      if (git && label !== null) await checkDescent(git, repo, commit, head, label, invocation);
      if (target === 'checkout') await this.refuseOverwrites(repo, tip, commit, invocation);
      if (moved !== null) this.tips.set(moved, commit);
      return [publishedResult(options.from, head), 'resolved'];
    }
    if (changes.every((change) => change.commit === null)) {
      // The real no-op merge still creates a missing target branch at its base.
      if (moved !== null) this.tips.set(moved, head);
      return [{ base: head, commit: head, merged: [], conflicts: [] }, 'resolved'];
    }
    const git = await this.quarantined(repo, invocation);
    const custom = options.commit
      ? await resolveCommit(git, repo, options.commit, invocation)
      : undefined;
    const result = await computeIntegration(
      this.integrationRuntime(git, repo, invocation),
      id,
      head,
      changes,
      options,
      date,
      custom,
      invocation,
    );
    if (target === 'checkout') await this.refuseOverwrites(repo, tip, result.commit, invocation);
    if (moved !== null) this.tips.set(moved, result.commit);
    return [result, 'resolved'];
  }

  /**
   * Refuse a preview that moves the checkout from `tip` to `commit` where Git would refuse the real
   * fast-forward: `commit` adds a file whose place holds one that Git does not track, ignored or not.
   * The reason and the target are those of the real refusal; the message is the rehearsal's own.
   */
  private async refuseOverwrites(
    repo: string,
    tip: string | null,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const { git, readOnly } = this;
    if (!git || !readOnly || tip === null || tip === commit) return;
    const added = await git.run(repo, [...addedEntries, tip, commit], invocation);
    const untracked = new Set<string>();
    const occupied = new Set<string>();
    for (const { path, newMode } of rawTreeChanges(added.stdout)) {
      const found = await occupant(repo, path);
      // Git leaves the files of a directory alone when a submodule goes there.
      if (!found || (found.directory && newMode === gitlinkMode)) continue;
      if (found.nested) untracked.add(found.path);
      else occupied.add(`:(literal)${found.path}`);
    }
    if (occupied.size > 0) {
      // A tracked occupant is one that `commit` removes, so Git would make room for the new file.
      const others = ['ls-files', '--others', '-z', '--', ...occupied];
      const { stdout } = await readOnly.run(repo, others, invocation);
      for (const path of stdout.split('\0')) if (path !== '') untracked.add(path);
    }
    if (untracked.size > 0)
      throw refusedMerge(
        { reason: 'publish-refused', target: 'HEAD' },
        new Error(
          `Git would refuse to fast-forward the checkout over files that it does not track; move or remove them: ${listed([...untracked])}`,
        ),
      );
  }

  /** Where a preview computes: `git` is the quarantined driver whenever a commit is created. */
  private integrationRuntime(
    git: WorktreeGit,
    repo: string,
    invocation: HarnessInvocation,
  ): IntegrationRuntime {
    return {
      git,
      repo,
      commit: (tree, parents, message, date, identity) =>
        commitTree(git, repo, tree, parents, message, date, invocation, identity),
    };
  }

  /**
   * The merge a real resume of a recorded preparation would finish (#512), in its order: the
   * recorded or computed result first, so a conflict fails before a moved target does, then the
   * checks before publication. Nothing is looked up again: neither the target's or HEAD's commit
   * at preparation, nor the inputs, date or commit identity. A recorded result needs no quarantine,
   * since the real run already created and pinned its commit.
   */
  private async previewPrepared(
    id: string,
    repo: string,
    prepared: MergePreparation,
    options: MergeOptions,
    invocation: HarnessInvocation,
  ): Promise<MergeResult> {
    const checks = this.targetChecks(repo, invocation);
    if (!checks) throw new ConfigurationError(previewNeedsRepositoryMessage);
    let { git } = checks;
    if (!prepared.result && prepared.changes.some((change) => change.commit !== null)) {
      await this.refuseLazyFetch(repo, invocation, 'preview');
      git = await this.quarantined(repo, invocation);
    }
    const result = await preparedResult(
      this.integrationRuntime(git, repo, invocation),
      id,
      prepared,
      options,
      invocation,
    );
    if (prepared.target === 'checkout') await this.refuseLazyFetch(repo, invocation, 'status');
    // As in an unprepared preview: a checkout target on a branch moves the branch's ref, and a
    // `ref` target only its own private ref, which no other step names.
    const target =
      prepared.target === 'checkout' ? await this.checkoutRef(repo, invocation) : prepared.ref;
    const tip = () => this.tip(repo, target, invocation);
    await checkPublication(checks, prepared, result, tip, invocation);
    if (prepared.target === 'checkout')
      await this.refuseOverwrites(repo, await tip(), result.commit, invocation);
    if (prepared.target !== 'ref') this.tips.set(target, result.commit);
    return result;
  }
}
