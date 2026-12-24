import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { Args, type Interfaces } from '@oclif/core';
import { agentSessionVariable, ApprovalExecutor } from '../../application/approvals.js';
import { BaseCommand } from '../../cli/base-command.js';
import { commandLauncher } from '../../cli/launcher.js';
import { NodeProcessRunner } from '../../processes/runner.js';

/** Show `question` in the terminal and resolve to the typed line, or to '' at its end. */
function askInTerminal(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((answered) => {
    // Ctrl-C and Ctrl-D close the interface without an answer.
    terminal.once('close', () => {
      answered('');
    });
    terminal.question(question, (answer) => {
      answered(answer);
      terminal.close();
    });
  });
}

export default class ConfigurationApprove extends BaseCommand {
  public static override readonly summary =
    "Show the command of a repository's quiet-choir.json and ask a person to approve it on this machine";
  public static override readonly description =
    'A run starts this command in new checkouts only after this approval of its exact text. It needs a terminal that was not opened from an agent session. Exit 0 when the command is approved in the end or there is none, otherwise 1. Where nobody has a terminal, pass the command to the run with --hook.';
  public static override readonly args: Interfaces.ArgInput<{ readonly path: string }> = {
    path: Args.string({ description: 'Directory in the repository', default: '.' }),
  };

  public async run(): Promise<void> {
    const { args } = await this.parse(ConfigurationApprove);
    const result = await new ApprovalExecutor({
      runner: new NodeProcessRunner(),
      ask: askInTerminal,
      commandLauncher: commandLauncher(),
    }).execute({
      kind: 'configuration.approve',
      directory: resolve(args.path),
      terminal: process.stdin.isTTY && process.stdout.isTTY,
      sessionVariable: agentSessionVariable(process.env),
    });
    if (result.kind !== 'configuration.approve.result') throw new Error('Unexpected result.');
    if (result.ok) this.log(result.message);
    else {
      this.logToStderr(result.message);
      this.exit(1);
    }
  }
}
