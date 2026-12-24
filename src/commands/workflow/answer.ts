import { Args, Flags, type Interfaces } from '@oclif/core';
import { WorkflowCommand } from '../../cli/workflow-command.js';
import { eventsFlag } from '../../cli/execute-flags.js';
import { requestedFull } from '../../cli/workflow-errors.js';
import { WorkflowExecutor } from '../../workflow/loader/executor.js';
import {
  readHarnessSelection,
  type HarnessSelection,
} from '../../workflow/loader/harness-selection.js';
import { jsonValue } from '../../workflow/runtime/json.js';
import type { JsonValue } from '../../workflow/runtime/model.js';

export default class WorkflowAnswer extends WorkflowCommand {
  public static override readonly args: Interfaces.ArgInput<{
    readonly runId: string;
    readonly stepId: string;
  }> = {
    runId: Args.string({ description: 'Run containing the question', required: true }),
    stepId: Args.string({ description: 'Fully qualified question step ID', required: true }),
  };
  public static override readonly flags: Interfaces.FlagInput<{
    readonly 'state-dir': string | undefined;
    readonly value: string;
    readonly by: string | undefined;
    readonly resume: boolean | undefined;
    readonly full: boolean | undefined;
    readonly harness: string[] | undefined;
    readonly 'harness-config': string | undefined;
    readonly 'wait-mode': 'suspend' | 'block' | undefined;
    readonly 'allow-harness-config-change': boolean | undefined;
    readonly events: string | undefined;
  }> = {
    'state-dir': Flags.directory({
      description:
        'Runs container; defaults to environment, legacy run discovery, then project XDG state',
    }),
    value: Flags.string({
      aliases: ['json'],
      description: 'Answer as JSON; --json VALUE also requests JSON output',
      required: true,
    }),
    by: Flags.string({
      description:
        "Self-asserted author; human questions require human:<NAME>, with <NAME> replaced by the human's real name (the literal placeholder is refused)",
    }),
    resume: Flags.boolean({ description: 'After delivery, resume using the stored entrypoint' }),
    full: Flags.boolean({
      description:
        'Print the full run record: the success document with --resume, and run in suspension and failure documents',
    }),
    harness: Flags.string({
      description:
        'Harness for --resume: cli, fixture:<file>, or name=fixture:<file>; repeatable. Omitted uses the selection the run last executed with',
      multiple: true,
      // Without this, values after --harness swallow the runId and stepId positionals.
      multipleNonGreedy: true,
    }),
    'harness-config': Flags.string({
      description: 'Harness configuration for --resume',
      dependsOn: ['resume'],
    }),
    'allow-harness-config-change': Flags.boolean({
      description: 'Accept a --harness-config different from the one the run last executed with',
      dependsOn: ['resume'],
    }),
    'wait-mode': Flags.option({ options: ['suspend', 'block'] as const })({
      description:
        'Wait mode for --resume; omitted uses the mode the run last executed with (default suspend)',
      dependsOn: ['resume'],
    }),
    events: eventsFlag({ dependsOn: ['resume'] }),
  };
  public static override readonly summary =
    'Validate and deliver an answer without taking the run lock';
  protected override compactRunDocuments(): boolean {
    return !requestedFull(this.argv);
  }

  public async run(): Promise<void> {
    this.refuseEventsStdoutWithJson();
    const { args, flags } = await this.parse(WorkflowAnswer);
    const stateDir = this.runContext(args.runId, flags['state-dir']);
    let value: JsonValue;
    try {
      value = jsonValue(JSON.parse(flags.value));
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error))
        .replace(/\s+/gu, ' ')
        .trim();
      this.fail('answer.invalid', message, {
        issues: [{ code: 'answer_not_json', path: [], message }],
      });
    }
    let harness: HarnessSelection | undefined;
    if (flags.resume) {
      try {
        harness = await readHarnessSelection(
          flags.harness ?? 'cli',
          flags['harness-config'],
          process.cwd(),
        );
      } catch (error) {
        this.fail('usage.flag', error instanceof Error ? error.message : String(error));
      }
    }
    const events = this.eventsOptions(flags.events);
    const executor = new WorkflowExecutor({
      logger: this.createExecutionLogger(flags),
      commandLauncher: this.commandLauncher,
      signal: this.signal,
      processSupervisor: this.processSupervisor,
      ...events.executor,
    });
    const result = await executor.execute({
      kind: 'workflow.answer',
      runId: args.runId,
      stepId: args.stepId,
      value,
      stateDir: stateDir,
      resume: flags.resume ?? false,
      ...(flags.by === undefined ? {} : { by: flags.by }),
      ...(harness === undefined ? {} : { harness, inheritHarness: flags.harness === undefined }),
      ...(flags['wait-mode'] === undefined ? {} : { waitMode: flags['wait-mode'] }),
      ...events.plan,
      ...(flags['allow-harness-config-change'] === undefined
        ? {}
        : { allowHarnessConfigChange: flags['allow-harness-config-change'] }),
    });
    if (!result.ok) this.failResult(result);
    if (result.kind === 'workflow.answer.result')
      // The inbox write already made the delivery durable, so a late signal must not
      // relabel it as interrupted.
      this.outputSavedCompletion(result, `Answer queued for ${args.runId}/${args.stepId}.`);
    if (result.kind === 'workflow.run.result') {
      if (result.run.status === 'suspended') {
        this.suspended(result.run);
        return;
      }
      for (const warning of result.run.warnings ?? []) this.logToStderr(`Warning: ${warning}`);
      this.outputSavedCompletion(
        this.runResult(result.run, stateDir),
        `Run ${result.run.id} ${result.run.status}.`,
      );
    }
  }
}
