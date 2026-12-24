// The local ledger, a mechanic that quiet-choir/github does not offer, as a versioned step that
// appends a line only once.
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z, type WorkflowContext } from 'quiet-choir';

/** Append `line` to the ledger file unless an identical line is already there. */
export function appendLedger(
  ctx: WorkflowContext,
  id: string,
  input: { readonly file: string; readonly line: string },
): Promise<{ appended: boolean; lines: number }> {
  return ctx.step(id, {
    identity: 'version',
    version: 'epic-ticket.ledger/1',
    input: { ...input },
    schema: z.object({ appended: z.boolean(), lines: z.int() }),
    async run() {
      const lines = existsSync(input.file)
        ? (await readFile(input.file, 'utf8')).split('\n').filter(Boolean)
        : [];
      if (lines.includes(input.line)) return { appended: false, lines: lines.length };
      await mkdir(dirname(input.file), { recursive: true });
      await appendFile(input.file, `${input.line}\n`);
      return { appended: true, lines: lines.length + 1 };
    },
  });
}
