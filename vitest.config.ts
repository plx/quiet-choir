import { defineConfig } from 'vitest/config';

import { DurationSequencer } from './test/setup/duration-sequencer.js';

export default defineConfig({
  test: {
    clearMocks: true,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    restoreMocks: true,
    globalSetup: ['test/setup/state-guard.ts'],
    setupFiles: ['test/setup/storage-sync.ts'],
    sequence: { sequencer: DurationSequencer },
    coverage: {
      exclude: ['src/**/*.d.ts'],
      include: ['src/**/*.ts'],
      provider: 'v8',
      reporter: ['text', 'json-summary', 'lcov'],
      reportOnFailure: true,
      thresholds: {
        branches: 85,
        functions: 90,
        lines: 90,
        statements: 90,
      },
    },
  },
});
