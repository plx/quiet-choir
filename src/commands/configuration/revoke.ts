import { resolve } from 'node:path';
import { Args, Flags, type Interfaces } from '@oclif/core';
import { ApprovalExecutor } from '../../application/approvals.js';
import { BaseCommand } from '../../cli/base-command.js';
import { commandLauncher } from '../../cli/launcher.js';
import { NodeProcessRunner } from '../../processes/runner.js';

export default class ConfigurationRevoke extends BaseCommand {
  public static override readonly summary =
    "Remove the approval of a repository's project command; runs then stop at their next new checkout";
  public static override readonly args: Interfaces.ArgInput<{ readonly path: string | undefined }> =
    {
      path: Args.string({
        description:
          'Directory in the repository, or its path in `configuration approvals`, also of one that is gone; defaults to the current directory',
      }),
    };
  public static override readonly flags: Interfaces.FlagInput<{
    readonly all: boolean | undefined;
  }> = {
    all: Flags.boolean({ default: false, description: 'Remove every approval on this machine' }),
  };

  public async run(): Promise<void> {
    const { args, flags } = await this.parse(ConfigurationRevoke);
    if (flags.all && args.path !== undefined)
      this.error('--all removes every approval; leave out PATH.', { exit: 2 });
    const result = await new ApprovalExecutor({
      runner: new NodeProcessRunner(),
      ask: () => Promise.resolve(''),
      commandLauncher: commandLauncher(),
    }).execute({
      kind: 'configuration.revoke',
      directory: flags.all ? null : resolve(args.path ?? '.'),
    });
    if (result.kind !== 'configuration.revoke.result') throw new Error('Unexpected result.');
    if (result.ok) this.log(result.message);
    else {
      this.logToStderr(result.message);
      this.exit(1);
    }
  }
}
