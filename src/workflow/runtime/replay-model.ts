/** Engine compatibility information independent of workflow sources. */
export interface EngineInfo {
  /** Installed quiet-choir package version. */
  readonly version: string;
  /** Checkpoint contract version. */
  readonly formatVersion: number;
}

/** Canonical workflow source hashes supplied by the loader or an embedded caller. */
export interface SourceFingerprint {
  /** Digest of the relative-path file map. */
  readonly hash: string;
  /** Real files named relative to the workflow project root, with SHA-256 content hashes. */
  readonly files: Readonly<Record<string, string>>;
  /**
   * The prompt roots each declared prompt name renders from, relative to the project root like the
   * keys of `files`. Only for the warning about settled work under an accepted template edit, so it
   * is not part of the identity.
   *
   * @internal
   */
  readonly promptRoots?: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Components used for run compatibility and actionable drift reports. */
export interface WorkflowIdentity {
  /** Source digest, or null when the caller supplies no code identity. */
  readonly code: string | null;
  /** Per-file content hashes, empty for opaque embedded fingerprints. */
  readonly files: Readonly<Record<string, string>>;
  /** Input JSON Schema digest. */
  readonly inputSchema: string;
  /** Output JSON Schema digest. */
  readonly outputSchema: string;
  /** Engine version and checkpoint contract. */
  readonly engine: EngineInfo;
}

/** Explicit reuse source for a new run. Source checkpoints are never modified. */
export interface ForkOptions {
  /** Source run identifier. The target must be a different checkpoint. */
  readonly runId: string;
  /** Source storage; defaults to the target's state directory. */
  readonly stateDir?: string;
  /**
   * Reuse unchanged effects whose possible causes were reused too (the default), or explicitly reuse
   * all matching effects. See ADR 0006.
   */
  readonly reuse?: 'prefix' | 'matching';
  /** Step-ID globs that must execute live, using * within segments and ** across them. */
  readonly invalidate?: readonly string[];
}

/** Saved provenance and reuse progress for a fork. */
export interface ForkProvenance {
  /** Source run identifier. */
  readonly runId: string;
  /** Absolute source checkpoint directory. */
  readonly stateDir: string;
  /** Digest pinning the source snapshot used when the fork began. */
  readonly sourceDigest: string;
  /** Original source workflow fingerprint. */
  readonly fingerprint: string | null;
  /** Selected reuse mode. */
  readonly reuse: 'prefix' | 'matching';
  /** Explicit invalidation globs. */
  readonly invalidate: readonly string[];
  /** Components intentionally different from the source run. */
  readonly differences: readonly string[];
  /** Time at which the fork was created. */
  readonly at: string;
  /**
   * Number of source effects reused by prefix reuse. Builds before #145 used it as a position in
   * source launch order; it no longer drives reuse.
   */
  cursor: number;
  /**
   * True when reuse is closed for the whole fork: the pinned source snapshot changed or became
   * unavailable, or a build before #145 closed it on a prefix miss. A prefix miss no longer sets it.
   */
  reuseClosed: boolean;
  /** Reason reuse was closed because the source changed or became unavailable. */
  warning?: string;
}

/** Original checkpoint supplying a copied completed effect. */
export interface ReusedStep {
  /** Source run identifier. */
  readonly runId: string;
  /** Absolute source checkpoint directory. */
  readonly stateDir: string;
  /** Source effect identifier. */
  readonly stepId: string;
  /** Source effect fingerprint. */
  readonly fingerprint: string;
  /** ISO reuse timestamp. */
  readonly at: string;
}

/**
 * An explicitly accepted code/schema change. A run-level entry records the workflow fingerprint
 * change; a map entry (with `map` set) records one settled map that accepted a mapper-only change.
 * The two are recorded independently.
 */
export interface CodeChange {
  /** ISO acceptance timestamp. */
  readonly at: string;
  /** Previous full workflow fingerprint, or the map's previous aggregate fingerprint when `map` is set. */
  readonly from: string | null;
  /** Newly accepted full workflow fingerprint, or the map's new aggregate fingerprint when `map` is set. */
  readonly to: string;
  /** Files added, removed, or changed; empty for a map entry. */
  readonly files: readonly string[];
  /** Changed compatibility components, including schemas; `['mapper']` for a map entry. */
  readonly components: readonly string[];
  /** The settled map journal ID whose mapper change was accepted; absent for a run-level entry. */
  readonly map?: string;
}

/** A lock-free run compatibility report; it does not execute or preview the workflow body. */
export interface ResumeCheck {
  /** Whether the selected strict/accept-code-change mode passes run-level gates. */
  readonly compatible: boolean;
  /** Components that differ from the checkpoint. */
  readonly changed: readonly string[];
  /** Components confirmed unchanged. */
  readonly unchanged: readonly string[];
  /** Added, removed, or changed source files. */
  readonly files: readonly string[];
  /** Current full workflow fingerprint, also reported by validate and stored in new runs. */
  readonly fingerprint: string;
  /** Checkpoint workflow fingerprint. */
  readonly savedFingerprint: string | null;
  /** Whether explicit code/schema acceptance can satisfy the run-level gates. */
  readonly canAcceptCodeChange: boolean;
  /** Whether every recorded effect completed before a failed run ended. */
  readonly refinalizable: boolean;
  /** Human-readable diagnosis and recovery choices. */
  readonly message: string;
  /**
   * The unfinished agent steps whose last session handed in a report, when there are any and a resume
   * can go on. A resume finishes such a step without a new session if the report was `accepted` and
   * the current schema accepts it too, or if it was refused and only the schema has changed since and
   * accepts it now. The check does not run the body, so it cannot tell whether the step is still
   * defined as it was.
   */
  readonly savedReports?: readonly {
    /** The step. */
    readonly stepId: string;
    /** Whether the schema of that session accepted the report. */
    readonly accepted: boolean;
  }[];
  /**
   * `record_schema` when this build cannot fully read the record (a newer `schemaRevision` or
   * unknown top-level fields), which no flag overrides; the next three fields then say why, as in
   * the `run.incompatible` refusal a resume returns. `input_not_restorable` when the input was
   * omitted and the current input schema rejects the saved value or parses it to a different one
   * (`input` is then in `changed`), which only a supplied input can resolve.
   */
  readonly reason?: 'record_schema' | 'input_not_restorable';
  /**
   * When `reason` is `input_not_restorable`: whether a resume that supplies the original input could
   * pass the other run-level gates, with `acceptCodeChange` when code or schemas changed too. The
   * original input is not saved, so this does not promise that it still parses to the saved value.
   */
  readonly canResupplyInput?: boolean;
  /**
   * Present, and true, when something changed and the current input schema cannot restore the saved
   * input, whether the check omitted the input or supplied one. A resume that `message` advises, or a
   * fork, is then refused unless it supplies an input.
   */
  readonly inputRequired?: boolean;
  /** The record's schema revision, when `reason` is `record_schema`. */
  readonly schemaRevision?: number;
  /** The newest schema revision this build supports, when `reason` is `record_schema`. */
  readonly supportedSchemaRevision?: number;
  /** Sorted names of the top-level fields this build does not know, when `reason` is `record_schema`. */
  readonly hiddenFields?: readonly string[];
}
