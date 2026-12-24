/**
 * Higher-order patterns typed against teams (ADR 0067 section 3): each takes the workflow context
 * and an options object whose `team` fills the slots its {@link defineTeam} declares. A team is
 * plain data of bound agents, so calls through a slot keep the step IDs, fingerprints and records
 * of the agent that fills it. Fill a team explicitly at the call site, or with
 * `ReviewTeam.from(ctx.roster)` where roster names equal slot names.
 *
 * Call a pattern with the context its team was bound from: an agent read from
 * `ctx.within(p).roster` keeps the `p/` prefix wherever it is called, so pass that same view.
 *
 * Where a pattern tolerates a failed call, the failure is saved, and a resume replays it. A failure
 * of a kind in {@link throwOn} is never tolerated: a used-up usage window, an overloaded provider,
 * a lost connection and an expired login say nothing about the work, so it fails the run, and a
 * resume makes the call again.
 *
 * Every result interface `XResult` has a Zod schema of the same name, so a workflow can return a
 * pattern's result as its output (`defineWorkflow({ output: std.patterns.GateResult, ... })`) and
 * the compiler checks the schema against the interface. A generic result's schema is a factory
 * that takes the schema of what varies, such as `std.patterns.VerifyResult(std.types.Finding)`.
 * The schemas are strict objects with no transforms, so each converts to JSON Schema; they are part
 * of the output-schema identity of a workflow that uses one.
 *
 * @module
 */
import {
  defineTeam,
  z,
  type MapStepError,
  type Prompt,
  type Settled,
  type TeamOf,
  type WorkflowContext,
} from '../index.js';
import { Count, throwOn } from './pattern-kit.js';

export { throwOn, type CallDefaults } from './pattern-kit.js';
export * from './panels.js';
export * from './revise.js';
export * from './select.js';
export * from './aggregate.js';
export * from './gates.js';
export * from './investigate.js';
export * from './edits.js';

/** The slots {@link reviewRevise} needs: an `actor` that drafts and a `critic` that judges. */
export const ReviewTeam: ReturnType<typeof defineTeam<'actor' | 'critic'>> = defineTeam({
  actor: 'Produces and revises the draft.',
  critic: 'Judges the draft and returns feedback.',
});
/** The team record {@link reviewRevise} takes: `{ readonly actor: Agent; readonly critic: Agent }`. */
export type ReviewTeam = TeamOf<typeof ReviewTeam>;

const Review = z.object({ approved: z.boolean(), feedback: z.string() });

/** Options of {@link reviewRevise}. */
export interface ReviewReviseOptions {
  /** The agents filling the review slots. */
  readonly team: ReviewTeam;
  /** The draft to review first. */
  readonly draft: string;
  /** The most reviews to run; zero or fewer runs none and returns the draft unapproved. */
  readonly rounds: number;
  /**
   * A scope prefix for the loop's step IDs, so two loops in one workflow do not collide. Omitted,
   * the IDs are `review/<n>` and `revise/<n>` in the caller's scope.
   */
  readonly id?: string;
  /** Replacement prompts; each may return text or a rendered {@link Prompt}. */
  readonly prompts?: {
    /** The critic's prompt for `draft`. Default: `Review this draft: <draft>`. */
    readonly review?: (draft: string) => string | Prompt;
    /** The actor's prompt to revise `draft` with `feedback`. Default: `Revise <draft> using this feedback: <feedback>`. */
    readonly revise?: (draft: string, feedback: string) => string | Prompt;
  };
}

/** Result of {@link reviewRevise}. */
export interface ReviewReviseResult {
  /** Whether the critic approved a draft within the rounds. */
  readonly approved: boolean;
  /** The approved draft, or the last reviewed one when no round approved. */
  readonly draft: string;
}

/** The schema of a {@link ReviewReviseResult}, for a workflow `output` or a saved result. */
export const ReviewReviseResult: z.ZodType<ReviewReviseResult> = z.strictObject({
  approved: z.boolean(),
  draft: z.string(),
});

