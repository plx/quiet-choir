/**
 * Pure choice of a failed run's saved `recoveryHint`, following
 * [ADR 0006](../../../docs/decisions/0006-code-change-recovery.md).
 *
 * The functions are pure: no I/O, no clock, no store, and no message parsing. The runner classifies
 * the failure into a typed {@link RecoveryCause} from error classes and the saved record, gathers
 * the other facts, and sets or deletes `recoveryHint` from the result.
 *
 * Invariants:
 * - A rehearsal (dry-run) never gets resume advice.
 * - A run with no recorded step or map gets a hint only for a grant failure
 *   ({@link resumableWhenEmpty}): there is nothing to reuse, and only the missing grant is fixed by
 *   the resume itself.
 * - Only a configuration or authoring failure, or a settled map whose only change is its mapper,
 *   suggests `--accept-code-change`. A grant failure names `workflow resume RUN --grant` (with the
 *   access class alone when call-site capability overrides make a roster entry grant ineffective), a
 *   replay divergence names `--fork-from` and `workflow resume RUN --strict-replay`, and any other
 *   settled map change names `--fork-from`. `workflow resume` needs a stored launch, so an embedded
 *   run without one is told the option to set in its embedding application instead.
 * - A divergence with unchanged source blames a value computed in the body outside a durable effect.
 * - A configuration or authoring failure after all recorded work is terminal keeps the re-finalize
 *   text, including "All recorded work has terminal outcomes" and "re-finalize".
 * - A run-budget stop names its cap's flag and a resume, whatever else is true of the run; it never
 *   suggests `--accept-code-change` or the re-finalize text.
 * - An effect failure or a cancellation gets a plain resume. An agent step whose failure will not
 *   pass by itself, or which may start no further session (`step-sessions.ts`), gets what to change
 *   first, and the flag that starts a session without a change.
 * - Advice to resume that is not about one step names the steps with a saved report or a session to go
 *   on with, as `next` does.
 *
 * ESLint keeps this module free of runtime imports other than the pure access classes and the texts
 * about saved reports and kept sessions.
 */
import { runWideGrantsFor } from './access-class.js';
import {
  describeSavedReports,
  refusedReportAdvice,
  type SavedReportNotice,
} from './saved-report.js';
import { describeKeptSessions } from './continue-session.js';
import type { StepAdvice } from './step-sessions.js';

/**
 * Why a run failed, as far as recovery advice is concerned. The runner classifies each failed or
 * cancelled invocation into one cause and saves it as `RunRecord.recoveryCause`; the saved
 * `recoveryHint` and the run's `next` commands both follow it.
 *
 * - `grant`: a missing access grant, which arises only under `requireGrants`; `profile` is the
 *   role that needs it and `access` the access level it requires. `classOnly` when the call has
 *   call-site capability overrides, which a grant of the roster entry does not cover, so only
 *   the run-wide grants for that access or `--grant all` admit it.
 * - `divergence`: a replay that left the recorded path.
 * - `map-changed`: a settled map that changed after an item completed; `mapperOnly` when only its
 *   mapper did, so `--accept-code-change` can keep the completed items.
 * - `configuration`: any other configuration error.
 * - `budget`: a run-budget stop; `flag` is the CLI flag of the cap that stopped the run.
 * - `authoring`: a workflow body, output or call-site failure.
 * - `effect`: a durable effect's recorded failure, or a completed file effect whose path no longer
 *   resolves, so that its record cannot be matched.
 * - `cancelled`: a cancelled run.
 *
 * A later build may add kinds, and only together with a record schema revision.
 */
