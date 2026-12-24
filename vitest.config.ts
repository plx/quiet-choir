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
    // Node loads the coverage provider itself. `--merge-reports` restores every module that Vitest
    // transformed in the shards without its code, so there the provider would have no exports.
    server: { deps: { external: [/\/test\/setup\/coverage-provider\.ts$/u] } },
    coverage: {
      exclude: ['src/**/*.d.ts'],
      include: ['src/**/*.ts'],
      // V8 coverage that also counts what tsx compiled (CONTRIBUTING.md, "Coverage of loaded workflows").
      provider: 'custom',
      customProviderModule: 'test/setup/coverage-provider.ts',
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
