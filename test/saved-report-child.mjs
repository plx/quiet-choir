// The engine that a test kills while its agent still runs: `saved-report-child.mjs <scenario>`.
import { runWorkflow } from '../src/index.js';
import { savedReportOptions, savedReportWorkflow } from './saved-report-workflow.js';

const scenario = JSON.parse(process.argv[2]);
await runWorkflow(savedReportWorkflow(scenario), savedReportOptions(scenario));