export type RecoveryCause =
  | {
      /** A missing access grant. */
      readonly kind: 'grant';
      /** The role that needs the grant, as `--grant` names it. */
      readonly profile: string;
      /** The access class the role requires, such as `write` or `read+network`. */
      readonly access: string;
      /**
       * Present when the call has call-site capability overrides: a grant of the roster entry
       * does not admit it, only a run-wide grant does.
       */
      readonly classOnly?: true;
      /**
       * Present when only these Claude tools, whose names this build does not know, make the access
       * `exec`: probably a misspelling rather than a missing grant.
       */
      readonly unrecognizedTools?: readonly string[];
    }
  | {
      /** A replay that left the recorded path. */
      readonly kind: 'divergence';
    }
  | {
      /** A settled map that changed after an item completed. */
      readonly kind: 'map-changed';
      /** Whether only the map's mapper changed, so `--accept-code-change` can keep its items. */
      readonly mapperOnly: boolean;
    }
  | {
      /** Any other configuration error. */
      readonly kind: 'configuration';
    }
  | {
      /** A run-budget stop. */
      readonly kind: 'budget';
      /** The CLI flag of the cap that stopped the run, such as `--max-run-cost-usd`. */
      readonly flag: string;
    }
  | {
      /** A workflow body, output or call-site failure. */
      readonly kind: 'authoring';
    }
  | {
      /** A durable effect's failure. */
      readonly kind: 'effect';
    }
  | {
      /** A cancelled run. */
      readonly kind: 'cancelled';
    };

/** Facts about one failed invocation, all gathered by the runner. @internal */
export interface RecoveryHintInput {
  /** The typed failure cause. */
  readonly cause: RecoveryCause;
  /** Whether the run is a dry-run rehearsal. */
  readonly rehearsal: boolean;
  /** Whether the record holds at least one step or map. */
  readonly recordedWork: boolean;
  /** Whether all recorded work has terminal outcomes, so a resume repeats no effect. */
  readonly allTerminal: boolean;
  /** Whether this invocation accepted a workflow code or schema change. */
  readonly sourceChanged: boolean;
  /** The run's ID, for resume and fork advice. */
  readonly runId: string;
  /**
   * Whether the run has a stored launch, so `workflow resume RUN` can resume it. An embedded run
   * without `launch` has no entrypoint, and that command rejects it.
   */
  readonly launchable: boolean;
  /** What to do about the agent step that ended the run, when a plain resume is not enough. */
  readonly step?: StepAdvice;
  /** The unfinished steps that a resume may finish with a saved report. */
  readonly reports?: readonly SavedReportNotice[];
  /** The unfinished steps whose last session a resume goes on with. */
  readonly sessions?: readonly string[];
}

/**
 * Whether a failed run that recorded no step or map still gets its hint and `next` entry. The hint
 * and the loader's `runNextCommands` share this rule, so one never appears without the other.
 * @internal
 */
export function resumableWhenEmpty(cause: RecoveryCause | undefined): boolean {
  return cause?.kind === 'grant';
}

/**
 * The sentence, with a leading space, that a missing-grant message, hint or `next` entry ends with
 * when only unrecognized tool names make the access exec; empty otherwise. @internal
 */
export function spellingAdvice(tools: readonly string[] | undefined): string {
  if (!tools?.length) return '';
  return tools.length === 1
    ? ` Only the unrecognized tool ${String(tools[0])} makes this exec access; check its spelling first.`
    : ` Only the unrecognized tools ${tools.join(', ')} make this exec access; check their spelling first.`;
}

