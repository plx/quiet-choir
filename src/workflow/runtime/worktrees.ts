import { commitTree, integrate, type CommitIdentity } from './worktree-merge.js';
import type { MergeOptions, MergeResult, WorktreeChange } from './worktree-model.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, readlink, realpath, rm, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { WorktreeGit, changedFiles, commitId } from '../../worktrees/git.js';
import type { ProcessRunner } from './exec-model.js';
import { hookCommand } from './configuration-layers.js';
import {
  CheckoutPreparation,
  filesCommand,
  mainWorktree,
  type NewCheckout,
  type PreparationSettings,
} from './worktree-preparation.js';
import type { HarnessInvocation, StepContext } from './model.js';
import type { RunRecord, StepRecord, AttemptRecord } from './record.js';
import type {
  WorktreeBase,
  WorktreeHandle,
  WorktreePolicy,
  WorktreeSetupContext,
} from './worktree-model.js';
import type { ResolvedWorktree, WorktreeLedger, WorktreeStep } from './worktree-schema.js';
import { resolveWorktree } from './worktree-schema.js';
import { changedReadCheckout, keptCheckout, lostCheckout } from './saved-report.js';
import { errorKind, worktreeReadViolationCode } from './step-error.js';
import { defaultStateDir } from './paths.js';
import { digest } from './json.js';
import { CheckpointError } from './checkpoint.js';
import { ConfigurationError } from './configuration-error.js';
import { ExecError } from './exec-error.js';
import { filePath } from './files.js';
import {
  creationLockReason,
  deleteOwnedCache,
  isUnlinked,
  lostRegistration,
  lstatIfPresent,
  repairGitFile,
  repairWorktreeRegistrations,
} from './worktree-recovery.js';
import { acquireWorktreeAdminLock, worktreeAdminLockPath } from './worktree-admin-lock.js';
import { checkWorktreePolicy } from './worktree-policy.js';
import {
  capturePathspecs,
  capturedSymlinks,
  coveringName,
  exactPattern,
  hasTrackedChange,
  rawTreeChanges,
  stepNames,
  symlinkEscapes,
  untrackedPaths,
  type RawTreeChange,
} from './worktree-capture.js';

