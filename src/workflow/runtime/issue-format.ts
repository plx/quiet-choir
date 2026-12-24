/**
 * Structural view of one Zod issue, so the issues of another zod copy format the same way. Key and
 * element issues nest their causes under `issues`; a union lists each option's issues in `errors`.
 * @internal
 */
export interface IssueLike {
  readonly path: readonly PropertyKey[];
  readonly message: string;
  readonly issues?: readonly IssueLike[];
  readonly errors?: readonly (readonly IssueLike[])[];
}

function line(path: readonly PropertyKey[], message: string): string {
  const text = path.map(String).join('.');
  return text === '' ? message : `${text}: ${message}`;
}

/**
 * One `path: message` line per broken rule, such as `items.0.id: T9 should be numbered T1`; an issue
 * of the whole value is its bare message. Key and element issues are replaced by their nested causes
 * under the parent's path, and a union failure stays one line that lists each option's issues.
 * Unlike `z.prettifyError`, which prints only top-level issues, no nested message is dropped.
 * @internal
 */
export function issueLines(
  issues: readonly IssueLike[],
  prefix: readonly PropertyKey[] = [],
): string[] {
  return issues.flatMap((issue) => {
    const path = [...prefix, ...issue.path];
    if (issue.issues !== undefined && issue.issues.length > 0)
      return issueLines(issue.issues, path);
    // No `\s*\n\s*`: a message can quote an agent's text, and long white space makes that quadratic.
    const message = issue.message
      .split('\n')
      .map((part) => part.trim())
      .filter((part) => part !== '')
      .join(' ');
    if (issue.errors === undefined || issue.errors.length === 0) return [line(path, message)];
    const options = issue.errors.map(
      (option, index) => `option ${String(index + 1)}: ${issueLines(option, path).join(', ')}`,
    );
    return [line(path, `${message} (${options.join('; ')})`)];
  });
}
