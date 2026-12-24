/**
 * Ready-made rosters of the `std.roles` entries, for short examples and scratch workflows that
 * call a few standard roles:
 *
 * ```ts
 * import { defineWorkflow, z } from 'quiet-choir';
 * import * as std from 'quiet-choir/std';
 *
 * export default defineWorkflow({
 *   name: 'second-opinion',
 *   version: '1',
 *   input: z.object({ claim: z.string() }),
 *   output: z.boolean(),
 *   roster: std.rosters.readers,
 *   async run(ctx, { claim }) {
 *     const verdict = await ctx.roster.Skeptic.value('refute', {
 *       prompt: `Refute this claim; when unsure, answer refuted: true.\n\n${claim}`,
 *       schema: z.object({ refuted: z.boolean(), reasoning: z.string() }),
 *     });
 *     return !verdict.refuted;
 *   },
 * });
 * ```
 *
 * A copy of either may leave entries out, but cannot add or change one: for that, name the entries
 * to keep in your own `defineRoster` call, from `std.roles` or from either roster. Under
 * `requireGrants`, every entry above `read` access needs a grant before the body runs, even when
 * the body never calls it: {@link readers} needs none, while {@link standard} needs grants for its
 * five editing roles and for `Researcher`, which can contact any host.
 *
 * @module
 */
import { defineRoster, type Roster } from '../index.js';
import * as roles from './roles.js';

/** The role names in {@link readers}: the `std.roles` entries with `none` or `read` access. */
export type ReaderRole =
  | 'Clerk'
  | 'Writer'
  | 'Scout'
  | 'Reader'
  | 'Reviewer'
  | 'NativeReviewer'
  | 'Skeptic'
  | 'Critic'
  | 'Judge'
  | 'Planner'
  | 'Scribe'
  | 'CodexReader'
  | 'CodexReviewer'
  | 'CodexNativeReviewer';

/**
 * Every `std.roles` entry that needs no grant under `requireGrants`, because it can neither change
 * files nor contact any host: `Clerk` and `Writer` (`none`), and `Scout`, `Reader`, `Reviewer`,
 * `NativeReviewer`, `Skeptic`, `Critic`, `Judge`, `Planner`, `Scribe`, `CodexReader`,
 * `CodexReviewer` and `CodexNativeReviewer` (`read`).
 * `Researcher` reads the web (`read+network`), so take it from `std.roles` or {@link standard}.
 */
export const readers: Roster<Pick<typeof roles, ReaderRole>, readonly []> = defineRoster({
  Clerk: roles.Clerk,
  Writer: roles.Writer,
  Scout: roles.Scout,
  Reader: roles.Reader,
  Reviewer: roles.Reviewer,
  NativeReviewer: roles.NativeReviewer,
  Skeptic: roles.Skeptic,
  Critic: roles.Critic,
  Judge: roles.Judge,
  Planner: roles.Planner,
  Scribe: roles.Scribe,
  CodexReader: roles.CodexReader,
  CodexReviewer: roles.CodexReviewer,
  CodexNativeReviewer: roles.CodexNativeReviewer,
});

/**
 * The role names in {@link standard}: every `std.roles` entry, those of {@link ReaderRole} plus
 * `Researcher` and the `write` roles (not the shell factories such as `std.roles.tester`).
 */
export type StandardRole =
  ReaderRole | 'Researcher' | 'Editor' | 'Mechanic' | 'Surgeon' | 'CodexEditor' | 'CodexMechanic';

/**
 * Every `std.roles` entry: those of {@link readers} plus `Researcher` (`read+network`) and the
 * `write` roles `Editor`, `Mechanic`, `Surgeon`, `CodexEditor` and `CodexMechanic`, which each need
 * a grant under `requireGrants`.
 */
export const standard: Roster<Pick<typeof roles, StandardRole>, readonly []> = defineRoster({
  Clerk: roles.Clerk,
  Writer: roles.Writer,
  Scout: roles.Scout,
  Reader: roles.Reader,
  Researcher: roles.Researcher,
  Reviewer: roles.Reviewer,
  NativeReviewer: roles.NativeReviewer,
  Skeptic: roles.Skeptic,
  Critic: roles.Critic,
  Judge: roles.Judge,
  Planner: roles.Planner,
  Scribe: roles.Scribe,
  Editor: roles.Editor,
  Mechanic: roles.Mechanic,
  Surgeon: roles.Surgeon,
  CodexReader: roles.CodexReader,
  CodexReviewer: roles.CodexReviewer,
  CodexNativeReviewer: roles.CodexNativeReviewer,
  CodexEditor: roles.CodexEditor,
  CodexMechanic: roles.CodexMechanic,
});