/**
 * Review up to `rounds` times and revise after each rejection. Round `n` asks `team.critic` for
 * `{ approved, feedback }` as step `review/<n>` and, when rejected, asks `team.actor` for a new
 * draft as `revise/<n>`. Approval returns early, and the last round is not followed by an
 * unreviewed revision, so exhaustion returns `approved: false` with the last reviewed draft as data
 * rather than throwing.
 *
 * @param ctx - The workflow context; with `id`, the loop runs under `ctx.scope(id, ...)`.
 * @param options - The team, the first draft, the round limit, an optional scope and prompts.
 * @returns Whether a draft was approved, and that draft or the last reviewed one.
 * @throws TypeError - Before any effect, when the `actor` or `critic` slot is not filled.
 */
export async function reviewRevise(
  ctx: WorkflowContext,
  options: ReviewReviseOptions,
): Promise<ReviewReviseResult> {
  const { team, rounds, id } = options;
  ReviewTeam.from(team);
  const review = options.prompts?.review ?? ((draft) => `Review this draft: ${draft}`);
  const revise =
    options.prompts?.revise ??
    ((draft, feedback) => `Revise ${draft} using this feedback: ${feedback}`);
  const loop = async (): Promise<ReviewReviseResult> => {
    let draft = options.draft;
    for (let round = 0; round < rounds; round++) {
      const verdict = await team.critic.value(`review/${String(round)}`, {
        prompt: review(draft),
        schema: Review,
      });
      if (verdict.approved) return { approved: true, draft };
      if (round + 1 < rounds) {
        draft = await team.actor.value(`revise/${String(round)}`, {
          prompt: revise(draft, verdict.feedback),
        });
      }
    }
    return { approved: false, draft };
  };
  return id === undefined ? loop() : ctx.scope(id, loop);
}

/** The slot {@link tolerantPanel} needs: one `panelist` that answers every item. */
export const PanelTeam: ReturnType<typeof defineTeam<'panelist'>> = defineTeam({
  panelist: 'Answers one panel item.',
});
/** The team record {@link tolerantPanel} takes: `{ readonly panelist: Agent }`. */
export type PanelTeam = TeamOf<typeof PanelTeam>;

/** Options of {@link tolerantPanel}. */
export interface TolerantPanelOptions<T, O = string> {
  /** The map ID; each item's answer is step `<id>/<index>/answer`. */
  readonly id: string;
  /** The agent filling the panel slot. */
  readonly team: PanelTeam;
  /** The panel items, one call each. */
  readonly items: readonly T[];
  /** The panelist's prompt for one item. */
  readonly prompt: (item: T, index: number) => string | Prompt;
  /** The local mapper bound, as for `ctx.map`. */
  readonly concurrency: number;
  /** A schema for each answer; omitted, answers are text. */
  readonly schema?: z.ZodType<O>;
  /**
   * A revision for dependencies the items do not show, such as the `prompt` function or the
   * `schema`, as `MapOptions.version` for `ctx.map`. Change it when such a dependency changes in a
   * way that should not reuse the settled votes. The team's agent configuration is not part of a
   * map item either, so a completed vote is reused after a role changes: change `version` when you
   * change the agent that fills a slot.
   */
  readonly version?: string | undefined;
}

/** Result of {@link tolerantPanel}. */
export interface TolerantPanelResult<O = string> {
  /** Whether more than half of the items were answered. */
  readonly quorum: boolean;
  /** The successful answers, in item order. */
  readonly answers: O[];
  /** How many items failed; their failures are saved, so a resume does not retry them. */
  readonly failed: number;
}

/**
 * The schema of a {@link TolerantPanelResult}, for a workflow `output` or a saved result.
 *
 * @typeParam O - The answer type.
 * @param answer - The schema of each answer: the `schema` the panel ran with. Omitted, text, as
 * {@link tolerantPanel} defaults to.
 * @returns A strict object schema of the result.
 */
