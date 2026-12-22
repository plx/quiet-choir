import type {
  Harness,
  HarnessRequest,
  AgyOptions,
  ClaudeOptions,
  CodexOptions,
  HarnessRequestInput,
  HarnessInvocation,
  HarnessMetadata,
  HarnessResponse,
  ExecutionPolicy,
  ProjectInstructions,
} from '../harness-kit.js';
import { AgyAdapter, ClaudeAdapter, CodexAdapter } from './builtins/adapters.js';
import type { CliHarnessOptions, CliHarnessPlan } from './native-cli.js';
export type { CliHarnessOptions, CliHarnessPlan } from './native-cli.js';

/** Compatibility dispatcher for the built-in adapters. Unknown names always reject. */
export class CliHarness implements Harness {
  /** Native CLI provenance, unchanged for existing embedders. */
  public readonly kind = 'cli';
  readonly #claude: ClaudeAdapter;
  readonly #codex: CodexAdapter;
  readonly #agy: AgyAdapter;
  /** Configure native executable paths and resource bounds. */
  public constructor(options: CliHarnessOptions = {}) {
    const { claudeBinary, codexBinary, agyBinary, ...limits } = options;
    this.#claude = new ClaudeAdapter({
      ...limits,
      ...(claudeBinary === undefined ? {} : { binary: claudeBinary }),
    });
    this.#codex = new CodexAdapter({
      ...limits,
      ...(codexBinary === undefined ? {} : { binary: codexBinary }),
    });
    this.#agy = new AgyAdapter({
      ...limits,
      ...(agyBinary === undefined ? {} : { binary: agyBinary }),
    });
  }
  #adapter(name: string): ClaudeAdapter | CodexAdapter | AgyAdapter {
    if (name === 'claude') return this.#claude;
    if (name === 'codex') return this.#codex;
    if (name === 'agy') return this.#agy;
    throw new Error(`CliHarness does not support harness ${name}; register a named adapter.`);
  }
  #durable(
    request: HarnessRequestInput<ClaudeOptions | CodexOptions | AgyOptions>,
    invocation: HarnessInvocation,
  ): HarnessRequest {
    const call = {
      runId: invocation.runId,
      stepId: invocation.stepId,
      attempt: invocation.attempt,
      idempotencyKey: `${invocation.runId}/${invocation.stepId}`,
    };
    return { ...request, revision: request.revision ?? 1, ...call, call };
  }
  /** Effective native limits for diagnostic policy records. */
  public policyDefaults(harness: string): ExecutionPolicy {
    return this.#adapter(harness).policyDefaults();
  }
  /** Plan a native call without probing or launching it. */
  public plan(
    request: HarnessRequestInput<ClaudeOptions | CodexOptions | AgyOptions>,
    context?: Pick<HarnessInvocation, 'sessionId' | 'policy'>,
  ): CliHarnessPlan {
    return this.#adapter(request.harness).plan(request, context);
  }
  /** Discover native installation metadata on live use. */
  public metadata(
    request: HarnessRequestInput<ClaudeOptions | CodexOptions | AgyOptions>,
    invocation: HarnessInvocation,
  ): Promise<HarnessMetadata> {
    return this.#adapter(request.harness).metadata(
      this.#durable(request, invocation),
      invocation.signal,
      invocation,
    );
  }
  /**
   * Detect the instruction files one call loads that depend on the call: Codex or Antigravity
   * project files for `request.cwd`, and the user CLAUDE.md for an inherit-mode Claude call (none
   * for a restricted one).
   */
  public projectInstructions(
    request: HarnessRequestInput<ClaudeOptions | CodexOptions | AgyOptions>,
    invocation: HarnessInvocation,
  ): Promise<ProjectInstructions | undefined> {
    return this.#adapter(request.harness).projectInstructions(
      this.#durable(request, invocation),
      invocation.signal,
      invocation,
    );
  }
  /** Invoke the selected native adapter with durable process ownership. */
  public invoke(
    request: HarnessRequestInput<ClaudeOptions | CodexOptions | AgyOptions>,
    invocation: HarnessInvocation,
  ): Promise<HarnessResponse> {
    return this.#adapter(request.harness).invoke(
      this.#durable(request, invocation),
      invocation.signal,
      invocation,
    );
  }
}
