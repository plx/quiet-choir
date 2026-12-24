import { Flags, type Interfaces } from '@oclif/core';
import { ApprovalExecutor, repositoryName } from '../../application/approvals.js';
import { BaseCommand } from '../../cli/base-command.js';
import { NodeProcessRunner } from '../../processes/runner.js';
import { printable } from '../../workflow/runtime/configuration-layers.js';

export default class ConfigurationApprovals extends BaseCommand {
  public static override readonly summary =
    'List the project commands that you approved on this machine, and the file that holds them';
  public static override readonly flags: Interfaces.FlagInput<{
    readonly json: boolean | undefined;
  }> = {
    json: Flags.boolean({ default: false, description: 'Print one JSON document' }),
  };

  public async run(): Promise<void> {
    const { flags } = await this.parse(ConfigurationApprovals);
    const result = await new ApprovalExecutor({
      runner: new NodeProcessRunner(),
      ask: () => Promise.resolve(''),
    }).execute({ kind: 'configuration.approvals' });
    if (result.kind !== 'configuration.approvals.result') throw new Error('Unexpected result.');
    this.log(
      flags.json
        ? JSON.stringify(result)
        : [
            `Approvals: ${printable(result.path)}`,
            ...(result.problem === null ? [] : [result.problem]),
            ...(result.ok && !result.approvals.length ? ['There is no approval.'] : []),
            ...result.approvals.map(
              ({ gitDirectory, setting, command, approvedAt, counts }) =>
                `${printable(repositoryName(gitDirectory))}: ${printable(command)} (${setting.replace(/^hooks\./u, '')}, approved ${approvedAt.slice(0, 10)}${counts ? '' : '; does not count: the repository is gone, or another one is at this path'})`,
            ),
          ].join('\n'),
    );
    if (!result.ok) this.exit(1);
  }
}
