import type { HarnessInvocation, HarnessResponse } from '../../src/index.js';

/**
 * The reply of an in-process agent that stands in for the built-in adapters (`kind: 'cli'`). When
 * the call wants its answer as a report, as a typed call does by default, `text` is reported if it
 * is JSON. It is the last message too, which is the answer of every other call.
 */
export async function reply(
  text: string,
  { report }: Pick<HarnessInvocation, 'report'>,
): Promise<HarnessResponse> {
  if (report) {
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch {
      // An agent that only writes a message hands in nothing.
    }
    if (answer !== undefined) await report.submit(answer);
  }
  return {
    text,
    sessionId: null,
    usage: { inputTokens: null, outputTokens: null, costUsd: null },
  };
}
