import { digest } from './json.js';
import type { JsonValue } from './model.js';

/** Component hashes explain drift without persisting prompts or dependencies. */
export type StepIdentity = Readonly<Record<string, string>>;

/** Hash each semantic component independently. @internal */
export function stepIdentity(components: Record<string, JsonValue>): StepIdentity {
  return Object.fromEntries(Object.entries(components).map(([key, value]) => [key, digest(value)]));
}
