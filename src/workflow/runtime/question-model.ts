import type { z } from 'zod';
import type { JsonValue } from './model.js';

/** A durable question whose answer is supplied through the run's inbox. */
export interface AskOptions<T> {
  /** One-line question, at most 1024 characters. */
  readonly prompt: string;
  /** Authoritative answer schema; refinements are checked by the running workflow. */
  readonly schema: z.ZodType<T>;
  /** Markdown context, at most 16 KiB of UTF-8. */
  readonly details?: string;
  /** Up to four suggested answers; free-form answers must still satisfy the schema. */
  readonly choices?: readonly QuestionChoice<NoInfer<T>>[];
  /** Routing hint, not authentication; defaults to any. */
  readonly audience?: 'human' | 'agent' | 'any';
  /** The revision or artifact being decided, included in the fingerprint. */
  readonly subject?: JsonValue;
  /** Short question-tool header, at most 12 characters. */
  readonly title?: string;
}

/** A suggested answer presented to an operator. */
export interface QuestionChoice<T = JsonValue> {
  /** Schema-valid answer value. */
  readonly value: T;
  /** Display label, at most 100 characters. */
  readonly label: string;
  /** Optional explanation, at most 1024 characters. */
  readonly description?: string | undefined;
}

/** A decision with optional operator context. */
export interface Approval {
  /** Whether the specified subject is approved. */
  readonly approved: boolean;
  /** Untrusted operator explanation. */
  readonly comment?: string | undefined;
}

/** Approval presentation and identity, with a fixed answer schema. */
export type ApproveOptions = Omit<AskOptions<Approval>, 'schema' | 'choices'>;

/** Persisted question content, with absent optional values normalized to null. */
export interface QuestionRequest {
  /** One-line question. */
  readonly prompt: string;
  /** Markdown context or null. */
  readonly details: string | null;
  /** Suggested answers in presentation order. */
  readonly choices: readonly QuestionChoice[];
  /** Routing hint, enforced only through a self-asserted attribution. */
  readonly audience: 'human' | 'agent' | 'any';
  /** Revision or artifact identity. */
  readonly subject: JsonValue;
  /** Short display header or null. */
  readonly title: string | null;
  /** Draft-7 schema used for early, code-free validation. */
  readonly schema: JsonValue;
}

/** Persisted attribution for an accepted answer. */
export interface QuestionResolution {
  /** Delivery channel. */
  readonly via: 'inbox';
  /** Self-asserted author; filesystem access is the trust boundary. */
  readonly by: string;
  /** Delivery timestamp supplied by the writer. */
  readonly at: string;
}

/**
 * One reason an answer was refused as invalid. Zod issues are normalized to this shape so the
 * contract does not depend on Zod internals; a refusal that has no schema path uses a synthetic
 * `code` (`answer_not_json`, `question_schema_invalid`, `answer_author`, `answer_too_large`) and a
 * path of `[]`.
 */
export interface AnswerIssue {
  /** Zod issue code, or one of the synthetic codes named above. */
  readonly code: string;
  /** Location in the answer value, as object keys and array indexes; empty for the root. */
  readonly path: readonly (string | number)[];
  /** One-line explanation. */
  readonly message: string;
}

/** An inbox delivery rejected by the authoritative workflow schema. */
export interface QuestionRejection {
  /** Ingestion timestamp. */
  readonly at: string;
  /** Validation explanation, bounded to 4096 characters. */
  readonly error: string;
  /**
   * Structured reasons in the shape of the writer's `answer.invalid` issues, present only for an
   * authoritative schema mismatch or an attribution refusal and bounded to 20 issues. Absent for
   * every other refusal and in records from older builds.
   */
  readonly issues?: readonly AnswerIssue[];
  /** Quarantined filename in the inbox. */
  readonly file: string;
}

/** Durable state specific to an ask effect. */
export interface QuestionRecord {
  /** Fingerprinted presentation and validation contract. */
  readonly request: QuestionRequest;
  /** First registration timestamp, retained across resumes. */
  readonly askedAt: string;
  /** Accepted attribution, or null while unanswered. */
  resolution: QuestionResolution | null;
  /** Most recent 20 rejected deliveries; files remain available for audit. */
  rejections: QuestionRejection[];
}

/** A checkpoint-only view suitable for a human-question tool. */
export interface PendingQuestion extends QuestionRequest {
  /** Owning run. */
  readonly runId: string;
  /** Fully qualified durable effect ID. */
  readonly stepId: string;
  /** Fingerprint required on inbox deliveries. */
  readonly questionFingerprint: string;
  /** First registration timestamp. */
  readonly askedAt: string;
  /** Most recent rejected deliveries. */
  readonly rejections: readonly QuestionRejection[];
  /** Whether recorded source bytes changed; null when no source paths were saved. */
  readonly codeChanged: boolean | null;
  /**
   * Argument vector; replace ANSWER_JSON with serialized data and, for a human question, replace
   * NAME in the trailing `--by human:<NAME>` with the human's name. Null in a disposed CLI rehearsal.
   */
  readonly answerCommand: readonly string[] | null;
}

