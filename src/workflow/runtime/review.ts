import { commitId, type WorktreeGit } from '../../worktrees/git.js';
import { isPrompt } from '../prompts/prompt.js';
import { CheckpointError } from './checkpoint.js';
import { ConfigurationError, setsOwnKey } from './configuration-error.js';
import type { AgentUsage, HarnessInvocation, Prompt } from './model.js';
import type { ReviewRequest, ReviewTarget } from './review-model.js';
import { reviewTargetSchema } from './review-schema.js';
import { normalizeUsage } from './usage.js';

/** The options of a review call, taken apart. */
interface ReviewCall<T> {
  /** The call's other options, with the focus text as `prompt`: empty when it has none. */
  readonly options: T;
  readonly target: ReviewTarget;
}

/**
 * Take `target` and `focus` out of a review call's options. The focus becomes the `prompt`, so the
 * rest of an agent call (a `Prompt` with its template name, step identity, the request summary)
 * needs no second path for it. @internal
 */
export function reviewCall<T extends object>(id: string, options: T): ReviewCall<T> {
  if (setsOwnKey(options, 'prompt'))
    throw new ConfigurationError(
      `Step ${id}: a review takes no prompt; say what the reviewer should look at in focus.`,
    );
  const { target, focus, ...rest } = Object.getOwnPropertyDescriptors(options) as Record<
    string,
    PropertyDescriptor
  >;
  const parsed = reviewTargetSchema.safeParse(target?.value);
  if (!parsed.success)
    throw new ConfigurationError(
      `Step ${id}: target: ${parsed.error.issues.map(({ message }) => message).join('; ')}.`,
    );
  const asked: unknown = focus?.value;
  if (asked !== undefined && typeof asked !== 'string' && !isPrompt(asked))
    throw new ConfigurationError(`Step ${id}: focus must be text or a Prompt.`);
  const text = typeof asked === 'string' ? asked : (asked?.text ?? '');
  if (text.includes('\0')) throw new ConfigurationError(`Step ${id}: focus must not contain NUL.`);
  const prompt: string | Prompt = text.trim() === '' ? '' : (asked ?? '');
  return {
    options: Object.create(Object.getPrototypeOf(options) as object | null, {
      ...rest,
      prompt: { value: prompt, enumerable: true, configurable: true, writable: true },
    }) as T,
    target: parsed.data,
  };
}

/** The commits a review covers, and what its reader should know about them. */
export interface ReviewedCommits extends Omit<ReviewRequest, 'focus'> {
  readonly warnings: readonly string[];
}

/** Where {@link resolveReview} looks. */
interface ReviewSource {
  readonly git: WorktreeGit;
  /** The directory the harness will work in. */
  readonly cwd: string;
  readonly invocation: HarnessInvocation;
  /**
   * Set in a dry run, which does not do the work of earlier steps. What the commits and the files of
   * the checkout say is then only a warning, because the real run can find others there.
   */
  readonly rehearsal?:
    | {
        /**
         * The HEAD of a checkout that the dry run does not make. It is clean, so its status is not
         * read, and `cwd` is then the repository.
         */
        readonly head: string | undefined;
      }
    | undefined;
}

/** Changed files that a refusal names before it only counts the rest. */
const filesShown = 10;

/**
 * Resolve a review's target to full commit IDs and refuse what a harness would review without
 * saying that it is not what the caller meant: an unknown name (Codex starts a paid call for one
 * and reports success), a checkout with changes that no commit holds, a merge commit, and an empty
 * range. A Git command that fails is refused too, never read as "nothing changed". Every refusal is a
 * configuration error, so nothing is spent or saved as a result. @internal
 */
