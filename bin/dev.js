#!/usr/bin/env node

import { requireSupportedNode } from './supported-node.js';

requireSupportedNode();
const { launchCli } = await import('../src/cli/launch.ts');
await launchCli({ development: true, dir: import.meta.url });
