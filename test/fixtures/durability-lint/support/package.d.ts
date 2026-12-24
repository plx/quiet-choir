import type { WorkflowContext } from '../../../../src/index.js';

// Stands in for the declaration file of an installed package.
export declare function timed<T>(body: () => Promise<T>): Promise<T>;
export declare function inScope<T>(
  context: WorkflowContext,
  prefix: string,
  body: () => Promise<T>,
): Promise<T>;