export async function resolveReview(
  target: ReviewTarget,
  { git, cwd, invocation, rehearsal }: ReviewSource,
): Promise<ReviewedCommits> {
  /** Run a command and return its output, or null when it exits with another one of `codes`. */
  const ask = async (args: readonly string[], codes: readonly number[]): Promise<string | null> => {
    try {
      const { code, stdout } = await git.run(cwd, args, invocation, { codes });
      return code === 0 ? stdout.trimEnd() : null;
    } catch (cause) {
      if (cause instanceof CheckpointError || invocation.signal.aborted) throw cause;
      throw new ConfigurationError(
        `A review could not read the repository because Git failed: ${(cause instanceof Error ? cause.message : String(cause)).trim()}`,
        { cause },
      );
    }
  };
  /** The lines that a command prints. It must succeed. */
  const lines = async (args: readonly string[]): Promise<string[]> =>
    ((await ask(args, [0])) ?? '').split('\n').filter(Boolean);
  const resolve = async (revision: string): Promise<string | null> => {
    const id = await ask(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`],
      [0, 1, 128],
    );
    return id === null ? null : commitId(id);
  };
  const warnings: string[] = [];
  /** Refuse what the commits or the files say; a dry run only warns and goes on. */
  const refuse = (message: string): void => {
    if (!rehearsal) throw new ConfigurationError(message);
    warnings.push(
      `${message} The dry run goes on, because it does not do the work of earlier steps, which can change this.`,
    );
  };
  const root = await ask(['rev-parse', '--show-toplevel'], [0, 128]);
  if (!root) throw new ConfigurationError(`A review needs a Git working tree; ${cwd} is in none.`);
  const planned = rehearsal?.head;
  const head = planned ?? (await resolve('HEAD'));
  if (head === null) throw new ConfigurationError('A review needs a checkout with a commit.');
  let from: string;
  let to: string;
  if (target.base !== undefined) {
    const base = await resolve(target.base);
    if (base === null)
      throw new ConfigurationError(
        `A review cannot resolve target.base ${target.base} to a commit.`,
      );
    const ancestor = await ask(['merge-base', base, head], [0, 1]);
    if (ancestor === null)
      refuse(
        `A review found no common ancestor of target.base ${target.base} and HEAD ${head}; a shallow clone may lack it.`,
      );
    from = commitId(ancestor ?? base);
    to = head;
    // Git prints one line for each file.
    const changed =
      planned === undefined
        ? await lines(['status', '--porcelain', '--untracked-files=no', '--no-renames'])
        : [];
    if (changed.length)
      refuse(
        `A review of target.base covers commits only, and the checkout has changed tracked files: ${changed.slice(0, filesShown).join(', ')}${changed.length > filesShown ? `, and ${String(changed.length - filesShown)} more` : ''}. Commit them first, or pass a worktree.`,
      );
  } else {
    const commit = await resolve(target.commit);
    if (commit === null)
      throw new ConfigurationError(
        `A review cannot resolve target.commit ${target.commit} to a commit.`,
      );
    const parents = await lines(['rev-parse', `${commit}^@`]);
    const [parent = commit] = parents;
    if (parents.length === 0)
      refuse(
        `A review of target.commit compares it with its parent, and ${commit} has none; a shallow clone may lack it.`,
      );
    // The program gets only the commit, and Git shows no diff for a merge without conflicts.
    if (parents.length > 1)
      refuse(
        `A review of target.commit cannot show what the merge ${commit} brought in. Check it out, for example with worktree: { base: '${commit}' }, and pass target: { base: '${parent}' }.`,
      );
    from = commitId(parent);
    to = commit;
    if (commit !== head)
      warnings.push(
        `The review covers ${commit}, but the checkout is at ${head}: the reviewer reads the files around the change from the checkout.`,
      );
  }
  // The trees, not the commits: commits that undo each other also leave nothing to review. A dry run
  // fetches nothing, so a clone without the old trees cannot answer it.
  const trees = await ask(
    ['rev-parse', `${from}^{tree}`, `${to}^{tree}`],
    rehearsal ? [0, 128] : [0],
  );
  const [before, after] = trees?.split('\n') ?? [];
  // Only in a dry run is a commit without a parent still here, compared with itself.
  const orphan = target.base === undefined && from === to;
  if (trees !== null && before === after && !orphan)
    refuse(
      `A review of ${target.base === undefined ? `target.commit ${target.commit}` : `target.base ${target.base}`} has nothing to look at: ${from} and ${to} hold the same files.`,
    );
  return { target: target.base === undefined ? 'commit' : 'base', from, to, root, warnings };
}

/**
 * The usage of a review, with "only zeros" as unknown. A reviewer that read a change used tokens, so
 * zeros mean that the program did not count them, as `codex exec review` does. @internal
 */
export function reviewUsage(usage: AgentUsage): AgentUsage {
  const { inputTokens, outputTokens, costUsd, model, reported } = usage;
  return [inputTokens, outputTokens, costUsd].some((count) => count !== null && count > 0)
    ? usage
    : normalizeUsage({ model, reported });
}
