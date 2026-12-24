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

/** Bound a stream to its diagnostics: the end, and the start that the end does not reach. */
function streamEnds(output: CapturedOutput): StreamEnds {
  const [start, end, omitted] =
    typeof output === 'string'
      ? [output.slice(0, -EXEC_TAIL_LIMIT), output.slice(-EXEC_TAIL_LIMIT), 0]
      : [output.head, output.tail, output.omittedBytes];
  const head = start.slice(0, EXEC_HEAD_LIMIT);
  const tail = end.slice(-EXEC_TAIL_LIMIT);
  const omittedBytes =
    omitted +
    Buffer.byteLength(start.slice(EXEC_HEAD_LIMIT), 'utf8') +
    Buffer.byteLength(end.slice(0, -EXEC_TAIL_LIMIT), 'utf8');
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