export function TolerantPanelResult<O = string>(
  answer?: z.ZodType<O>,
): z.ZodType<TolerantPanelResult<O>> {
  return z.strictObject({
    quorum: z.boolean(),
    answers: z.array((answer ?? z.string()) as z.ZodType<O>),
    failed: Count,
  });
}

/**
 * Ask `team.panelist` about every item and decide a quorum over the answers that succeeded. The
 * calls run under `ctx.map(id, items, { concurrency, onError: 'return', throwOn })`, so each whole
 * item outcome, failure included, is journaled: a failed vote stays failed on resume instead of
 * being retried into a different quorum. A failure of a kind in {@link throwOn} is not a vote: it
 * rejects, and a resume asks again. Cancellation, configuration and checkpoint failures reject too.
 * The settled map fingerprints the items but not the `prompt` function or the `schema`; set
 * `version` to refuse replay after changing them.
 *
 * @param ctx - The workflow context.
 * @param options - The map ID, the team, the items, the prompt, the map's concurrency and an
 * optional `version`.
 * @returns The quorum, the text answers in item order and the failed count.
 * @throws TypeError - Before any effect, when the `panelist` slot is not filled.
 */
export function tolerantPanel<T>(
  ctx: WorkflowContext,
  options: TolerantPanelOptions<T> & { readonly schema?: undefined },
): Promise<TolerantPanelResult>;
/**
 * Ask `team.panelist` about every item with a schema for each answer, and decide a quorum over the
 * answers that succeeded; see the text overload for the journaling.
 *
 * @param ctx - The workflow context.
 * @param options - The map ID, the team, the items, the prompt, the concurrency and the schema.
 * @returns The quorum, the parsed answers in item order and the failed count.
 * @throws TypeError - Before any effect, when the `panelist` slot is not filled.
 */
export function tolerantPanel<T, O>(
  ctx: WorkflowContext,
  options: TolerantPanelOptions<T, O> & { readonly schema: z.ZodType<O> },
): Promise<TolerantPanelResult<O>>;
/**
 * Ask `team.panelist` about every item with options whose `schema` may or may not be set, such as a
 * value typed as {@link TolerantPanelOptions}; see the text overload for the journaling. The two
 * narrower overloads give a precise answer type when the schema is known at the call.
 *
 * @param ctx - The workflow context.
 * @param options - The map ID, the team, the items, the prompt, the concurrency and an optional schema.
 * @returns The quorum, the answers in item order (parsed when `schema` is set, else text) and the
 * failed count.
 * @throws TypeError - Before any effect, when the `panelist` slot is not filled.
 */
export function tolerantPanel<T, O>(
  ctx: WorkflowContext,
  options: TolerantPanelOptions<T, O>,
): Promise<TolerantPanelResult<O | string>>;
export async function tolerantPanel<T, O>(
  ctx: WorkflowContext,
  options: TolerantPanelOptions<T, O>,
): Promise<TolerantPanelResult<O | string>> {
  const { id, team, items, prompt, concurrency, schema, version } = options;
  // Check the slot before the map: inside the mapper, a missing agent would be saved as a failed
  // answer.
  PanelTeam.from(team);
  const answer = (item: T, index: number): Promise<O | string> =>
    schema === undefined
      ? team.panelist.value('answer', { prompt: prompt(item, index) })
      : team.panelist.value('answer', { prompt: prompt(item, index), schema });
  const results: Settled<O | string, MapStepError>[] = await ctx.map(
    id,
    items,
    // Bump `mapperVersion` when `answer` changes which step it records or what it returns.
    { concurrency, onError: 'return', throwOn, version, mapperVersion: 'std.tolerant-panel/1' },
    answer,
  );
  const answers = results.flatMap((result) => (result.ok ? [result.value] : []));
  return {
    // Count the settled results, not `items`, which the caller may mutate while the map runs.
    quorum: answers.length > results.length / 2,
    answers,
    failed: results.length - answers.length,
  };
}
