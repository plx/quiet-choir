// The engine that a test kills while its agent still runs:
// `continued-session-child.mjs <scenario> [resume]`.
import { runWorkflow } from '../src/index.js';
import { continuedOptions, continuedWorkflow } from './continued-session-workflow.js';

const scenario = JSON.parse(process.argv[2]);
await runWorkflow(continuedWorkflow(scenario), {
  ...continuedOptions(scenario),
  ...(process.argv[3] === 'resume' ? { resume: true, killOrphans: true } : {}),
});
