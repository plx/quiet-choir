import type { CapturedOutput, ExecDiagnostics, ExecResult } from './exec-model.js';

/** Whether a command's result has everything it printed, so that both streams are plain text. @internal */
export function isCompleteResult(result: ExecResult): result is ExecResult<string> {
  return (
    !result.truncated && typeof result.stdout === 'string' && typeof result.stderr === 'string'
  );
}

/** How many UTF-8 bytes of a stream were kept. @internal */
export function retainedBytes(output: CapturedOutput): number {
  return typeof output === 'string'
    ? Buffer.byteLength(output, 'utf8')
    : Buffer.byteLength(output.head, 'utf8') + Buffer.byteLength(output.tail, 'utf8');
}

/** Characters of the end of each output stream that an `ExecError` and its recorded diagnostics keep. @internal */
export const EXEC_TAIL_LIMIT = 1024;

/** Most characters of the start of a stream kept beside its tail, when the tail misses it. @internal */
export const EXEC_HEAD_LIMIT = 1024;

/** The ends of a stream that diagnostics keep, and how many bytes are missing between them. */
interface StreamEnds {
  readonly head?: string;
  readonly tail: string;
  readonly omittedBytes?: number;
}

/** Whether a cut at `index` would leave half of a character, a low surrogate, after it. */
function splitsCharacter(text: string, index: number): boolean {
  return (text.charCodeAt(index) & 0xfc00) === 0xdc00;
}

/**
 * Bound a stream to its diagnostics: the end, and the start that the end does not reach. A character
 * that a cut would split is left out of that end.
 */
function streamEnds(output: CapturedOutput): StreamEnds {
  const complete = typeof output === 'string';
  const end = complete ? output : output.tail;
  let from = Math.max(0, end.length - EXEC_TAIL_LIMIT);
  if (splitsCharacter(end, from)) from += 1;
  const tail = end.slice(from);
  const start = complete ? end.slice(0, from) : output.head;
  let to = Math.min(start.length, EXEC_HEAD_LIMIT);
  if (splitsCharacter(start, to)) to -= 1;
  const head = start.slice(0, to);
  const omittedBytes =
    Buffer.byteLength(start.slice(to), 'utf8') +
    (complete ? 0 : output.omittedBytes + Buffer.byteLength(end.slice(0, from), 'utf8'));
  return {
    ...(head === '' ? {} : { head }),
    tail,
    ...(omittedBytes === 0 ? {} : { omittedBytes }),
  };
}

/** The stream fields of an `ExecError`'s diagnostics. @internal */
export function outputDiagnostics(
  result: Pick<ExecResult, 'stdout' | 'stderr'> | undefined,
): Pick<
  ExecDiagnostics,
  | 'stdoutHead'
  | 'stdoutTail'
  | 'stdoutOmittedBytes'
  | 'stderrHead'
  | 'stderrTail'
  | 'stderrOmittedBytes'
> {
  const stdout = streamEnds(result?.stdout ?? '');
  const stderr = streamEnds(result?.stderr ?? '');
  return {
    ...(stdout.head === undefined ? {} : { stdoutHead: stdout.head }),
    stdoutTail: stdout.tail,
    ...(stdout.omittedBytes === undefined ? {} : { stdoutOmittedBytes: stdout.omittedBytes }),
    ...(stderr.head === undefined ? {} : { stderrHead: stderr.head }),
    stderrTail: stderr.tail,
    ...(stderr.omittedBytes === undefined ? {} : { stderrOmittedBytes: stderr.omittedBytes }),
  };
}
