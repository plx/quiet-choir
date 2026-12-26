import { z } from 'zod';

import { ConfigurationError } from './configuration-error.js';
import { jsonValue } from './json.js';
import type { JsonValue } from './model.js';
import { roughSample } from './synthesize.js';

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

/**
 * Refuse a schema with an asynchronous refinement before an agent works for an answer that nobody
 * could check. Zod shows it only while it checks a value, so it gets a made-up one with the right
 * types: it runs a refinement also beside a broken pattern, format or length. What this value does
 * not reach, such as a later branch of a union, is let through, and the attempt fails after the
 * work. @internal
 */
export function assertSynchronous(schema: z.ZodType, json: JsonValue): void {
  let result: unknown;
  try {
    // As `safeParseAsync` runs it. `safeParse` throws and drops the promise, whose rejection would
    // then end the process.
    result = schema._zod.run({ value: roughSample(json), issues: [] }, { async: true });
  } catch {
    // No value can be made up, or a refinement cannot take it.
  }
  if (!(result instanceof Promise)) return;
  result.catch(() => undefined);
  throw new ConfigurationError(
    'A refinement of the schema is asynchronous, so nobody could check the answer. Make it synchronous, or check the value in a step after the call.',
  );
}