/** Whether `path` is `root` or inside it, lexically. @internal */
export function within(root: string, path: string): boolean {
  const part = relative(root, path);
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`));
}

/**
 * The configuration error message for a base that does not resolve to a commit. Shared with dry-run
 * rehearsal so a rehearsal reports exactly what the real run would. @internal
 */
export function unresolvedBaseMessage(base: WorktreeBase | undefined): string {
  const revision = base === undefined ? 'HEAD' : typeof base === 'string' ? base : base.commit;
  return base === undefined
    ? `Worktree isolation cannot resolve base ${revision} to a commit; the repository has no committed HEAD.`
    : `Worktree isolation cannot resolve base ${revision} to a commit.`;
}

/** The configuration error message for an isolated cwd outside the repository. @internal */
export const isolatedCwdOutsideMessage = 'Isolated cwd must be inside the source repository.';

/** The configuration error message for a cache root inside the source checkout. @internal */
export const rootInsideCheckoutMessage = 'worktrees.root must be outside the source checkout.';

/**
 * The warning a run records when the source checkout has uncommitted or untracked changes as its
 * worktree ledger is created. Shared with dry-run rehearsal, which records the same text. @internal
 */
export const uncommittedSourceWarning =
  'Worktree isolation sees committed files only; the source checkout has uncommitted changes.';

/**
 * The configuration error message for `git --version` output older than Git 2.38 (or output that
 * names no version), or null when the version is supported. Pure; shared with dry-run rehearsal so
 * a rehearsal refuses old Git exactly as the real run does. @internal
 */
export function gitVersionRefusal(version: string): string | null {
  const match = /git version (\d+)\.(\d+)/u.exec(version);
  return !match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 38)
    ? `Worktree isolation requires Git 2.38 or newer; found ${version}.`
    : null;
}

/**
 * The warning a run records when `worktrees.root` asks for another cache root than the one its
 * ledger pinned on first use, which a later execution cannot relocate; null when no root is asked
 * for or it is the pinned one. Reads paths only; shared with dry-run rehearsal, which records the
 * same text. @internal
 */
export async function pinnedRootWarning(
  cwd: string,
  root: string | undefined,
  pinned: string,
): Promise<string | null> {
  if (root === undefined) return null;
  const requested = await filePath(cwd, root, true).catch(() => resolve(cwd, root));
  return requested === pinned
    ? null
    : `worktrees.root ${requested} differs from the cache root ${pinned} this run pinned on first use; the run keeps using ${pinned}.`;
}

/**
 * Whether Git ran and refused the command with a nonzero exit, as outside a repository. A spawn or
 * I/O error, a timeout, a signal or oversized output is a failure of Git itself. @internal
 */
export function gitRefused(cause: unknown): boolean {
  if (!(cause instanceof ExecError) || cause.kind !== 'process') return false;
  const { code, signal } = cause.diagnostics;
  return code !== null && code !== 0 && signal === null;
}

/** The cause's message for one line of a configuration error; Git's stderr ends in a newline. */
function causeText(cause: unknown): string {
  return (cause instanceof Error ? cause.message : String(cause)).trim();
}

/** The default cache container for a repository, outside the checkout. @internal */
export function defaultWorktreeRoot(repo: string): string {
  return join(dirname(defaultStateDir(repo)), 'worktrees');
}

/** The warning a run records when it repairs the registration of the checkout at `path`. */
function repairedRegistration(path: string): string {
  return `Repaired interrupted Git worktree registration: ${path}`;
}

/** One entry of `git worktree list`. */
interface WorktreeRegistration {
  /** Why it is locked, empty when no reason was given; undefined when it is not locked. */
  readonly lock: string | undefined;
}

/** What `git worktree list --porcelain -z` says about `path`, or undefined when it is not listed. */
function worktreeRegistration(output: string, path: string): WorktreeRegistration | undefined {
  const lines = output
    .split('\0\0')
    .map((entry) => entry.split('\0'))
    .find(([first]) => first === `worktree ${path}`);
  const lock = lines?.find((line) => /^locked(?: |$)/u.test(line));
  return lines && { lock: lock?.slice('locked '.length) };
}

/**
 * Whether Git was killed while it created this checkout. Git holds its own lock until the checkout
 * is complete, and the cache stays `planned` until then. Only this run creates the path: its earlier
 * recorded processes are gone once it owns the run, and a live `git worktree add` of this process
 * holds the administration lock that listed the registration. A Git process that its killed owner
 * had not recorded yet is not seen (ADR 0022). Any other lock is someone else's.
 */
function creationWasKilled(
  cache: WorktreeLedger['caches'][string],
  registration: WorktreeRegistration | undefined,
): boolean {
  return cache.state === 'planned' && registration?.lock === creationLockReason;
}

/** Whether `file` is a regular file with exactly the bytes of the Git blob `oid`, unconverted. */
async function holdsBlob(file: string, oid: string): Promise<boolean> {
  // It may be gone: `git add` does not look at a file that the agent marked with --skip-worktree.
  const info = await lstat(file).catch(() => undefined);
  if (!info?.isFile()) return false;
  const hash = createHash(oid.length === 40 ? 'sha1' : 'sha256');
  hash.update(`blob ${String(info.size)}\0`);
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex') === oid;
}

/**
 * A text that changes when the file at `path`, or anything in the directory there, is written,
 * replaced, added or removed. It reads metadata only, no contents.
 */
async function fileState(path: string): Promise<string> {
  try {
    const stat = await lstat(path);
    const own = `${String(stat.ino)} ${String(stat.size)} ${String(stat.ctimeMs)}`;
    if (!stat.isDirectory()) return own;
    const hash = createHash('sha256').update(own);
    // One at a time: a dependency tree can hold a hundred thousand files.
    for (const name of (await readdir(path)).sort())
      hash.update(`\0${name}\0${await fileState(join(path, name))}`);
    return hash.digest('hex');
  } catch {
    // What this process cannot read, setup normally cannot write either.
    return 'unreadable';
  }
}

/** The {@link fileState} of each of `names` below `root`. */
async function fileStates(root: string, names: Iterable<string>): Promise<Map<string, string>> {
  return new Map(
    await Promise.all(
      Array.from(names, async (name) => [name, await fileState(join(root, name))] as const),
    ),
  );
}

/** One handle cannot be prepared again until its prior outcome has committed. @internal */
class HandleLocks {
  private readonly tails = new Map<string, Promise<void>>();

  public async acquire(key: string, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    const prior = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => next);
    this.tails.set(key, tail);
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => {
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new Error('Worktree queue cancelled.'));
      };
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      await Promise.race([prior, cancelled]);
      signal.throwIfAborted();
    } catch (error) {
      release();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
      void tail.then(() => {
        if (this.tails.get(key) === tail) this.tails.delete(key);
      });
    }
    return release;
  }
}

/**
 * Git reads every registered worktree's metadata while adding or listing one, so a concurrent add can
 * expose another's half-written admin directory ("failed to read .../commondir"). Every
 * administrative command (`worktree add`, `list`, `remove` and registration repair), and the copying
 * of ignored files by waft, which reads that metadata too, is serialized per common Git directory, so
 * linked checkouts of one repository share a single lock, in two layers. This in-process queue orders
 * the calls of every run in this process without polling. Inside it, the repository lock at
 * `<common Git dir>/quiet-choir/worktree-admin.lock` excludes other processes, including
 * `workflow clean` alongside a live run, and recovers a dead owner's lock automatically (ADR 0032). A
 * dry-run's merge target check takes only this queue (see {@link queueAdministration}). Git commands
 * run outside quiet-choir, such as a manual `git worktree add`, are not serialized.
 */
const administration = new HandleLocks();

/**
 * Run one worktree administration command while holding the repository's in-process queue entry
 * and its interprocess lock. A release failure after successful work is thrown; after failed work
 * the work's error wins. Either way the lock can never hang a later call. @internal
 */
export async function administer<T>(
  commonGitDir: string,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const release = await administration.acquire(commonGitDir, signal);
  try {
    const unlock = await acquireWorktreeAdminLock(commonGitDir, { signal });
    let result: T;
    try {
      result = await work();
    } catch (error) {
      // The work's failure is the attempt's outcome. A release that fails hands the lock to
      // recovery for every process; if even that fails, this process's next call recovers it.
      await unlock().catch(() => undefined);
      throw error;
    }
    await unlock();
    return result;
  } finally {
    release();
  }
}

/**
 * Run `work` while holding only the repository's in-process administration queue entry, without
 * the interprocess lock. Dry-run rehearsal lists worktrees this way (#312): taking the lock would
 * create `<common Git dir>/quiet-choir/worktree-admin.lock`, a write into the repository, while the
 * queue writes nothing and still orders the listing against every run in this process. A concurrent
 * `worktree add` in another process is not excluded, so the listing can rarely fail while one is
 * half written. @internal
 */
export async function queueAdministration<T>(
  commonGitDir: string,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const release = await administration.acquire(commonGitDir, signal);
  try {
    return await work();
  } finally {
    release();
  }
}

/**
 * How long cleanup waits for the administration lock before warning instead. Unlike a live
 * attempt, cleanup has no caller to cancel it, so another process's stuck holder must not hang it.
 * Mutable only so tests can shorten it. @internal
 */
export const cleanupAdminWait = { ms: 30_000 };

/** `administer` for cleanup: the lock wait is bounded and a timeout reads as a plain message. */
async function administerBounded<T>(commonGitDir: string, work: () => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(cleanupAdminWait.ms);
  try {
    return await administer(commonGitDir, signal, work);
  } catch (error) {
    if (signal.aborted && error === signal.reason)
      throw new Error(
        `Timed out waiting for the worktree administration lock at ${worktreeAdminLockPath(commonGitDir)}`,
        { cause: error },
      );
    throw error;
  }
}

/**
 * The ledger entry of a handle this run created with `ctx.worktree`, or the same
 * {@link ConfigurationError} a real effect on it raises when the ledger has no matching entry (a
 * foreign, forged or forked handle). Pure. @internal
 */
export function ownedHandle(
  handle: WorktreeHandle,
  ledger: WorktreeLedger | undefined,
): WorktreeLedger['handles'][string] {
  const saved =
    ledger && Object.hasOwn(ledger.handles, handle.id) ? ledger.handles[handle.id] : undefined;
  if (saved?.handle.path !== handle.path || saved.handle.base !== handle.base)
    throw new ConfigurationError(
      'Worktree handle does not belong to this run; create it with ctx.worktree.',
    );
  return saved;
}

/** The change a merge integrates for a handle: its latest committed snapshot over its base. @internal */
export function handleChange(saved: WorktreeLedger['handles'][string]): WorktreeChange {
  return {
    base: saved.handle.base,
    commit: saved.latest === saved.handle.base ? null : saved.latest,
    ref: saved.ref,
    files: [],
  };
}

/** Files a message names before it only counts the rest. */
const filesShown = 10;

/** The files as a message lists them. */
function fileList(files: readonly string[]): string {
  const more = files.length - filesShown;
  return `${files.slice(0, filesShown).join(', ')}${more > 0 ? `, and ${String(more)} more` : ''}`;
}

/** Names of copied files that the run saves for one checkout. */
const copiedNamesKept = 50;

/** The failure of a call with `access: 'read'` that changed its checkout. */
function readViolation(id: string, files: WorktreeChange['files']): Error {
  return Object.assign(
    new Error(
      `Step ${id} declared read access but changed its checkout: ${fileList(files.map(({ path, status }) => `${status} ${path}`))}.`,
    ),
    { code: worktreeReadViolationCode },
  );
}

/** How the first effect of a checkout uses it. */
interface CheckoutUse {
  /** The checkout belongs to a handle, whose files outlive this effect. */
  readonly shared: boolean;
  /** The effect's changes are captured. */
  readonly captures: boolean;
  readonly access: NewCheckout['access'];
  /** A later attempt may go on in this checkout, or capture what a session left there. */
  readonly resumable: boolean;
}

/** The files of one submodule that are in none of its commits. */
interface SubmoduleFiles {
  /** Where the submodule is, from the root of the checkout that was asked about. */
  readonly name: string;
  /** Tracked files that differ from its commit, from the root of the submodule. */
  readonly changed: readonly string[];
  /** New files that Git does not ignore; a whole new directory is one name. */
  readonly added: readonly string[];
}

/** What a {@link WorktreeLease} needs of the checkout it is on. */
interface LeasedCheckout {
  readonly id: string;
  readonly attempt: AttemptRecord;
  readonly ledger: WorktreeLedger;
  readonly cache: WorktreeLedger['caches'][string];
  /** The attempt's receipt, which the capture fills in. */
  readonly state: WorktreeStep;
  readonly cwd: string;
  /** The commit that the checkout started from. */
  readonly start: string;
  /** The ledger entry of a shared handle; undefined for a checkout of the attempt's own. */
  readonly saved: WorktreeLedger['handles'][string] | undefined;
  readonly captures: boolean;
  /** What the preparation put there, which a snapshot leaves out. */
  readonly prepared: ReadonlySet<string>;
  /** The tree that a read-only call must leave as it is. */
  readonly expected: string | undefined;
  /**
   * The {@link fileState} of what was uncommitted in the submodules before the effect. Empty in a
   * checkout that a resume takes up again: there `prepared` holds the names.
   */
  readonly inSubmodules: ReadonlyMap<string, string>;
  readonly invocation: HarnessInvocation;
  readonly release: () => void;
}

/** Whether a program can start in `directory`, and is then inside the checkout at `path`. */
async function startsInside(path: string, directory: string): Promise<boolean> {
  try {
    const real = await realpath(directory);
    return within(path, real) && (await lstat(real)).isDirectory();
  } catch {
    return false;
  }
}

/** Drop what only a further use of this checkout needed. */
function forgetPreparation(cache: WorktreeLedger['caches'][string]): void {
  delete cache.preparedPaths;
  delete cache.readTree;
  delete cache.created;
}

/** A live attempt owns the handle through result validation, capture, and durable save. @internal */
export interface WorktreeLease {
  readonly cwd: string;
  /**
   * Snapshot the checkout and return its change. For a command or a local step on a fresh checkout
   * it takes no snapshot, and the change is always empty.
   */
  capture(): Promise<WorktreeStep>;
  completed(): void;
  failed(): void;
  release(): void;
  /** See {@link RunWorktrees.retire}. */
  retire(): Promise<void>;
}

/** Runtime-owned Git lifecycle above all harness adapters. @internal */
export class RunWorktrees {
  private initialization: Promise<WorktreeLedger> | undefined;
  private adminKeyPromise: Promise<string> | undefined;
  private recovery: Promise<void> | undefined;
  private readonly locks = new HandleLocks();
  /** The base pins of per-call isolation that this execution made or is making, by commit. */
  private readonly basePins = new Map<string, Promise<void>>();
  /** The checkouts that this execution has removed, or tried to, before its end. */
  private readonly retired = new Set<string>();
  /** The repository's main worktree (null when it is bare), looked up once per execution. */
  private main: Promise<string | null> | undefined;
  private readonly git: WorktreeGit | undefined;
  private readonly preparation: CheckoutPreparation | undefined;

  public constructor(
    private readonly record: RunRecord,
    runner: ProcessRunner | undefined,
    private readonly policy: WorktreePolicy,
    private readonly save: () => Promise<void>,
    private readonly invocation: (
      id: string,
      context: Pick<StepContext, 'signal' | 'attempt'>,
    ) => HarnessInvocation,
    private readonly runSignal?: AbortSignal,
    /**
     * A dry-run rehearsal synthesizes every worktree effect instead (`worktree-rehearsal.ts`), so
     * every Git command here is refused before it reaches the runner.
     */
    private readonly rehearsal = false,
    /** What prepares new checkouts. `workflow clean` and `rm` make none and leave it out. */
    private readonly settings: PreparationSettings = { files: 'off' },
  ) {
    this.git = runner === undefined ? undefined : new WorktreeGit(runner);
    this.preparation = runner === undefined ? undefined : new CheckoutPreparation(runner, settings);
    checkWorktreePolicy(policy);
  }

  private driver(): WorktreeGit {
    // An internal guard, not a configuration error: under rehearsal the runner never gets here.
    if (this.rehearsal) throw new Error('Dry-run rehearsal never runs worktree Git commands.');
    if (!this.git)
      throw new ConfigurationError(
        'Worktree isolation requires RunOptions.processRunner (for example, NodeProcessRunner).',
      );
    return this.git;
  }

  /**
   * The canonical common Git directory that every linked worktree of `ledger.repo` shares. It keys
   * the in-process `administration` queue and locates the interprocess repository lock, so
   * concurrent runs rooted at different linked checkouts of one repository, in this process or
   * another, serialize their `worktree add/list/remove` commands. Resolved
   * lazily (not stored on the ledger) so a resumed run needs no schema change; memoized per instance
   * and cleared on failure so a transient Git error does not stick.
   */
  private adminKey(ledger: WorktreeLedger, invocation: HarnessInvocation): Promise<string> {
    this.adminKeyPromise ??= (async () =>
      realpath(
        await this.driver().text(
          ledger.repo,
          ['rev-parse', '--path-format=absolute', '--git-common-dir'],
          invocation,
        ),
      ))().catch((error: unknown) => {
      this.adminKeyPromise = undefined;
      throw error;
    });
    return this.adminKeyPromise;
  }

  public async ledger(invocation: HarnessInvocation): Promise<WorktreeLedger> {
    if (this.record.worktrees) {
      const ledger = this.record.worktrees;
      this.recovery ??= (async () => {
        const relocated = await pinnedRootWarning(this.record.cwd, this.policy.root, ledger.root);
        if (relocated !== null) this.warn(relocated);
        if (!Object.values(ledger.caches).some((cache) => cache.state === 'planned')) return;
        const signal = this.runSignal ?? invocation.signal;
        const common = await this.adminKey(ledger, { ...invocation, signal });
        // Hold the repository's administration lock so no concurrent `worktree add`, in this
        // process or another, enumerates the registration while its commondir is being repaired.
        const repaired = await administer(common, signal, () =>
          repairWorktreeRegistrations(ledger, this.record.id, common, signal),
        );
        for (const path of repaired) this.warn(repairedRegistration(path));
        if (repaired.length) await this.save();
      })().catch((error: unknown) => {
        // Memoize only success, matching initialization, so a transient failure can retry.
        this.recovery = undefined;
        throw error;
      });
      await this.recovery;
      return ledger;
    }
    this.initialization ??= (async () => {
      const git = this.driver();
      const sharedInvocation = { ...invocation, signal: this.runSignal ?? invocation.signal };
      // Checkpoint failures and aborts keep their kind; anything else is a configuration error.
      const keepsKind = (cause: unknown): boolean =>
        cause instanceof CheckpointError || sharedInvocation.signal.aborted;
      let version: string;
      try {
        version = await git.text(this.record.cwd, ['--version'], sharedInvocation);
      } catch (cause) {
        if (keepsKind(cause)) throw cause;
        throw new ConfigurationError(
          `Worktree isolation requires an executable Git 2.38 or newer: ${causeText(cause)}`,
          { cause },
        );
      }
      const refusal = gitVersionRefusal(version);
      if (refusal !== null) throw new ConfigurationError(refusal);
      let top: string;
      try {
        top = await git.text(this.record.cwd, ['rev-parse', '--show-toplevel'], sharedInvocation);
      } catch (cause) {
        if (keepsKind(cause)) throw cause;
        throw new ConfigurationError(
          gitRefused(cause)
            ? `Worktree isolation requires a Git working tree with a committed HEAD: ${causeText(cause)}`
            : `Worktree isolation could not resolve the Git working tree because Git failed: ${causeText(cause)}`,
          { cause },
        );
      }
      let repo: string;
      try {
        repo = await realpath(top);
      } catch (cause) {
        if (keepsKind(cause)) throw cause;
        throw new ConfigurationError(
          `Worktree isolation could not resolve the Git working tree: ${causeText(cause)}`,
          { cause },
        );
      }
      // Canonicalize the parent before checking containment; a symlink cannot hide a nested cache.
      const requestedRoot = await filePath(
        this.record.cwd,
        this.policy.root ?? defaultWorktreeRoot(repo),
        true,
      );
      if (within(repo, requestedRoot)) throw new ConfigurationError(rootInsideCheckoutMessage);
      await mkdir(requestedRoot, { recursive: true, mode: 0o700 });
      const root = await realpath(requestedRoot);
      if (within(repo, root)) throw new ConfigurationError(rootInsideCheckoutMessage);
      const status = await git.text(
        repo,
        ['status', '--porcelain', '--untracked-files=normal', '--no-renames'],
        sharedInvocation,
      );
      if (status) this.warn(uncommittedSourceWarning);
      const ledger: WorktreeLedger = {
        namespace: randomUUID(),
        repo,
        root,
        caches: {},
        handles: {},
        refs: {},
      };
      this.record.worktrees = ledger;
      this.recovery = Promise.resolve(); // No preceding attempt exists in a new ledger.
      await this.save();
      return ledger;
    })().catch((error: unknown) => {
      // Memoize only success, so a corrected checkout or policy can initialize on a later call.
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  /** The repository's main worktree, or null when it is bare. Memoized once it is found. */
  private mainWorktree(
    ledger: WorktreeLedger,
    invocation: HarnessInvocation,
  ): Promise<string | null> {
    const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
    this.main ??= mainWorktree(
      {
        git: this.driver(),
        repo: ledger.repo,
        administer: async (work) =>
          administer(await this.adminKey(ledger, shared), shared.signal, work),
      },
      shared,
    ).catch((error: unknown) => {
      this.main = undefined;
      throw error;
    });
    return this.main;
  }

  /**
   * What copies ignored files into the checkout of `cache`, or null when nothing does or it was
   * done. Called before `git worktree add` too, so that no checkout is made when waft is missing.
   */
  private async filesFor(
    ledger: WorktreeLedger,
    cache: WorktreeLedger['caches'][string] | undefined,
    invocation: HarnessInvocation,
  ): Promise<Awaited<ReturnType<typeof filesCommand>>> {
    const { files } = this.settings;
    if (files === 'off' || cache?.created?.steps.includes('files')) return null;
    const main = files === 'auto' ? await this.mainWorktree(ledger, invocation) : null;
    return filesCommand(files, ledger.repo, main, (message) => {
      this.warn(message);
    });
  }

  /** The hook that has not run in the checkout of `cache` yet, or null. */
  private pendingHook(cache: WorktreeLedger['caches'][string] | undefined) {
    return cache?.created?.steps.includes('hook') ? null : hookCommand(this.settings.hook);
  }

  /**
   * Make a ready checkout usable: copy the ignored files and run the hook, each once per checkout,
   * and then run `worktrees.setup`. A shared checkout is marked as `preparing` meanwhile, so that
   * `ensureCache` makes it again when this does not finish. Returns the names of what this put
   * there: everything that Git ignores or does not track, except what an earlier step on the handle
   * left and nothing here changed. A whole ignored or new directory is one name. The untracked names
   * are saved, because staging passes over them. All names are saved only for a handle, whose files
   * outlive this step and a resume, and for an agent call whose checkout a later attempt may take up
   * or capture (`resumable`); the ledger is written often, and a build can leave thousands of them.
   * What a command or a local step does in a checkout of its own is not captured (`captures` is
   * false), so nothing is listed there.
   */
  private async prepareCheckout(
    context: WorktreeSetupContext,
    ledger: WorktreeLedger,
    { cache, fresh }: { cache: WorktreeLedger['caches'][string]; fresh: boolean },
    { shared, captures, access, resumable }: CheckoutUse,
    invocation: HarnessInvocation,
  ): Promise<ReadonlySet<string>> {
    const { setup } = this.policy;
    const prior = cache.preparedPaths;
    const files = await this.filesFor(ledger, cache, invocation);
    const { hook } = this.settings;
    const command = this.pendingHook(cache);
    const creates = files !== null || command !== null;
    if (creates && shared) cache.preparing = true;
    // A handle without the list is new, or had a preparation that did not finish: list what is there.
    if (!creates && setup === undefined && (prior || !shared)) return new Set(prior);
    const status = async (): Promise<string> =>
      (
        await this.driver().run(
          cache.path,
          [
            'status',
            '--porcelain',
            '-z',
            '--untracked-files=normal',
            '--ignored=matching',
            // Also names a submodule at another commit that the configuration tells Git to ignore.
            '--ignore-submodules=dirty',
          ],
          invocation,
        )
      ).stdout;
    let before = new Map<string, string>();
    if (prior) {
      before = await fileStates(cache.path, stepNames(untrackedPaths(await status(), true), prior));
      // Without the list, a preparation after an interrupted one counts everything it finds.
      delete cache.preparedPaths;
    }
    if (prior || cache.preparing) await this.save();
    const listed = async (present: string): Promise<string[]> => {
      const after = await fileStates(cache.path, before.keys());
      const untracked = untrackedPaths(present);
      if (untracked.length) cache.setupPaths = untracked;
      else delete cache.setupPaths;
      return untrackedPaths(present, true).filter(
        (name) => !before.has(name) || before.get(name) !== after.get(name),
      );
    };
    let prepared: string[] | undefined;
    if (creates) {
      const checkout: NewCheckout = {
        path: cache.path,
        base: context.base,
        access,
        source: ledger.repo,
        main: await this.mainWorktree(ledger, invocation),
      };
      const { preparation } = this;
      if (!preparation) throw new Error('Unreachable: driver() requires the runner.');
      let present = '';
      if (files) {
        const known = new Set(fresh ? [] : untrackedPaths(await status(), true));
        const copy = (): Promise<void> =>
          preparation.copyFiles(files.name, files.command(cache.path), checkout, invocation);
        // waft reads every linked worktree of the repository, so it fails while Git adds or removes
        // one. A slow copy then holds up the other checkouts, for its time limit at most. A command
        // of the operator's runs without the lock, because it can do anything.
        if (this.settings.files === 'auto')
          await administer(await this.adminKey(ledger, invocation), invocation.signal, copy);
        else await copy();
        await this.keepGitFile(
          ledger,
          cache.path,
          `Step ${context.stepId}: the command that copies ignored files (${files.name})`,
          invocation,
        );
        present = await this.restoreTracked(
          context,
          cache.path,
          `the command that copies ignored files (${files.name})`,
          status,
          invocation,
        );
        const names = untrackedPaths(present, true).filter((name) => !known.has(name));
        await this.recordCopied(ledger, cache, files.name, names, preparation);
      }
      if (hook && command !== null) {
        await preparation.runHook(
          hook,
          command,
          checkout,
          await this.adminKey(ledger, invocation),
          invocation,
        );
        await this.keepGitFile(
          ledger,
          cache.path,
          `Step ${context.stepId}: the hook worktree.created`,
          invocation,
        );
        present = await this.restoreTracked(
          context,
          cache.path,
          'the hook worktree.created',
          status,
          invocation,
        );
      }
      if (captures) prepared = await listed(present);
      if ((shared || resumable) && prepared) {
        cache.created = {
          steps: [
            ...new Set([
              ...(cache.created?.steps ?? []),
              ...(files ? ['files' as const] : []),
              ...(command === null ? [] : ['hook' as const]),
            ]),
          ],
          paths: [
            ...new Set([
              ...(cache.created?.paths ?? []),
              ...prepared,
              ...(await this.submoduleFiles(cache.path, context.base, invocation)).flatMap(
                ({ name, added }) => added.map((file) => `${name}/${file}`),
              ),
            ]),
          ],
        };
        // An effect has used this checkout, so a `setup` that fails now must not cost what it left.
        // In a new one `setup` counts too: it can fail because of a copied file.
        if (!fresh) delete cache.preparing;
        await this.save();
      }
    }
    if (setup !== undefined || prepared === undefined) {
      await setup?.(context);
      if (setup)
        await this.keepGitFile(
          ledger,
          cache.path,
          `Step ${context.stepId}: worktrees.setup`,
          invocation,
        );
      if (!captures) return new Set();
      prepared = await listed(await status());
    }
    if (shared || resumable) cache.preparedPaths = prepared;
    delete cache.preparing;
    await this.save();
    return new Set(prepared);
  }

  /**
   * Put the checkout's own `.git` file back before the next Git command there, with a warning, when
   * `source` replaced it. See {@link repairGitFile}.
   */
  private async keepGitFile(
    ledger: WorktreeLedger,
    path: string,
    source: string,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const other = await repairGitFile(path, await this.adminKey(ledger, invocation));
    if (other !== undefined)
      this.warn(
        `${source} replaced the .git file in the worktree checkout ${path} with the one of ${other}. The runtime put it back, because Git commands in the checkout would change that other one. Leave .git out of the copy.`,
      );
  }

  /** Put the index entries that match `pathspecs` back to their state in `start`. */
  private async restoreIndex(
    path: string,
    start: string,
    pathspecs: readonly string[],
    invocation: HarnessInvocation,
  ): Promise<void> {
    if (!pathspecs.length) return;
    await this.driver().run(
      path,
      ['reset', '--quiet', start, '--pathspec-from-file=-', '--pathspec-file-nul'],
      invocation,
      { input: pathspecs.map((pathspec) => `${pathspec}\0`).join('') },
    );
  }

  /**
   * What Git lists as different between `commit` and the checkout at `path`. A submodule whose own
   * files changed still has the recorded commit, so it is only listed when `inside` is set.
   */
  private async listedChanges(
    path: string,
    commit: string,
    invocation: HarnessInvocation,
    inside = false,
  ): Promise<RawTreeChange[]> {
    const { stdout } = await this.driver().run(
      path,
      [
        // The user can hide new files, and Git hands a setting from here on to each submodule.
        ...(inside ? ['-c', 'status.showUntrackedFiles=normal'] : []),
        'diff-index',
        '-z',
        '--no-renames',
        `--ignore-submodules=${inside ? 'none' : 'dirty'}`,
        commit,
        '--',
      ],
      invocation,
      // Git also looks into a checkout that a `.git` file leads to, and must not refresh its index.
      inside ? { env: { GIT_OPTIONAL_LOCKS: '0' } } : {},
    );
    return rawTreeChanges(stdout);
  }

  /** The tracked paths of the checkout at `path` that differ from `commit`. */
  private async trackedChanges(
    path: string,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<RawTreeChange[]> {
    const changes: RawTreeChange[] = [];
    for (const change of await this.listedChanges(path, commit, invocation))
      // Git also names a file that it would only store in another form; see `stage`.
      if (
        change.oldMode !== change.newMode ||
        !(await holdsBlob(join(path, change.path), change.oldOid))
      )
        changes.push(change);
    return changes;
  }

  /**
   * Put HEAD and the tracked files of the checkout at `path` to `commit`. HEAD is detached first: a
   * reset moves the branch that is checked out, and that one belongs to the user's repository.
   */
  private async resetTo(
    path: string,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<void> {
    await this.driver().run(path, ['update-ref', '--no-deref', 'HEAD', commit], invocation);
    await this.resetFiles(path, commit, invocation);
  }

  /**
   * A hard reset that leaves the checkouts of submodules alone. The lock of a killed Git goes first,
   * when there is one. With the user's setting
   * `submodule.recurse`, Git would go into them, also through a link to the user's own. Newer versions
   * of Git refuse to reset while a link stands in the place of a directory above a submodule; then the
   * link goes first.
   */
  private async resetFiles(
    path: string,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const reset = () =>
      this.driver().run(path, ['reset', '--hard', '--no-recurse-submodules', commit], invocation);
    try {
      await reset();
    } catch (error) {
      if (!gitRefused(error)) throw error;
      const unlocked = await this.removeIndexLock(path, invocation);
      const submodules = await this.changedSubmodules(path, commit, invocation);
      if (!(await this.removeLinks(path, submodules)) && !unlocked) throw error;
      await reset();
    }
  }

  /**
   * Delete the lock that Git leaves on the index of the checkout at `path` when it is killed with the
   * program that ran it, and that stops every later command there. Call it only while this run alone
   * uses the checkout, and after {@link keepGitFile}, so that the lock is never the user's. Returns
   * whether there was one.
   */
  private async removeIndexLock(path: string, invocation: HarnessInvocation): Promise<boolean> {
    const lock = await this.driver().text(
      path,
      ['rev-parse', '--path-format=absolute', '--git-path', 'index.lock'],
      invocation,
    );
    if (!(await lstatIfPresent(lock))) return false;
    await rm(lock, { force: true });
    return true;
  }

  /** The submodules that `commit` records and the checkout at `path` has not at that commit. */
  private async changedSubmodules(
    path: string,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<RawTreeChange[]> {
    return (await this.listedChanges(path, commit, invocation)).filter(
      ({ oldMode }) => oldMode === '160000',
    );
  }

  /**
   * Remove the links that stand in the place of these paths, or of directories above them, in the
   * checkout at `path`. Only the link goes; what it leads to stays. Returns whether there was one.
   */
  private async removeLinks(path: string, changes: readonly RawTreeChange[]): Promise<boolean> {
    let removed = false;
    for (const { path: name } of changes) {
      let current = path;
      for (const part of name.split('/')) {
        current = join(current, part);
        const entry = await lstat(current).catch(() => undefined);
        if (entry?.isDirectory()) continue;
        if (entry?.isSymbolicLink()) {
          await unlink(current);
          removed = true;
        }
        break;
      }
    }
    return removed;
  }

  /** The root of the checkout that Git uses in `directory`, without links. */
  private async topLevel(directory: string, invocation: HarnessInvocation): Promise<string> {
    return realpath(
      await this.driver().text(directory, ['rev-parse', '--show-toplevel'], invocation),
    );
  }

  /**
   * Whether the submodule at `directory`, in the checkout at `parent`, has a checkout of its own there.
   * A link or a `.git` file can lead to another one, such as a submodule of the user's main checkout,
   * whose files, index or HEAD a command here would change.
   */
  private async hasOwnCheckout(
    parent: string,
    directory: string,
    invocation: HarnessInvocation,
  ): Promise<boolean> {
    const driver = this.driver();
    const [top, git, ...rest] = (
      await driver.text(
        directory,
        ['rev-parse', '--show-toplevel', '--absolute-git-dir'],
        invocation,
      )
    ).split('\n');
    if (!top || !git || rest.length || (await realpath(top)) !== directory) return false;
    // Without a setting that says otherwise, Git takes the place of a `.git` file as the checkout,
    // whoever the Git directory belongs to. So what counts is where that directory is.
    const own = join(directory, '.git');
    const found = await realpath(git);
    if (found === own) return true;
    // A linked worktree names its `.git` file.
    const linked = await readFile(join(found, 'gitdir'), 'utf8').catch(() => undefined);
    if (linked !== undefined)
      return (await realpath(resolve(found, linked.trim())).catch(() => undefined)) === own;
    // Git keeps the submodules of a checkout, also of a linked worktree, below its Git directory.
    const above = await driver.text(parent, ['rev-parse', '--absolute-git-dir'], invocation);
    return within(join(await realpath(above), 'modules'), found);
  }

  /** Whether the repository of the checkout at `directory` has `commit`. */
  private async hasCommit(
    directory: string,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<boolean> {
    const { code } = await this.driver().run(
      directory,
      ['cat-file', '-e', `${commit}^{commit}`],
      invocation,
      { codes: [0, 1, 128] },
    );
    return code === 0;
  }

  /**
   * The submodules of the checkout at `path` with something to look at inside: those that Git calls
   * different from `commit`, also when only their files are (`changed`), and those that have
   * submodules themselves. Only one with a checkout of its own counts. Without a `.gitmodules` this
   * starts no process.
   */
  private async submodulesToOpen(
    path: string,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<{ name: string; directory: string; changed: boolean }[]> {
    if (!(await lstatIfPresent(join(path, '.gitmodules')))) return [];
    const changed = (await this.listedChanges(path, commit, invocation, true)).flatMap((change) =>
      change.newMode === '160000' ? [change.path] : [],
    );
    const names = new Set(changed);
    // A submodule can tell Git to ignore the changes in one of its own, and then looks unchanged.
    const declared = await this.driver().run(
      path,
      ['config', '--file', '.gitmodules', '-z', '--get-regexp', '^submodule\\..*\\.path$'],
      invocation,
      { codes: [0, 1] },
    );
    for (const entry of declared.stdout.split('\0').filter(Boolean)) {
      const name = entry.slice(entry.indexOf('\n') + 1);
      const inner = await lstatIfPresent(join(path, name, '.gitmodules')).catch(() => undefined);
      if (inner) names.add(name);
    }
    const open: { name: string; directory: string; changed: boolean }[] = [];
    for (const name of names) {
      const directory = join(path, name);
      // A declared path is only text, so it can also name this checkout itself or one above it.
      if (directory === path || !within(path, directory)) continue;
      if (await this.hasOwnCheckout(path, directory, invocation))
        open.push({ name, directory, changed: changed.includes(name) });
    }
    return open;
  }

  /** What is in no commit in the submodules of the checkout at `path`, at any depth. */
  private async submoduleFiles(
    path: string,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<SubmoduleFiles[]> {
    const found: SubmoduleFiles[] = [];
    for (const { name, directory } of await this.submodulesToOpen(path, commit, invocation)) {
      const { stdout } = await this.driver().run(
        directory,
        ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=dirty'],
        invocation,
      );
      const added = untrackedPaths(stdout);
      const changed = hasTrackedChange(stdout)
        ? (await this.trackedChanges(directory, 'HEAD', invocation)).map((change) => change.path)
        : [];
      if (added.length || changed.length) found.push({ name, changed, added });
      for (const inner of await this.submoduleFiles(directory, 'HEAD', invocation))
        found.push({ ...inner, name: `${name}/${inner.name}` });
    }
    return found;
  }

  /** The {@link fileState} of everything that is in no commit in a submodule of the checkout. */
  private async submoduleStates(
    path: string,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<Map<string, string>> {
    const files = await this.submoduleFiles(path, commit, invocation);
    return fileStates(
      path,
      files.flatMap(({ name, changed, added }) =>
        [...changed, ...added].map((file) => `${name}/${file}`),
      ),
    );
  }

  /**
   * Put the submodules of the checkout at `path` to the commits that `commit` records, after
   * {@link resetTo}, and their tracked files back, at any depth. With `kept` also remove their new
   * files, except those that the preparation put there. A submodule counts only when its own checkout
   * is inside this one ({@link hasOwnCheckout}); nothing is written elsewhere. A link in the place of
   * a submodule is removed, and its empty directory is made again.
   *
   * A submodule of the checkout itself that cannot be put back is an error, because the snapshot
   * records its commit. One further down only stays at its commit, with a warning: an effect that
   * succeeded can move `sub` without fetching what the new commit of `sub` records. `above` names the
   * submodule at `path`, ending in `/`. Returns the names of the submodules further down that are not
   * at the recorded commit now.
   */
  private async resetSubmodules(
    path: string,
    commit: string,
    invocation: HarnessInvocation,
    kept?: ReadonlySet<string>,
    above = '',
  ): Promise<string[]> {
    const submodules = await this.changedSubmodules(path, commit, invocation);
    const populated = ({ newMode }: RawTreeChange): boolean => newMode === '160000';
    const absent = submodules.filter((change) => !populated(change));
    if (absent.length) {
      // Git 2.43 leaves a link that leads to the recorded commit, and a clean can have removed it.
      await this.removeLinks(path, absent);
      await this.resetFiles(path, commit, invocation);
    }
    for (const { path: name, oldOid } of submodules.filter(populated)) {
      const directory = join(path, name);
      if (
        (await this.hasOwnCheckout(path, directory, invocation)) &&
        (!above || (await this.hasCommit(directory, oldOid, invocation)))
      )
        await this.resetTo(directory, oldOid, invocation);
    }
    const stay: string[] = [];
    for (const submodule of await this.submodulesToOpen(path, commit, invocation)) {
      const { name, directory } = submodule;
      const below =
        kept &&
        new Set(
          [...kept].flatMap((file) =>
            file.startsWith(`${name}/`) ? [file.slice(name.length + 1)] : [],
          ),
        );
      if (submodule.changed) {
        // HEAD stays where it is now, so a branch that is checked out there does not move.
        await this.resetFiles(directory, 'HEAD', invocation);
        if (below) await this.clean(directory, below, invocation);
      }
      const inside = `${above}${name}/`;
      stay.push(...(await this.resetSubmodules(directory, 'HEAD', invocation, below, inside)));
    }
    const left = submodules.length ? await this.changedSubmodules(path, commit, invocation) : [];
    const moved = left.map((change) => change.path);
    if (moved.length && !above) throw new Error(`submodules at another commit: ${fileList(moved)}`);
    for (const name of moved)
      this.warn(
        `The submodule ${join(path, name)} stays at another commit than the one that ${above.slice(0, -1)} records, because its repository does not have that commit or is not in this checkout. A step that needs the commit has to fetch it, for example with git submodule update --init --recursive.`,
      );
    return [...stay, ...moved.map((name) => `${above}${name}`)];
  }

  /**
   * Put HEAD, tracked files and submodules, also the tracked files in those, back to the starting
   * commit, if `source` changed them, with a warning: such a change would otherwise count as the
   * agent's, or vanish before a handle's first step. Returns the checkout's `status`, taken after
   * that. What cannot be put back is a configuration failure.
   */
  private async restoreTracked(
    context: WorktreeSetupContext,
    path: string,
    source: string,
    status: () => Promise<string>,
    invocation: HarnessInvocation,
  ): Promise<string> {
    const present = await status();
    const git = this.driver();
    const { base } = context;
    const branch = await git.run(path, ['symbolic-ref', '-q', '--short', 'HEAD'], invocation, {
      codes: [0, 1],
    });
    // A branch at the starting commit counts as well: what follows would move it.
    const moved =
      branch.code === 0
        ? `checked out the branch ${branch.stdout.trim()}`
        : (await git.text(path, ['rev-parse', 'HEAD'], invocation)) === base
          ? undefined
          : 'moved HEAD';
    const inside = (await this.submoduleFiles(path, base, invocation)).flatMap(
      ({ name, changed }) => changed.map((file) => `${name}/${file}`),
    );
    if (moved === undefined && !hasTrackedChange(present) && !inside.length) return present;
    const changed = await this.trackedChanges(path, base, invocation);
    if (!changed.length && moved === undefined && !inside.length) return present;
    const names = [...changed.map((change) => change.path), ...inside];
    const did = (files: readonly string[]): string =>
      [
        ...(files.length ? [`changed tracked files: ${fileList(files)}`] : []),
        ...(moved === undefined ? [] : [moved]),
      ].join(' and ');
    let stay: readonly string[];
    try {
      await this.resetTo(path, base, invocation);
      stay = await this.resetSubmodules(path, base, invocation);
    } catch (cause) {
      if (cause instanceof CheckpointError || invocation.signal.aborted) throw cause;
      throw new ConfigurationError(
        `${source[0]?.toUpperCase() ?? ''}${source.slice(1)} ${did(names)} in the new checkout ${path}, and the runtime could not restore the starting commit, so the step did not start: ${causeText(cause).replace(/\.$/u, '')}. What prepares a checkout may only add files that Git ignores or does not track. Change the command and resume.`,
        { cause },
      );
    }
    const restored = did(names.filter((name) => !stay.includes(name)));
    if (restored)
      this.warn(
        `Step ${context.stepId}: ${source} ${restored}. The runtime restored the starting commit. What prepares a checkout may only add files that Git ignores or does not track.`,
      );
    return status();
  }

  /** Save the names of copied files, and tell the operator about the first ones of the run. */
  private async recordCopied(
    ledger: WorktreeLedger,
    cache: WorktreeLedger['caches'][string],
    name: string,
    found: readonly string[],
    preparation: CheckoutPreparation,
  ): Promise<void> {
    if (!found.length) return;
    const first = Object.values(ledger.caches).every(({ copied }) => copied === undefined);
    const names = [...new Set([...(cache.copied?.names ?? []), ...found])];
    const omitted = (cache.copied?.omitted ?? 0) + Math.max(0, names.length - copiedNamesKept);
    cache.copied = {
      names: names.slice(0, copiedNamesKept),
      ...(omitted ? { omitted } : {}),
    };
    if (first) preparation.copied(name, fileList(found));
    await this.save();
  }

  /**
   * Put the `prepared` files that are in the index back to their state in `start`, and return their
   * names. They get there when an agent commits everything, forces them in, or changes the ignore
   * rules, and an exclusion in `git add` does not take them out.
   */
  private async leaveOutPrepared(
    path: string,
    start: string,
    prepared: ReadonlySet<string>,
    invocation: HarnessInvocation,
  ): Promise<string[]> {
    if (!prepared.size) return [];
    const changed = await this.driver().run(
      path,
      ['diff-index', '--cached', '-z', '--no-renames', '--name-only', start, '--'],
      invocation,
    );
    const names = [
      ...new Set(changed.stdout.split('\0').flatMap((file) => coveringName(file, prepared) ?? [])),
    ];
    // Output is decoded as UTF-8, so such a name no longer has the bytes that Git needs.
    const undecodable = names.filter((name) => name.includes('\uFFFD'));
    if (undecodable.length)
      throw new Error(
        `Cannot leave files that prepared the checkout out of the snapshot, because their names are not valid UTF-8: ${fileList(undecodable)}.`,
      );
    const pathspecs = names.map((name) => `:(top,literal)${name}`);
    await this.restoreIndex(path, start, pathspecs, invocation);
    return names;
  }

  /**
   * Stage everything a capture may take, reading the prepared paths from the saved ledger entry. Staging
   * a file again can store it in another form, such as one committed with CRLF that .gitattributes
   * now declares as text. A file with exactly the bytes that `start` stores keeps that blob, so a
   * capture never reports a file that only Git changes. Returns the `prepared` names that had to be
   * left out.
   *
   * A file that matches `captureExclude` first goes back to its state in `start`, in case the agent
   * staged or committed it, and `git add` then passes over it. In this order a file or link that the
   * agent put in the place of a directory is still captured, although the directory held a match.
   * The patterns are the author's own choice, so nothing reports their matches.
   */
  private async stage(
    ledger: WorktreeLedger,
    path: string,
    start: string,
    prepared: ReadonlySet<string>,
    invocation: HarnessInvocation,
  ): Promise<string[]> {
    const git = this.driver();
    const setupPaths = ledger.caches[digest(path)]?.setupPaths ?? [];
    const { captureExclude = [] } = this.policy;
    const add = (excluded: readonly string[], codes: readonly number[]) =>
      git.run(path, ['add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'], invocation, {
        input: capturePathspecs(excluded, captureExclude),
        codes,
      });
    const matches = captureExclude.map((pattern) => `:(top,glob)${pattern}`);
    await this.restoreIndex(path, start, matches, invocation);
    if ((await add(setupPaths, [0, 1, 128])).code !== 0) {
      // Git refuses a name that the agent made it ignore (1) or put behind a link (128), also as an
      // exclusion. Such a name is no longer listed here, and `git add` does not take it. Any other
      // failure comes again.
      const { stdout } = await git.run(
        path,
        [
          'status',
          '--porcelain',
          '-z',
          '--untracked-files=normal',
          '--no-renames',
          '--ignore-submodules=dirty',
        ],
        invocation,
      );
      const names = new Set(setupPaths);
      const present = untrackedPaths(stdout).filter((name) => coveringName(name, names));
      await add(present, [0]);
    }
    const left = await this.leaveOutPrepared(path, start, prepared, invocation);
    const modified = await git.run(
      path,
      ['diff-index', '--cached', '-z', '--no-renames', '--diff-filter=M', start, '--'],
      invocation,
    );
    let kept = '';
    for (const { newMode, oldOid, oid, path: file } of rawTreeChanges(modified.stdout))
      if (
        oid !== oldOid &&
        newMode.startsWith('100') &&
        (await holdsBlob(join(path, file), oldOid))
      )
        kept += `${newMode} ${oldOid}\t${file}\0`;
    if (kept)
      await git.run(path, ['update-index', '-z', '--index-info'], invocation, { input: kept });
    return left;
  }

  /** Warn about each captured symlink whose target lies outside the repository, lexically. */
  private async warnEscapingSymlinks(
    id: string,
    ledger: WorktreeLedger,
    path: string,
    from: string,
    to: string,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const git = this.driver();
    const links = capturedSymlinks(
      rawTreeChanges(
        (
          await git.run(
            ledger.repo,
            ['diff-tree', '-r', '-z', '--no-renames', '--diff-filter=AMT', from, to],
            invocation,
          )
        ).stdout,
      ),
    );
    for (const link of links) {
      // The checkout still holds what was just staged; Git's blob is the fallback.
      const target =
        (await readlink(join(path, link.path)).catch(() => undefined)) ??
        (await git.run(ledger.repo, ['cat-file', 'blob', link.oid], invocation)).stdout;
      if (symlinkEscapes(link.path, target))
        this.warn(
          `Step ${id} captured symlink ${link.path} -> ${target}, which points outside the repository; create it from worktrees.setup or list it in worktrees.captureExclude to keep it out of the snapshot.`,
        );
    }
  }

  /**
   * Warn about what the effect left uncommitted in a submodule. It is in no snapshot, and the reset
   * before the next effect removes it. What was there before the effect, and what the preparation put
   * there, does not count.
   */
  private async warnUncommitted(
    { id, cache, start, prepared, inSubmodules: before }: LeasedCheckout,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const { path } = cache;
    const kept = new Set([...(cache.created?.paths ?? []), ...prepared]);
    try {
      for (const { name, changed, added } of await this.submoduleFiles(path, start, invocation)) {
        const now = await fileStates(join(path, name), [...changed, ...added]);
        const left = [...now].flatMap(([file, state]) => {
          const whole = `${name}/${file}`;
          return state === before.get(whole) || coveringName(whole, kept) ? [] : [file];
        });
        if (left.length)
          this.warn(
            `Step ${id} left changes in the submodule ${name} that it did not commit there: ${fileList(left)}. A snapshot holds only the commit of a submodule, so no later step has these changes. Commit them in the submodule.`,
          );
      }
    } catch (error) {
      // The effect succeeded, so a submodule that Git cannot read only costs the warning.
      if (error instanceof CheckpointError) throw error;
    }
  }

  private warn(message: string): void {
    this.record.worktreeWarnings = [...new Set([...(this.record.worktreeWarnings ?? []), message])];
  }

  private async resolveBase(
    base: WorktreeBase | undefined,
    ledger: WorktreeLedger,
    invocation: HarnessInvocation,
  ): Promise<string> {
    const revision = base === undefined ? 'HEAD' : typeof base === 'string' ? base : base.commit;
    try {
      return commitId(
        await this.driver().text(
          ledger.repo,
          ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`],
          invocation,
        ),
      );
    } catch (cause) {
      if (cause instanceof CheckpointError || invocation.signal.aborted) throw cause;
      throw new ConfigurationError(unresolvedBaseMessage(base), { cause });
    }
  }

  private ref(ledger: WorktreeLedger, key: string): string {
    return `refs/quiet-choir/${this.record.id}/${ledger.namespace}/${digest(key)}`;
  }

  private path(ledger: WorktreeLedger, key: string): string {
    return join(ledger.root, `${this.record.id}-${ledger.namespace}`, digest(key));
  }

  private async pin(
    ledger: WorktreeLedger,
    ref: string,
    commit: string,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const prefix = `refs/quiet-choir/${this.record.id}/${ledger.namespace}/`;
    if (!ref.startsWith(prefix)) throw new Error('Ref is outside this run’s worktree namespace.');
    // Record intent first so even an interruption after update-ref leaves a discoverable owned pin.
    ledger.refs[ref] = commit;
    await this.save();
    const git = this.driver();
    const current = await git.run(
      ledger.repo,
      ['rev-parse', '--verify', '--quiet', '--end-of-options', ref],
      invocation,
      { codes: [0, 1] },
    );
    const symbolic = await git.run(ledger.repo, ['symbolic-ref', '-q', ref], invocation, {
      codes: [0, 1],
    });
    if (symbolic.code === 0 || (current.code === 0 && current.stdout.trim() !== commit))
      throw new Error(`Owned ref ${ref} changed; refusing to overwrite it.`);
    await git.run(
      ledger.repo,
      [
        'update-ref',
        '--no-deref',
        ref,
        commit,
        current.code === 0 ? commit : '0'.repeat(commit.length),
      ],
      invocation,
    );
  }

  /**
   * Pin the start of a per-call checkout once per commit, however many calls start from it (#771).
   * Concurrent calls wait for one pin. It follows the run and not the scope of the call that came
   * first, because cancelling that call must not fail the others.
   */
  private pinBase(
    ledger: WorktreeLedger,
    base: string,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const known = this.basePins.get(base);
    if (known) return known;
    const shared = { ...invocation, signal: this.runSignal ?? invocation.signal };
    const pinned = this.pin(ledger, this.ref(ledger, `base:${base}`), base, shared).catch(
      (error: unknown) => {
        // Memoize only success, so that a later call or attempt can try again.
        this.basePins.delete(base);
        throw error;
      },
    );
    this.basePins.set(base, pinned);
    return pinned;
  }

  private handle(
    handle: WorktreeHandle,
    ledger: WorktreeLedger,
  ): WorktreeLedger['handles'][string] {
    return ownedHandle(handle, ledger);
  }

  private async ensureCache(
    ledger: WorktreeLedger,
    path: string,
    base: string,
    id: string,
    context: Omit<StepContext, 'exec'>,
  ): Promise<{ cache: WorktreeLedger['caches'][string]; fresh: boolean }> {
    const git = this.driver(),
      invocation = this.invocation(id, context);
    if (!within(join(ledger.root, `${this.record.id}-${ledger.namespace}`), path))
      throw new Error('Worktree cache is outside this run’s directory.');
    const key = digest(path);
    const prior = ledger.caches[key];
    // Nothing is created when its preparation cannot run. The hook is checked again when it starts;
    // that check is the protection, and this one only saves the work of a checkout.
    const done = prior?.preparing ? undefined : prior;
    const { hook } = this.settings;
    if (hook && this.pendingHook(done) !== null)
      await this.preparation?.checkApproval(hook, await this.adminKey(ledger, invocation));
    await this.filesFor(ledger, done, invocation);
    const cache: WorktreeLedger['caches'][string] = (ledger.caches[key] = {
      path,
      stepId: id,
      attempt: context.attempt,
      state: prior?.state ?? 'planned',
      outcome: 'running',
      ...(prior?.preparedPaths && { preparedPaths: prior.preparedPaths }),
      ...(prior?.created && { created: prior.created }),
      ...(prior?.preparing && { preparing: true }),
      ...(prior?.copied && { copied: prior.copied }),
    });
    await this.save();
    let stat = await lstatIfPresent(path);
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink()))
      throw new Error('Worktree cache path must be a real directory.');
    // A handle's checkout whose removal or creation was stopped halfway: Git can only create it
    // again.
    const unlinked = stat !== undefined && prior !== undefined && (await isUnlinked(path));
    // The copying or the hook stopped halfway here. waft does not replace a file, so an old copy
    // would stay although the operator changed the original; and a hook can leave half its work.
    const unfinished = stat !== undefined && prior?.preparing === true;
    let killed = false;
    if (unlinked || unfinished || prior?.state === 'planned') {
      const common = await this.adminKey(ledger, invocation);
      const listed = await administer(common, invocation.signal, () =>
        git.run(ledger.repo, ['worktree', 'list', '--porcelain', '-z'], invocation),
      );
      const registration = worktreeRegistration(listed.stdout, path);
      killed = creationWasKilled(cache, registration);
      // Git does not create a locked worktree again, so its files would only be lost.
      if ((unlinked || unfinished) && registration?.lock !== undefined && !killed)
        throw new Error(
          `Worktree cache ${path} ${unlinked ? 'has no .git file' : 'was not prepared completely'} and is locked. Unlock it with git worktree unlock to create it again.`,
        );
      // Git was killed while it undid a creation: it deletes the registration before the files.
      // Nothing has used a planned checkout yet.
      const lost =
        cache.state === 'planned' &&
        registration === undefined &&
        (await lostRegistration(path, common, invocation.signal));
      if (unlinked || killed || lost || (unfinished && registration !== undefined)) {
        await deleteOwnedCache(ledger, this.record.id, cache);
        stat = undefined;
      }
    }
    const fresh = !stat;
    if (fresh) {
      delete cache.preparedPaths;
      delete cache.created;
      delete cache.preparing;
      delete cache.copied;
      if (cache.state !== 'planned') {
        // Saved before Git starts, so that a later cleanup finds this checkout if Git is killed.
        cache.state = 'planned';
        await this.save();
      }
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const key = await this.adminKey(ledger, invocation);
      // --force allows re-creating exactly this missing, registered worktree; never global prune.
      // The second one is for the lock of a killed creation.
      // Git enumerates other registrations while adding one. The per-repository administration lock
      // (in-process queue plus interprocess lock) keeps sibling creation, in any quiet-choir process,
      // from observing an empty commondir; agent work stays concurrent.
      const force = killed ? ['--force', '--force'] : ['--force'];
      await administer(key, invocation.signal, () =>
        git.run(ledger.repo, ['worktree', 'add', ...force, '--detach', path, base], invocation),
      );
    } else {
      await this.keepGitFile(ledger, path, 'An earlier step', invocation);
      if (!(await this.belongs(ledger, path, invocation)))
        throw new Error('Worktree cache no longer belongs to the recorded repository.');
      await this.resetCache(cache, base, invocation);
    }
    cache.state = 'ready';
    await this.save();
    return { cache, fresh };
  }

  /** Whether the directory at `path` is a checkout of this run's repository. */
  private async belongs(
    ledger: WorktreeLedger,
    path: string,
    invocation: HarnessInvocation,
  ): Promise<boolean> {
    const top = await this.topLevel(path, invocation);
    const common = await realpath(
      await this.driver().text(
        path,
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        invocation,
      ),
    );
    return top === path && common === (await this.adminKey(ledger, invocation));
  }

  /**
   * Put a checkout that an earlier effect used back to `base`, its latest snapshot, and remove what
   * that effect left untracked, also in submodules. No branch moves, also when the effect checked one
   * out, and no submodule keeps a commit that a failed effect chose.
   */
  private async resetCache(
    cache: WorktreeLedger['caches'][string],
    base: string,
    invocation: HarnessInvocation,
  ): Promise<void> {
    const { path } = cache;
    await this.resetTo(path, base, invocation);
    const kept = new Set(cache.created?.paths);
    const spared = await this.clean(path, kept, invocation);
    if (spared.length) cache.setupPaths = spared;
    try {
      await this.resetSubmodules(path, base, invocation, kept);
    } catch (cause) {
      // Git itself failed: a time limit, a signal, or this process could not start it.
      if (cause instanceof ExecError && !gitRefused(cause)) throw cause;
      if (cause instanceof CheckpointError || invocation.signal.aborted) throw cause;
      // Another repository can be in the submodule's place, or one without the recorded commit.
      throw new ConfigurationError(
        `The runtime could not put a submodule in the worktree checkout ${path} back to the commit of the latest snapshot, so the step did not start: ${causeText(cause).replace(/\.$/u, '')}. Delete that directory and resume; the runtime then creates the checkout again from the snapshot.`,
        { cause },
      );
    }
  }

  /**
   * Remove the untracked files of the checkout at `path`, except what the reset of a handle must not
   * delete: the `kept` paths that the copied files and the hook left, as far as Git would clean them.
   * Git leaves ignored files alone by itself. Returns those paths. They are the only untracked files
   * now, so staging passes over exactly them.
   */
  private async clean(
    path: string,
    kept: ReadonlySet<string>,
    invocation: HarnessInvocation,
  ): Promise<string[]> {
    const git = this.driver();
    let spared: string[] = [];
    if (kept.size) {
      const { stdout } = await git.run(
        path,
        ['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=dirty'],
        invocation,
      );
      spared = [
        ...new Set(untrackedPaths(stdout).flatMap((file) => coveringName(file, kept) ?? [])),
      ];
    }
    await git.run(
      path,
      ['clean', '-ffd', ...spared.flatMap((name) => ['-e', exactPattern(name)])],
      invocation,
    );
    return spared;
  }

  private async directory(
    ledger: WorktreeLedger,
    path: string,
    logicalCwd: string,
  ): Promise<string> {
    const canonical = await realpath(logicalCwd);
    if (!within(ledger.repo, canonical)) throw new ConfigurationError(isolatedCwdOutsideMessage);
    return resolve(path, relative(ledger.repo, canonical));
  }

  public async create(
    id: string,
    base: WorktreeBase | undefined,
    context: Omit<StepContext, 'exec'>,
    step: StepRecord,
    attempt: AttemptRecord,
  ): Promise<WorktreeHandle> {
    const invocation = this.invocation(id, context),
      ledger = await this.ledger(invocation);
    const handleId = `${ledger.namespace}:${digest([id, step.fingerprint])}`;
    let saved = ledger.handles[handleId];
    if (!saved) {
      const pinned = await this.resolveBase(base, ledger, invocation);
      const handle = {
        id: handleId,
        path: this.path(ledger, `handle:${id}:${step.fingerprint}`),
        base: pinned,
      };
      saved = { handle, latest: pinned, ref: this.ref(ledger, `handle:${id}:${step.fingerprint}`) };
      ledger.handles[handleId] = saved;
    }
    await this.pin(ledger, saved.ref, saved.latest, invocation);
    step.worktree = attempt.worktree = {
      base: saved.handle.base,
      path: saved.handle.path,
      handleId,
      commit: null,
      ref: null,
      files: [],
    };
    await this.save();
    const ready = await this.ensureCache(ledger, saved.handle.path, saved.latest, id, context);
    const cwd = await this.directory(ledger, saved.handle.path, this.record.cwd);
    await this.prepareCheckout(
      {
        ...setupContext(context),
        cwd,
        path: saved.handle.path,
        base: saved.latest,
        runId: this.record.id,
        stepId: id,
      },
      ledger,
      ready,
      { shared: true, captures: true, access: 'write', resumable: false },
      invocation,
    );
    ready.cache.outcome = 'completed';
    return { ...saved.handle };
  }

  public async prepare(
    id: string,
    isolation: ResolvedWorktree,
    logicalCwd: string,
    context: Omit<StepContext, 'exec'>,
    step: StepRecord,
    attempt: AttemptRecord,
    resumable = false,
  ): Promise<WorktreeLease> {
    const parsed = resolveWorktree(isolation);
    const shared = 'id' in parsed ? parsed : undefined;
    const release = shared
      ? await this.locks.acquire(shared.id, context.signal)
      : () => {
          /* Per-call worktrees never share a lock. */
        };
    try {
      const invocation = this.invocation(id, context),
        ledger = await this.ledger(invocation);
      const saved = shared ? this.handle(shared, ledger) : undefined;
      const base =
        saved?.handle.base ??
        step.worktree?.base ??
        (await this.resolveBase('id' in parsed ? undefined : parsed.base, ledger, invocation));
      const start = saved?.latest ?? base;
      const path =
        saved?.handle.path ?? this.path(ledger, `attempt:${id}:${String(context.attempt)}`);
      const state: WorktreeStep = {
        base,
        path,
        handleId: shared?.id ?? null,
        commit: null,
        ref: null,
        files: [],
      };
      step.worktree = attempt.worktree = state;
      // The resolved SHA and physical attempt path must survive before any harness work.
      await this.save();
      if (!saved) await this.pinBase(ledger, base, invocation);
      const cwd = await this.directory(ledger, path, logicalCwd);
      const ready = await this.ensureCache(ledger, path, start, id, context);
      const { cache } = ready;
      const setup = {
        ...setupContext(context),
        cwd,
        path,
        base: start,
        runId: this.record.id,
        stepId: id,
      };
      // Only an agent's result has a place for its change. What a command or a local step writes in a
      // fresh checkout is thrown away with it, so nothing is listed, staged, committed or pinned.
      const captures = saved !== undefined || step.kind === 'agent';
      const access = !('id' in parsed) && parsed.access === 'read' ? 'read' : 'write';
      const prepared = await this.prepareCheckout(
        setup,
        ledger,
        ready,
        { shared: saved !== undefined, captures, access, resumable },
        invocation,
      );
      // The tree a read-only call must leave as it is. It can differ from the base's before the call,
      // since setup may modify tracked files.
      let expected: string | undefined;
      if (access === 'read') {
        await this.stage(ledger, path, start, prepared, invocation);
        expected = commitId(await this.driver().text(path, ['write-tree'], invocation));
      }
      if (resumable && expected !== undefined) cache.readTree = expected;
      const inSubmodules =
        captures && access === 'write'
          ? await this.submoduleStates(path, start, invocation)
          : new Map<string, string>();
      if (resumable && inSubmodules.size) {
        // A later attempt that captures the files no longer knows the states, so it goes by the names.
        cache.preparedPaths = [...new Set([...prepared, ...inSubmodules.keys()])];
        await this.save();
      }
      return this.lease({
        id,
        attempt,
        ledger,
        cache,
        state,
        cwd,
        start,
        saved,
        captures,
        prepared,
        expected,
        inSubmodules,
        invocation,
        release,
      });
    } catch (error) {
      const ledger = this.record.worktrees,
        path = attempt.worktree?.path;
      const cache = path ? ledger?.caches[digest(path)] : undefined;
      if (cache) cache.outcome = 'failed';
      release();
      throw error;
    }
  }

  /**
   * Take up the checkout of the session of `from`, exactly as it left the files: to capture them, when
   * its report finishes the step (`saved-report.ts`), or for `attempt`, which goes on with the session
   * (`continue-session.ts`). Nothing prepares the checkout again. Returns the reason when that is not
   * possible.
   */
  public async reopen(
    id: string,
    isolation: ResolvedWorktree,
    logicalCwd: string,
    from: AttemptRecord,
    signal: AbortSignal,
    attempt = from,
  ): Promise<WorktreeLease | string> {
    const parsed = resolveWorktree(isolation);
    const release = 'id' in parsed ? await this.locks.acquire(parsed.id, signal) : () => undefined;
    let lease: WorktreeLease | undefined;
    try {
      const invocation = this.invocation(id, { signal, attempt: attempt.attempt });
      const ledger = await this.ledger(invocation);
      const cache = keptCheckout(this.record, id, from);
      if (!cache || !from.worktree || !(await this.standing(ledger, cache.path, invocation)))
        return lostCheckout;
      const reads = !('id' in parsed) && parsed.access === 'read';
      // The record is older than the check.
      if (reads && cache.readTree === undefined) return 'its read-only checkout cannot be checked';
      // A hook or a file that this execution brings must not come on top of unfinished work.
      if (
        attempt !== from &&
        (this.pendingHook(cache) !== null || (await this.filesFor(ledger, cache, invocation)))
      )
        return 'its checkout lacks what prepares a new one now';
      const saved = 'id' in parsed ? this.handle(parsed, ledger) : undefined;
      const { base, path, handleId } = from.worktree;
      const cwd = await this.directory(ledger, path, logicalCwd);
      // The session can have moved the directory of its own call. The capture does not need it.
      if (attempt !== from && !(await startsInside(path, cwd)))
        return 'its working directory is gone';
      // `standing` has made sure that the lock is not the user's.
      await this.removeIndexLock(path, invocation);
      const start = saved?.latest ?? base;
      const prepared = new Set(cache.preparedPaths);
      const expected = cache.readTree;
      // The capture would refuse the result, after the session has been paid for.
      if (
        attempt !== from &&
        expected !== undefined &&
        !(await this.isUnchanged(ledger, path, start, prepared, expected, invocation))
      )
        return changedReadCheckout;
      const state = { base, path, handleId, commit: null, ref: null, files: [] };
      attempt.worktree = state;
      cache.outcome = 'running';
      lease = this.lease({
        id,
        attempt,
        ledger,
        cache,
        state,
        cwd,
        start,
        saved,
        captures: true,
        prepared,
        expected,
        inSubmodules: new Map(),
        invocation,
        release,
      });
      return lease;
    } finally {
      if (!lease) release();
    }
  }

  /** What the staged files of a read-only call differ in from `expected`, the tree before the call. */
  private async readChanges(
    path: string,
    expected: string,
    invocation: HarnessInvocation,
  ): Promise<WorktreeChange['files']> {
    // Against the index, not HEAD, so a commit that the agent made counts as well.
    const { stdout } = await this.driver().run(
      path,
      ['diff', '--cached', '--name-status', '-z', '--find-renames', expected, '--'],
      invocation,
    );
    return changedFiles(stdout);
  }

  /** Whether the checkout of a read-only call is still as it was before the call. */
  private async isUnchanged(
    ledger: WorktreeLedger,
    path: string,
    start: string,
    prepared: ReadonlySet<string>,
    expected: string,
    invocation: HarnessInvocation,
  ): Promise<boolean> {
    try {
      await this.stage(ledger, path, start, prepared, invocation);
      return (await this.readChanges(path, expected, invocation)).length === 0;
    } catch (error) {
      // Such as over a new repository without a commit.
      if (gitRefused(error)) return false;
      throw error;
    }
  }

  /** Whether the checkout at `path` is on disk and Git still knows it. */
  private async standing(
    ledger: WorktreeLedger,
    path: string,
    invocation: HarnessInvocation,
  ): Promise<boolean> {
    const stat = await lstatIfPresent(path);
    if (!stat?.isDirectory() || (await isUnlinked(path))) return false;
    try {
      await this.keepGitFile(ledger, path, 'An earlier session', invocation);
      return await this.belongs(ledger, path, invocation);
    } catch (error) {
      // Also when Git's own record of the checkout is gone, so that its `.git` file cannot be put back.
      if (gitRefused(error) || error instanceof ConfigurationError) return false;
      throw error;
    }
  }

  /** The lease on a prepared checkout. */
  private lease(checkout: LeasedCheckout): WorktreeLease {
    const {
      id,
      attempt,
      ledger,
      cache,
      state,
      cwd,
      start,
      saved,
      captures,
      prepared,
      expected,
      invocation,
      release,
    } = checkout;
    const { base, path } = state;
    return {
      cwd,
      release,
      failed: () => {
        cache.outcome = 'failed';
      },
      completed: () => {
        // Advance the shared baseline synchronously with the effect's completed status.
        // Concurrent checkpoint saves must never see a new baseline on a running effect.
        if (saved) {
          saved.latest = state.commit ?? base;
          if (state.ref) saved.ref = state.ref;
        } else forgetPreparation(cache);
        cache.outcome = 'completed';
      },
      retire: () => this.retire(attempt),
      capture: async () => {
        if (!captures) return state;
        // A resolved valid result remains durable after cancellation. Internal capture is bounded
        // and registered under the same owner, but does not inherit the already-aborted scope.
        const capture = { ...invocation, signal: new AbortController().signal };
        const git = this.driver();
        await this.keepGitFile(ledger, path, `Step ${id}`, capture);
        const left = await this.stage(ledger, path, start, prepared, capture);
        if (expected !== undefined) {
          const files = await this.readChanges(path, expected, capture);
          if (files.length) throw readViolation(id, files);
          return state;
        }
        if (left.length)
          this.warn(
            `Step ${id} added files that the preparation of its checkout had put there; its snapshot leaves them out: ${fileList(left)}.`,
          );
        await this.warnUncommitted(checkout, capture);
        const tree = commitId(await git.text(path, ['write-tree'], capture));
        const treeOf = async (commit: string): Promise<string> =>
          commitId(await git.text(ledger.repo, ['rev-parse', `${commit}^{tree}`], capture));
        if (tree === (await treeOf(base))) return state;
        if (saved && tree === (await treeOf(start))) {
          // This effect changed nothing on a changed handle, so the snapshot it started from
          // stays the handle's latest: an unchanged `commit` in its receipt says so.
          state.commit = start;
          state.ref = saved.ref;
        } else {
          const commit = await this.commit(
            ledger,
            tree,
            [start],
            `quiet-choir ${id}`,
            attempt.startedAt,
            capture,
          );
          const ref = this.ref(ledger, `snapshot:${id}:${String(attempt.attempt)}`);
          await this.pin(ledger, ref, commit, capture);
          await this.warnEscapingSymlinks(id, ledger, path, start, commit, capture);
          state.commit = commit;
          state.ref = ref;
        }
        state.files = changedFiles(
          (
            await git.run(
              ledger.repo,
              ['diff', '--name-status', '-z', '--find-renames', base, state.commit, '--'],
              capture,
            )
          ).stdout,
        );
        return state;
      },
    };
  }

  public async merge(
    id: string,
    changes: readonly (WorktreeChange | WorktreeHandle)[],
    options: MergeOptions,
    context: Omit<StepContext, 'exec'>,
    step: StepRecord,
    attempt: AttemptRecord,
    releaseAfterSave: (release: () => void) => void,
  ): Promise<MergeResult> {
    const release = await this.locks.acquire('integration', context.signal);
    const held: (() => void)[] = [];
    releaseAfterSave(() => {
      for (const unlock of held.reverse()) unlock();
      release();
    });
    const invocation = this.invocation(id, context),
      ledger = await this.ledger(invocation);
    if (!step.merge) {
      for (const key of [
        ...new Set(changes.flatMap((change) => ('id' in change ? [change.id] : []))),
      ].sort())
        held.push(await this.locks.acquire(key, context.signal));
    }
    const resolved =
      step.merge?.changes ??
      changes.map((change): WorktreeChange =>
        'id' in change ? handleChange(this.handle(change, ledger)) : change,
      );
    const commonGitDir = await this.adminKey(ledger, invocation);
    return await integrate(
      {
        git: this.driver(),
        ledger,
        save: this.save,
        ref: (key) => this.ref(ledger, key),
        administer: (work) => administer(commonGitDir, invocation.signal, work),
        pin: (ref, commit) => this.pin(ledger, ref, commit, invocation),
        commit: (tree, parents, message, date, identity) =>
          this.commit(ledger, tree, parents, message, date, invocation, identity),
      },
      id,
      step,
      resolved,
      options,
      attempt.startedAt,
      invocation,
    );
  }

  public async commit(
    ledger: WorktreeLedger,
    tree: string,
    parents: readonly string[],
    message: string,
    date: string,
    invocation: HarnessInvocation,
    identity?: CommitIdentity,
  ): Promise<string> {
    return commitTree(
      this.driver(),
      ledger.repo,
      tree,
      parents,
      message,
      date,
      invocation,
      identity,
    );
  }

  /** Remove the caches the policy does not keep; a `completed` run also discards failed attempts. */
  public async cleanup(completed: boolean): Promise<string[]> {
    const ledger = this.record.worktrees;
    if (!ledger) return [];
    const warnings: string[] = [];
    for (const cache of Object.values(ledger.caches)) {
      if (!this.discards(cache, completed)) continue;
      const warning = await this.removeCache(ledger, cache);
      if (warning !== undefined) warnings.push(warning);
    }
    return warnings;
  }

  /**
   * Remove the checkout of a per-call attempt, if the policy does not keep it. Call it only after the
   * attempt's outcome is saved and nothing goes on there. It tries once, however often it is called.
   * A removal that fails is a warning, and the cleanup at the end of the execution tries again. A
   * handle's checkout stays until then.
   */
  public async retire({ worktree }: AttemptRecord): Promise<void> {
    const ledger = this.record.worktrees;
    if (!ledger || worktree?.handleId !== null) return;
    const cache = ledger.caches[digest(worktree.path)];
    if (!cache || this.retired.has(cache.path) || !this.discards(cache)) return;
    this.retired.add(cache.path);
    await this.removeCache(ledger, cache);
  }

  /** Whether the policy lets this cache go now, or once the run has `completed`. */
  private discards(cache: WorktreeLedger['caches'][string], completed = false): boolean {
    if (cache.state === 'removed' || this.policy.keep === 'all') return false;
    return completed || this.policy.keep === 'none' || cache.outcome === 'completed';
  }

  /**
   * Repair an empty commondir of any planned cache before a removal, because it stops every Git
   * worktree command. Call it under the administration lock. What the repair refuses stays as it is,
   * and the removal then reports Git's own failure.
   */
  private async repairPlanned(
    ledger: WorktreeLedger,
    common: string,
    signal: AbortSignal,
  ): Promise<void> {
    for (const [key, cache] of Object.entries(ledger.caches)) {
      if (cache.state !== 'planned') continue;
      const repaired = await repairWorktreeRegistrations(
        { ...ledger, caches: { [key]: cache } },
        this.record.id,
        common,
        signal,
      ).catch(() => []);
      for (const path of repaired) this.warn(repairedRegistration(path));
    }
  }

  /**
   * Remove one cache that belongs to this run, under the bounded administration lock, and mark it
   * removed. A failure is recorded as a warning and returned.
   */
  private async removeCache(
    ledger: WorktreeLedger,
    cache: WorktreeLedger['caches'][string],
  ): Promise<string | undefined> {
    try {
      const path = this.path(ledger, 'unused');
      if (!within(dirname(path), cache.path) || cache.path === dirname(path))
        throw new Error('Cache path escaped run directory.');
      const invocation = this.invocation(cache.stepId, {
        signal: new AbortController().signal,
        attempt: cache.attempt,
      });
      const key = await this.adminKey(ledger, invocation);
      const registered = await administerBounded(key, async () => {
        await this.repairPlanned(ledger, key, invocation.signal);
        return this.driver().run(
          ledger.repo,
          ['worktree', 'list', '--porcelain', '-z'],
          invocation,
          { timeoutMs: 10_000 },
        );
      });
      const registration = worktreeRegistration(registered.stdout, cache.path);
      if (registration === undefined) {
        if (await lstatIfPresent(cache.path)) {
          // Git was killed before it registered the checkout, or while it removed an unfinished one
          // after a cancellation or its time limit. Nothing has used a planned checkout yet.
          if (
            cache.state !== 'planned' ||
            !(await lostRegistration(cache.path, key, invocation.signal))
          )
            throw new Error(
              'Unregistered directory exists at the cache path; refusing to remove it.',
            );
          await deleteOwnedCache(ledger, this.record.id, cache);
        }
      } else {
        // Git refuses to remove a checkout that it had not linked yet, but it drops the registration
        // of a missing one. The second --force is for the lock.
        const killed = creationWasKilled(cache, registration);
        if (killed) await deleteOwnedCache(ledger, this.record.id, cache);
        // Git refuses to remove a checkout whose `.git` file names another one.
        else await repairGitFile(cache.path, key);
        const force = killed ? ['--force', '--force'] : ['--force'];
        const remove = (): Promise<unknown> =>
          administerBounded(key, () =>
            this.driver().run(
              ledger.repo,
              ['worktree', 'remove', ...force, cache.path],
              invocation,
              { timeoutMs: 10_000 },
            ),
          );
        try {
          await remove();
        } catch (error) {
          // Git was stopped at the time limit, or an earlier removal was stopped after it deleted
          // the `.git` file, which makes Git refuse the directory for good. Delete the rest here,
          // without the lock; Git then drops only this registration.
          if (
            error instanceof CheckpointError ||
            invocation.signal.aborted ||
            registration.lock !== undefined ||
            !(errorKind(error) === 'timeout' || (await isUnlinked(cache.path)))
          )
            throw error;
          await deleteOwnedCache(ledger, this.record.id, cache);
          await remove();
        }
      }
      cache.state = 'removed';
      forgetPreparation(cache);
      delete cache.preparing;
      return undefined;
    } catch (error) {
      if (error instanceof CheckpointError) throw error;
      const warning = `Could not remove worktree cache ${cache.path}: ${error instanceof Error ? error.message : String(error)}`;
      this.warn(warning);
      return warning;
    }
  }
}

/**
 * The step context members setup receives. Setup is not a durable callback, so a caller's
 * `context.exec` (present on a full StepContext at runtime) is never passed on.
 */
function setupContext(context: Omit<StepContext, 'exec'>): Omit<StepContext, 'exec'> {
  const { reportUsage, cwd, signal, idempotencyKey, attempt } = context;
  return { reportUsage, cwd, signal, idempotencyKey, attempt };
}
