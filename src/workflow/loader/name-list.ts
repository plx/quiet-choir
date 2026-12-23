/** Most names one message lists. */
const LISTED_NAMES = 10;

/** Names for one message: the first ten, and how many more there are. @internal */
export function nameList(names: readonly string[]): string {
  const more = names.length - LISTED_NAMES;
  return `${names.slice(0, LISTED_NAMES).join(', ')}${more > 0 ? ` and ${String(more)} more` : ''}`;
}
