import type {
  AgentCallOptions,
  AgentClient,
  AgentOptions,
  AgentResultOf,
  BindExcess,
  BindOptions,
  BoundOptionsOf,
  EffectResult,
  ErrorMode,
  JsonValue,
  Prompt,
  SelectBranch,
  WorktreeSelection,
} from './model.js';

// ADR 0072: the review call of a harness that has a built-in reviewer. Types only, so the authoring
// model stays free of Node types.

/**
 * What a review looks at: always commits, never uncommitted changes. A name is resolved once per
 * attempt, in the call's directory or worktree; `reviewed` in the result says what it was then.
 */
export type ReviewTarget =
  | {
      /** A branch, tag or commit: the review covers what HEAD adds since it left this one. */
      readonly base: string;
      /** Takes the place of `base`. */
      readonly commit?: never;
    }
  | {
      /**
       * One commit: the review covers what it changed, compared with its parent. A merge commit is
       * refused; check it out and pass its first parent as `base`.
       */
      readonly commit: string;
      /** Takes the place of `commit`. */
      readonly base?: never;
    };

// Aliases, not interfaces, so that a finding is assignable to JsonInput, as a step's `input` is.

/** One problem that a review found. */
export type ReviewFinding = Readonly<{
  /** Short statement of the problem. */
  title: string;
  /** Explanation; empty when the harness gave none. */
  body: string;
  /** Path relative to the repository root. A path outside it stays as the harness gave it. */
  file: string;
  /** First line, counted from 1, or null when the harness named none. */
  line: number | null;
  /** Last line, or null when the harness named none. */
  endLine: number | null;
  /**
   * How much it matters, in the words of `std.types.Severity`. A finding that the harness gave no
   * severity counts as `high`, so that a gate never passes because a label is missing.
   */
  severity: 'critical' | 'high' | 'medium' | 'low';
  /** Whether the problem was there before this change. */
  preExisting: boolean;
  /** The harness's own labels, unchanged. */
  native: JsonValue;
}>;

/** What an adapter answers a review with: a {@link Review} without the commits it covered. */
export type ReviewAnswer = Readonly<{
  /** Whether the change is fit to land. Read it together with `complete`. */
  verdict: 'pass' | 'fail';
  /**
   * `'harness'` when the harness gave the verdict. `'findings'` when it gave none, and the verdict
   * is `fail` exactly when a finding that is not `preExisting` is `high` or `critical`.
   */
  verdictFrom: 'harness' | 'findings';
  /**
   * The reviewer's summary. Claude gives none, so there it is what the reviewer wrote beside its
   * findings, such as whether it followed `REVIEW.md`, and mostly empty.
   */
  summary: string;
  /** The findings, in the harness's order. A harness may stop after a number of them. */
  findings: readonly ReviewFinding[];
  /** False when part of the review is missing. Then no findings does not mean a clean change. */
  complete: boolean;
}>;

/** The result of a harness's own review of some commits. */
export type Review = ReviewAnswer &
  Readonly<{
    /** The commits that the review covered, as full object IDs. */
    reviewed: Readonly<{
      /** The merge base with `target.base`, or the parent of `target.commit`. */
      from: string;
      /** HEAD at the time of the call, or `target.commit`. */
      to: string;
    }>;
  }>;

/** A review as an adapter gets it, with the commits already resolved and checked. */
export interface ReviewRequest {
  /** Which form of {@link ReviewTarget} the call used. */
  readonly target: 'base' | 'commit';
  /** Full object ID of the commit to compare with. */
  readonly from: string;
  /** Full object ID of the last reviewed commit; for `'base'` it is the checkout's HEAD. */
  readonly to: string;
  /** What the call asked the reviewer to look at, or null. */
  readonly focus: string | null;
  /** Absolute root of the repository or worktree that holds the call's directory. */
  readonly root: string;
}

/**
 * The options of a `review` call on a client with options `O`: those of any other call, with
 * `target` and `focus` in place of the prompt. Codex `images` are left out, because its reviewer
 * takes none. What else a built-in reviewer cannot use is refused before anything is spent.
 */
export type ReviewOptionsOf<O> = O extends unknown
  ? { readonly [K in keyof O as K extends 'prompt' | 'images' ? never : K]: O[K] } & {
      /** The commits to review. */
      readonly target: ReviewTarget;
      /** A short extra instruction for the reviewer. Its own instructions stay in force. */
      readonly focus?: string | Prompt | undefined;
    }
  : never;

/** What a {@link ReviewingAgentClient} has and an ordinary {@link AgentClient} has not. */
export interface AgentReviewer<TOptions extends AgentOptions> {
  /** Fix every option except the per-call ones, as {@link AgentClient.bind} does. */
  bind<const B extends BindOptions<TOptions> & object>(
    options: B & BindExcess<B, TOptions>,
  ): ReviewingAgentClient<BoundOptionsOf<SelectBranch<TOptions, B>, B>>;
  /**
   * Run the harness's own code review on commits and return typed findings, as one durable step.
   *
   * The target is resolved before anything is spent. An unknown name, an empty range, a merge as
   * `target.commit` or, for `target.base`, a changed tracked file is a `ConfigurationError`: it stops
   * the run, also with `onError: 'return'`. A reply that cannot be read as a review fails with kind `schema`, so it
   * never looks like a clean change.
   *
   * The step identity holds `target` and `focus` as written, not the commits they meant. Pass a
   * full commit ID to get a new review for each commit.
   */
  review<TMode extends ErrorMode = 'throw', P extends WorktreeSelection = WorktreeSelection>(
    id: string,
    options: AgentCallOptions<
      ReviewOptionsOf<TOptions>,
      { readonly onError?: TMode | undefined },
      P
    >,
  ): Promise<EffectResult<AgentResultOf<Review, P>, TMode>>;
}

/**
 * An {@link AgentClient} of a harness whose capabilities say `review: 'native'` (ADR 0072), as
 * `ctx.claude` and `ctx.codex` are. It is an intersection, not an interface of its own, so that it is
 * an `Agent` wherever the client without a review is one.
 */
export type ReviewingAgentClient<TOptions extends AgentOptions> = AgentReviewer<TOptions> &
  AgentClient<TOptions>;