/** Optional source launch metadata; core execution never imports these paths. */
export interface WorkflowLaunch {
  /** Absolute workflow module path. */
  readonly entrypoint: string;
  /** Absolute tsconfig path or null for built-in compiler defaults. */
  readonly tsconfig: string | null;
  /** Absolute source paths mapped to their SHA-256 hashes, for code-free drift checks. */
  readonly sources?: Readonly<Record<string, string>>;
  /**
   * Non-secret launch policy of the latest CLI execution, which a resume by ID without explicit
   * flags inherits. An execution whose launch states no policy keeps it; absent in older
   * checkpoints, in runs no CLI execution recorded one for, and after a selection built from data.
   */
  readonly policy?: LaunchPolicy;
  /**
   * The `*.quiet-choir` package the run was launched from (ADR 0065 section 2), absent for a
   * single-module run. `entrypoint` stays the selected workflow's own module; resume re-enters
   * through `<root>/package.ts` and selects the run's workflow by name.
   */
  readonly package?: WorkflowLaunchPackage;
}

/** The package of a run launched from a `*.quiet-choir` directory (ADR 0065 section 2). */
export interface WorkflowLaunchPackage {
  /** Real absolute path of the package directory. */
  readonly root: string;
  /** Package name from its manifest. */
  readonly name: string;
  /** Package version from its manifest. */
  readonly version: string;
}

/**
 * The launch metadata an execution passes as `RunOptions.launch`. It is a {@link WorkflowLaunch}
 * whose `policy` has three cases: absent keeps the policy the run record already holds, a
 * {@link LaunchPolicy} replaces it, and `null` clears it. The record itself never stores `null`.
 * Every other field replaces the recorded one.
 */
export type WorkflowLaunchOptions = Omit<WorkflowLaunch, 'policy'> & {
  /**
   * Absent keeps the recorded policy, a policy replaces it, and `null` drops it so a later resume
   * by ID falls back to the default selection.
   */
  readonly policy?: LaunchPolicy | null;
};

/**
 * The CLI's harness selection, wait mode, worktree flags, hooks and skipped configuration layers,
 * replaced whenever an execution states one, and outside step identity.
 * It never holds CLI harness configuration values (only their digest is recorded, on
 * `RunRecord.harness.configDigest`).
 */
export interface LaunchPolicy {
  /** Global harness kind and the fixture files the selection read. */
  readonly harness: {
    /** `cli` for the native CLIs, or `fixture` when a global fixture file answers agent calls. */
    readonly kind: 'cli' | 'fixture';
    /**
     * Fixture files by absolute path with the SHA-256 of their bytes. An entry without a name is the
     * global fixture, present exactly when `kind` is `fixture`; a named entry selects
     * `name=fixture:<file>`.
     */
    readonly fixtures?: readonly {
      /** Harness name of a `name=fixture:<file>` selection; absent for the global fixture. */
      readonly name?: string;
      /** Absolute path of the fixture file. */
      readonly path: string;
      /** SHA-256 of the file's bytes when the run last executed. */
      readonly sha256: string;
    }[];
  };
  /** Whether long waits suspend the run or keep waiting in the process. */
  readonly waitMode: 'suspend' | 'block';
  /**
   * The `--worktree-keep`, `--worktree-root` and `--worktree-files` values of the latest execution,
   * given or inherited. Only flags are recorded, never the definition's `worktrees` field; absent
   * when none was set.
   */
  readonly worktrees?: {
    /** Cache retention passed as `RunOptions.worktrees.keep`. */
    readonly keep?: 'all' | 'failed' | 'none';
    /** Absolute cache container passed as `RunOptions.worktrees.root`. */
    readonly root?: string;
    /** `auto`, `off`, or the shell command that copies ignored files instead of waft. */
    readonly files?: string;
  };
  /**
   * The `--hook` values of the latest execution, given or inherited, by event: a shell command, or
   * null when the flag switched the hook off. Absent without the flag.
   */
  readonly hooks?: {
    /** The command for every new checkout. */
    readonly 'worktree.created'?: string | null;
  };
  /**
   * The configuration layers that `--skip-config` leaves out, given or inherited: `project` is the
   * repository's `quiet-choir.json`. Absent when none is left out.
   */
  readonly skipConfig?: readonly 'project'[];
}
