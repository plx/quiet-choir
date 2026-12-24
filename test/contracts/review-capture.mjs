// What a saved review capture keeps of Codex's session files: test/contracts/codex-review.mjs takes
// them from a scripted model, scripts/review-captures.mjs from a real one.

/** Only what the adapter reads: the rest of a session file is Codex's own prompts and this machine. */
export function readableSession(text) {
  const kept = [];
  for (const line of text.split('\n').filter(Boolean)) {
    const { type, payload } = JSON.parse(line);
    if (type === 'session_meta') {
      const { session_id, id, parent_thread_id, cli_version, source } = payload;
      kept.push({ type, payload: { session_id, id, parent_thread_id, cli_version, source } });
    } else if (payload?.type === 'token_count')
      kept.push({ type, payload: { type: 'token_count', info: payload.info } });
    else if (payload?.item?.type === 'ExitedReviewMode') kept.push({ type, payload });
  }
  return kept.map((line) => JSON.stringify(line)).join('\n') + '\n';
}

/** Number the UUIDs, so that the two session files still name each other. */
export function numberedIds() {
  const ids = new Map();
  return (id) => {
    if (!ids.has(id)) ids.set(id, ids.size + 1);
    return `00000000-0000-4000-8000-${String(ids.get(id)).padStart(12, '0')}`;
  };
}

/** A UUID, as Codex names its threads. */
export const uuid = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu;
