import { z } from 'zod';

import { jsonValue } from './json.js';
import type { JsonValue } from './model.js';

/**
 * Zod's own names for `startsWith`, `endsWith` and `includes`. Zod 4.6 writes them as `format` next
 * to the `pattern` that already states the rule. They are not JSON Schema formats, and the encoding
 * is step identity and the schema harnesses send, so they are dropped again.
 */
const zodOnlyFormats: ReadonlySet<unknown> = new Set(['starts_with', 'ends_with', 'includes']);

/** The `override` for every `z.toJSONSchema` call whose result is hashed or sent. @internal */
export function dropZodOnlyFormat({ jsonSchema }: { jsonSchema: { format?: unknown } }): void {
  if (zodOnlyFormats.has(jsonSchema.format)) delete jsonSchema.format;
}

/** Convert a schema while omitting Zod's nonenumerable implementation metadata. @internal */
export function schemaJson(schema: z.ZodType): JsonValue {
  return jsonValue(
    JSON.parse(
      JSON.stringify(z.toJSONSchema(schema, { target: 'draft-7', override: dropZodOnlyFormat })),
    ),
  );
}