/** The recovery hint to save on a failed run, or undefined for none. @internal */
export function chooseRecoveryHint(input: RecoveryHintInput): string | undefined {
  const { cause, step } = input;
  const report = step?.refusedReport ? refusedReportAdvice : '';
  const reports = `${describeSavedReports(input.reports ?? [])}${describeKeptSessions(input.sessions ?? [])}`;
  if (input.rehearsal || !(input.recordedWork || resumableWhenEmpty(cause))) return undefined;
  switch (cause.kind) {
    case 'grant': {
      const spell = (...names: readonly string[]) =>
        input.launchable
          ? names.map((name) => `--grant ${name}`).join(' ')
          : `grants: [${names.map((name) => `'${name}'`).join(', ')}]`;
      const runWide = spell(...runWideGrantsFor(cause.access));
      const names = cause.classOnly
        ? `${runWide} (or ${spell('all')})`
        : `${spell(cause.profile)} (or ${runWide}, or ${spell('all')})`;
      const how = input.launchable
        ? `workflow resume ${input.runId} ${names}`
        : `set ${names} in the embedding application`;
      const advice = cause.classOnly
        ? `Grant the access class, then resume: ${how}; a call with call-site capability overrides ignores roster entry grants. Completed steps are reused.`
        : `Grant the access, then resume: ${how}; completed steps are reused.`;
      return `${advice}${spellingAdvice(cause.unrecognizedTools)}`;
    }
    case 'divergence': {
      const strict = input.launchable
        ? `workflow resume ${input.runId} --strict-replay`
        : 'resuming with strict replay (strictReplay: true in the embedding application)';
      return input.sourceChanged
        ? `Replay left the recorded path after the accepted source change. Restore the replay path, or fork a new run with --fork-from ${input.runId}; ${strict} stops at the first divergence before live work.`
        : `The workflow source is unchanged, so the body likely computed a value outside a durable effect (time, randomness, environment or file contents) that changed a step identity or the replay path. Compute such values with ctx.now or inside ctx.step so replay reuses them, then fork a new run with --fork-from ${input.runId}; ${strict} stops at the first divergence before live work.`;
    }
    case 'map-changed':
      return cause.mapperOnly
        ? `Resume with --resume --accept-code-change to keep completed map items and run unfinished ones with the edited mapper, or fork a new run with --fork-from ${input.runId}.`
        : `A settled map's items, keys, version or cwd changed after an item completed, or its journal predates per-component fingerprints; accepting code changes cannot reuse it. Restore the map and resume, or fork a new run with --fork-from ${input.runId}.`;
    case 'budget':
      // The error already says how the sessions ended, what to change and which flag admits another.
      if (step?.nextLimit !== undefined)
        return `${
          step.newCount
            ? `${
                step.anyCodeChange
                  ? 'Any accepted code change admits another session'
                  : 'A changed prompt, schema, model or limit starts a new count'
              }: edit the workflow and resume with --resume --accept-code-change, or raise the limit.`
            : 'Resume with --resume and the higher limit once the cause is fixed.'
        }${report} Completed steps are reused.`;
      return `A run budget refused a new agent attempt. Resume with --resume and a higher ${cause.flag} value, or ${cause.flag} off; completed steps are reused and replay without new spend.`;
    case 'configuration':
    case 'authoring':
      return input.allTerminal
        ? 'All recorded work has terminal outcomes, including settled map items. Fix the workflow tail, output or configuration and use --resume --accept-code-change to re-finalize; unchanged identities reuse their results.'
        : `Fix the workflow or its configuration, then resume; add --accept-code-change if the fix edits workflow code or schemas. Completed steps are reused.${reports}`;
    case 'effect':
      if (step?.nextLimit !== undefined)
        return step.newCount
          ? `${step.change}, then resume with --resume --accept-code-change; a resume without a change is refused, unless it passes --max-step-agent-attempts ${String(step.nextLimit)}.${report} Completed steps are reused.`
          : `${step.change}, then resume with --resume --max-step-agent-attempts ${String(step.nextLimit)}; a resume without the higher limit is refused.${report} Completed steps are reused.`;
      if (step !== undefined)
        return `${step.change} first, then resume with --resume${
          step.newCount
            ? ', and --accept-code-change if you edited the workflow: a new session would probably fail the same way'
            : ''
        }.${report} Completed steps are reused.`;
      return `Resume with --resume once the cause is fixed or has passed; completed steps are reused and the failed step runs again.${reports}`;
    case 'cancelled':
      return `Resume with --resume to continue; completed steps are reused.${reports}`;
  }
}
