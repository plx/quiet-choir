import type { ErrorKind, JsonValue } from './model.js';
import type { EnvironmentSummary } from './agent-environment-model.js';
import type { HarnessIsolation } from './agent-isolation.js';

/** Optional progress denominator for an observational phase. */
export interface PhaseOptions {
  /** Expected number of steps; a nonnegative safe integer. */
  readonly total?: number;
}

/** Current phase metadata; labels never participate in effect identity. */
export interface PhaseInfo {
  /** User-facing label. */
  readonly title: string;
  /** Expected step count, or null when unspecified. */
  readonly total: number | null;
}

/** Resolved agent request diagnostics, independent from its identity fingerprint. */
export interface RequestSummary {
  /** Resolved native configuration mode; absent in older checkpoints. */
  readonly isolation?: HarnessIsolation;
  /** Resolved Codex instruction loading; absent for other harnesses and in older checkpoints. */
  readonly instructions?: 'native' | 'none';
  /** Explicit environment names and digest, never values. */
  readonly environment?: EnvironmentSummary;
  /** Selected harness. */
  readonly harness: string;
  /** Option-semantics revision; absent in preceding-runtime records. */
  readonly revision?: number;
  /** Explicit resolved model; null means inherited native configuration. */
  readonly model: string | null;
  /** Resolved capability profile. */
  readonly profile: string | null;
  /** Effective applicable limits, with null for unspecified or inapplicable controls. */
  readonly limits: {
    /** Per-call deadline; admission waiting is outside this deadline. */
    readonly timeoutMs: number | null;
    /** Output idle deadline; null when off. Absent in records before #109. */
    readonly idleTimeoutMs?: number | null;
    /** Claude turn limit. */
    readonly maxTurns: number | null;
    /** Claude per-call budget. */
    readonly maxBudgetUsd: number | null;
    /** Native Codex sandbox selection. */
    readonly sandbox: string | null;
    /** Process cleanup grace when explicitly supplied by the harness defaults. */
    readonly killGraceMs: number | null;
  };
  /** Declared Claude tools, or null for inherited/non-Claude tool configuration. */
  readonly tools: readonly string[] | null;
  /**
   * Claude's allowed rules, with those that `bind` added to a roster entry's. Absent when they only
   * repeat `tools`, for other harnesses, and in records before schema revision 30 (#745).
   */
  readonly allowedTools?: readonly string[];
  /**
   * Additional directories as passed to the harness: the role's declared entries, replaced by a raw
   * call's `addDirs` or extended by a roster call's (they resolve against the call's working
   * directory). Absent when there are none, and in records before schema revision 4 (#171). Records
   * written before #707 may also hold root-bounded call-site entries as canonical absolute paths.
   */
  readonly addDirs?: readonly string[];
  /** Absolute call working directory. */
  readonly cwd: string;
  /** Whether the caller requested structured output. */
  readonly structured: boolean;
  /** SHA-256 of the complete prompt's UTF-8 bytes. */
  readonly promptSha256: string;
  /** First 200 UTF-16 code units of the prompt. Treat checkpoint files as sensitive. */
  readonly promptPreview: string;
  /**
   * The prompt name (such as `Review`) when the call's `prompt` was a rendered `Prompt` (ADR 0064
   * section 5); absent for a string prompt, a Prompt only in a system prompt, and in records before
   * schema revision 20. Observational: it is not part of the step's identity.
   */
  readonly promptTemplate?: string;
}

/** One workflow-body execution; a completed-run fast-path read creates no new execution. */
export interface ExecutionRecord {
  /** Monotonic execution number within this run. */
  readonly n: number;
  /** Local runner process ID. */
  readonly pid: number;
  /** ISO time immediately before this body execution starts. */
  readonly startedAt: string;
  /** ISO settlement time, or null when the owner did not persist a final outcome. */
  endedAt: string | null;
  /** Recorded outcome; historical running entries can indicate a crashed owner. */
  outcome: 'running' | 'completed' | 'failed' | 'cancelled' | 'suspended';
  /** Failure message retained even after a later successful resume. */
  error: string | null;
  /** Failure stack/cause chain, when available. */
  errorStack: string | null;
}

/**
 * Persisted lifecycle, phase, log, or tolerated poll error entry. Step transitions also have live
 * WorkflowEvents.
 */
export interface RunEvent {
  /** Inline frame at the observation call site, or null/absent for root events. */
  readonly frame?: string | null;
  /** ISO event time. */
  readonly at: string;
  /** Body execution that first recorded this entry. */
  readonly execution: number;
  /** Notification category. */
  readonly type:
    | 'run.started'
    | 'run.completed'
    | 'run.failed'
    | 'run.cancelled'
    | 'run.suspended'
    | 'phase'
    | 'log'
    | 'wait.tolerated';
  /** Phase at the call site. */
  readonly phase: string | null;
  /** Expected phase step count, when known. */
  readonly total: number | null;
  /**
   * Human diagnostic or phase label; for `wait.tolerated`, the tolerated error's message cut to
   * its first 1024 UTF-16 code units.
   */
  readonly message: string | null;
  /**
   * Explicit user log data, null when absent; for `wait.tolerated`, `{ consecutive, tolerate }`
   * plus `code` when the error carried a string code (cut to 128 UTF-16 code units).
   */
  readonly data: JsonValue;
  /** Root effect on run failure, or the wait ID for `wait.tolerated`; null for other notifications. */
  readonly stepId: string | null;
  /**
   * The root cause's failure kind, on a `run.failed` entry that names a root effect. Unlike the
   * run's `rootCause`, it outlives a later resume. Absent on every other entry and on entries saved
   * before schema revision 24.
   */
  readonly errorKind?: ErrorKind | null;
}

export type { UsageSummary } from './usage-model.js';
