#!/usr/bin/env node

import { requireSupportedNode } from './supported-node.js';

requireSupportedNode();
// Loaded only now: a static import would run first, and can fail obscurely on another Node.js.
const { launchCli } = await import('../dist/cli/launch.js');
await launchCli({ dir: import.meta.url });
