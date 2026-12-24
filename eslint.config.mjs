import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import { builtinModules } from 'node:module';
import tseslint from 'typescript-eslint';

// Import boundaries use two rules, one per layer. `no-restricted-imports` holds the boundary of a
// whole area (src/integrations, src/std, src/workflow) and rejects type imports too;
// `@typescript-eslint/no-restricted-imports` holds the narrower guard of a pure module, which allows
// `import type`. A later entry for the same rule and file replaces the earlier one instead of
// merging with it, so a new guard must not reuse the rule name of one that already covers the file.
// Both rules read static imports and re-exports, never a dynamic import().
// test/import-boundaries.test.ts checks the boundaries and that no entry replaces a guard.
export default defineConfig(
  {
    // Comparison snapshots use their own migration tsconfig and fixture checks.
    ignores: [
      '.quiet-choir/**',
      '.context/**',
      'coverage/**',
      'vitest-reports/**',
      'dist/**',
      'docs/api/**',
      'comparisons/batches/**',
    ],
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
  },
  {
    files: ['**/*.ts'],
    extends: [
      eslint.configs.recommended,
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-exports': [
        'error',
        { fixMixedExportsWithInlineTypeSpecifier: true },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/no-import-type-side-effects': 'error',
    },
  },
  {
    files: ['**/*.{cjs,js,mjs}'],
    extends: [eslint.configs.recommended],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    files: ['comparisons/site/*.js'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: ['src/integrations/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // A regex, because a gitignore group cannot re-include a file below an excluded
              // directory such as ../workflow/.
              regex:
                '^(?:\\./(?!github-model\\.js$|github-epic-model\\.js$|github-wait-model\\.js$|github-write-model\\.js$|github-writes\\.js$)|\\.\\./(?!index\\.js$|workflow/runtime/error-brand\\.js$|workflow/runtime/poll-identity\\.js$|workflow/runtime/poll-clock\\.js$|workflow/runtime/helper-refinements\\.js$|workflow/runtime/decision-protocol\\.js$|workflow/runtime/decision-error\\.js$))',
              message:
                'Integration helpers must use the public quiet-choir entry point, not runtime internals. The exceptions are their own pure ./github-model.js, ./github-epic-model.js, ./github-wait-model.js and ./github-write-model.js, the writes module ./github-writes.js, the error-brand registry (ADR 0028), the poll-identity and poll-clock keys (ADR 0045), the helper-refinements key (ADR 0016), and the pure decision protocol and DecisionError shared with ctx.decide (ADR 0066): cross-instance contracts, not runtime state.',
            },
          ],
        },
      ],
    },
  },
  {
    // quiet-choir/std is built only on the public entry point: its modules import values and types
    // from ../index.js, their own siblings and Node built-ins, never a package (zod included: z
    // comes from the entry point, so std and the workflow share one instance) or runtime internals.
    files: ['src/std/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // An allowlist: rejects every specifier that is not one of the three permitted forms.
              regex: '^(?!\\.\\./index\\.js$|\\./[a-z-]+\\.js$|node:)',
              message:
                'quiet-choir/std must import only the public quiet-choir entry point (../index.js, which also exports z), its sibling modules and node: built-ins, not packages or runtime internals.',
            },
          ],
        },
      ],
    },
  },
  {
    // The reverse boundary: the runtime and the rest of the workflow layer (prompts, packages,
    // loader, typecheck) never import what is built on them, not even a type. Harness declarations,
    // processes and worktrees stay allowed.
    files: ['src/workflow/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // A relative path through a directory with one of these names, however it is spelled
              // (the runtime's own ./commands.js stays allowed), the package subpaths that publish
              // them, or oclif itself.
              regex:
                '^\\.\\.?/(?:.*/)?(?:std|integrations|cli|commands)/|^quiet-choir/(?:std|decision|github)$|^(?:@oclif/|oclif(?:/|$))',
              message:
                'The workflow runtime and loader must not import quiet-choir/std, the integrations, the CLI, its commands or oclif: those layers build on src/workflow. Move the shared code into src/workflow/runtime, or pass it in from the caller.',
            },
          ],
        },
      ],
    },
  },
  {
    // The pure parts of quiet-choir/github: queries, schemas and mappers (ADR 0044) and the wait
    // rules (ADR 0045). Values come only from the public entry point; no I/O, clock or process.
    files: ['src/integrations/github-model.ts', 'src/integrations/github-wait-model.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', ...builtinModules, './**', '../**', '!../index.js'],
              allowTypeImports: true,
              message:
                'The GitHub read and wait models must stay free of I/O: import values only from ../index.js; everything else must be import type.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'The GitHub read and wait models must not read the process.' },
        { name: 'Date', message: 'The GitHub read and wait models must not read the clock.' },
      ],
    },
  },
  {
    // The pure parts of the reconciled GitHub writes (ADR 0046): marker, request builders, schemas
    // and decisions. Values come only from the public entry point and the pure read model.
    files: ['src/integrations/github-write-model.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                ...builtinModules,
                './**',
                '../**',
                '!../index.js',
                '!./github-model.js',
              ],
              allowTypeImports: true,
              message:
                'The GitHub write model must stay free of I/O: import values only from ../index.js and ./github-model.js; everything else must be import type.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'The GitHub write model must not read the process.' },
        { name: 'Date', message: 'The GitHub write model must not read the clock.' },
      ],
    },
  },
  {
    // The pure epic snapshot and next-ticket selector (ADR 0048): query, schema, parsers, mapper
    // and selector. Values come only from the public entry point and the pure read model.
    files: ['src/integrations/github-epic-model.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                ...builtinModules,
                './**',
                '../**',
                '!../index.js',
                '!./github-model.js',
              ],
              allowTypeImports: true,
              message:
                'The GitHub epic model must stay free of I/O: import values only from ../index.js and ./github-model.js; everything else must be import type.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'The GitHub epic model must not read the process.' },
        { name: 'Date', message: 'The GitHub epic model must not read the clock.' },
      ],
    },
  },
  {
    // The shared decision protocol (ADR 0066): constructors, declarations, checks, the wire request
    // and response validation, shared by ctx.decide and quiet-choir/decision. No I/O, clock,
    // process or runner state.
    files: ['src/workflow/runtime/decision-protocol.ts', 'src/workflow/runtime/decision-error.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                ...builtinModules,
                './**',
                '../**',
                '!./configuration-error.js',
                '!./decision-error.js',
                '!./error-brand.js',
                '!./helper-refinements.js',
              ],
              allowTypeImports: true,
              message:
                'The decision protocol must stay free of I/O and runner state: import values only from ./configuration-error.js, ./decision-error.js, ./error-brand.js and ./helper-refinements.js; everything else must be import type.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'The decision protocol must not read the process.' },
        { name: 'Date', message: 'The decision protocol must not read the clock.' },
        { name: 'fetch', message: 'The decision protocol must not perform requests.' },
      ],
    },
  },
  {
    // Pure decision modules: no I/O, clock or store. Values come only from the allowlisted
    // siblings; everything else must be `import type`.
    files: [
      'src/workflow/runtime/access-class.ts',
      'src/workflow/runtime/replay-decision.ts',
      'src/workflow/runtime/recovery-hint.ts',
      'src/workflow/runtime/harness-config-decision.ts',
      'src/workflow/runtime/launch-leftover-decision.ts',
      'src/workflow/runtime/step-sessions.ts',
      'src/workflow/runtime/saved-report.ts',
      'src/workflow/runtime/continue-session.ts',
      'src/workflow/loader/start-readiness.ts',
      'src/workflow/loader/prune-selection.ts',
      'src/workflow/loader/root-selection.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                ...builtinModules,
                './**',
                '../**',
                '!./step-error.js',
                '!./configuration-error.js',
                '!./access-class.js',
                '!./saved-report.js',
                '!./continue-session.js',
              ],
              allowTypeImports: true,
              message:
                'Pure decision modules (access classes, replay decisions, recovery decisions, recovery hints, harness configuration decisions, removal decisions, leftover launch directories, step session limits, saved reports, continued sessions, start readiness, prune selection, project-root selection) must stay free of I/O: import values only from ./step-error.js, ./configuration-error.js, ./access-class.js, ./saved-report.js and ./continue-session.js; everything else must be import type.',
            },
          ],
        },
      ],
    },
  },
  {
    // The ADR 0007 attempt classifier is pure too, but it recognizes a prompt authoring error
    // (ADR 0064) as fatal, so it may also import the PromptError class from ../prompts/error.js,
    // which reads no I/O, clock or store.
    files: ['src/workflow/runtime/attempt-failure.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                ...builtinModules,
                './**',
                '../**',
                '!./step-error.js',
                '!./configuration-error.js',
                // Re-include the directory first: an ignore pattern cannot re-include a file whose
                // parent directory is excluded.
                '!../prompts/',
                '../prompts/*',
                '!../prompts/error.js',
              ],
              allowTypeImports: true,
              message:
                'The ADR 0007 attempt classifier must stay free of I/O: import values only from ./step-error.js, ./configuration-error.js and ../prompts/error.js; everything else must be import type.',
            },
          ],
        },
      ],
    },
  },
  {
    // The removal and recovery decisions are pure too, but their messages embed launcher-correct
    // `workflow` commands, so they may also import values from the argv builders in ./commands.js,
    // which read no I/O, clock or store.
    files: [
      'src/workflow/runtime/removal-decision.ts',
      'src/workflow/runtime/recovery-decision.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                ...builtinModules,
                './**',
                '../**',
                '!./step-error.js',
                '!./configuration-error.js',
                '!./commands.js',
              ],
              allowTypeImports: true,
              message:
                'The removal and recovery decisions must stay free of I/O: import values only from ./step-error.js, ./configuration-error.js and ./commands.js; everything else must be import type.',
            },
          ],
        },
      ],
    },
  },
  {
    // Worktree policy validation and capture planning: pure, so both table-test without Git, and
    // the policy validator stays free of the run store that workflow type checks must not load. So do
    // the hooks and the order of the configuration layers, which the runtime and the CLI share.
    files: [
      'src/workflow/runtime/worktree-policy.ts',
      'src/workflow/runtime/worktree-capture.ts',
      'src/workflow/runtime/hooks-model.ts',
      'src/workflow/runtime/configuration-layers.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', ...builtinModules, './**', '../**', '!./hooks-model.js'],
              allowTypeImports: true,
              message:
                'Worktree policy, capture, hook and configuration layer helpers must stay free of I/O and the run store: import values only from ./hooks-model.js; everything else must be import type.',
            },
          ],
        },
      ],
    },
  },
  {
    // The per-call-only agent keys: a literal tuple in the authoring model's Node-free closure,
    // read by the public type, `bind` and rosters alike, so it has no runtime dependency at all.
    files: ['src/workflow/runtime/per-call-keys.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '.',
              allowTypeImports: true,
              message:
                'The per-call-only keys must stay a dependency-free leaf of the authoring model: use import type only, for packages too.',
            },
          ],
        },
      ],
    },
  },
  {
    // The bounded step error text carried on step.failed and step.settled events: pure, so the
    // record follower can share it with the runner.
    files: ['src/workflow/runtime/step-event-error.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', ...builtinModules, './**', '../**'],
              allowTypeImports: true,
              message:
                'The step event error helper must stay free of I/O and the run store: use import type only.',
            },
          ],
        },
      ],
    },
  },
  {
    // Rate-limit windows: the stored shape, its validation and its formatting, shared by the stream
    // handler, the inspection summary and the text views.
    files: ['src/workflow/runtime/rate-limit.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', ...builtinModules, './**', '../**'],
              allowTypeImports: true,
              message:
                'The rate-limit helpers must stay free of I/O and the run store: use import type only.',
            },
          ],
        },
      ],
    },
  },
  {
    // The pending row selection: a pure function of listed rows and recorded launches.
    files: ['src/workflow/loader/pending-listing.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', ...builtinModules, './**', '../**', '!./next-commands.js'],
              allowTypeImports: true,
              message:
                'The pending row selection must stay free of I/O: import values only from ./next-commands.js; everything else must be import type.',
            },
          ],
        },
      ],
    },
  },
  {
    // The event line formatter and the record follower's derivation: no I/O, clock or store, so
    // `--events` and `workflow events` share one pure line shape. The pure rate-limit module
    // supplies the window gate's suspension message, which the runtime's notification also uses, and
    // the pure step-event-error module bounds the step error text the runner also puts on events.
    // failure-kind.ts supplies the recorded error kinds and the retryable flag, and the pure
    // decision-summary module the compact summary of a completed decision step.
    files: ['src/workflow/loader/event-line.ts', 'src/workflow/loader/event-follow.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', ...builtinModules],
              allowTypeImports: true,
              message:
                'Event line modules must stay free of I/O: import values only from ./event-line.js, ./failure-kind.js and the pure ../runtime/rate-limit.js, ../runtime/step-event-error.js and ../runtime/decision-summary.js; everything else must be import type.',
            },
            {
              // A regex, because a gitignore group cannot re-include a file below ../runtime/.
              regex:
                '^(?:\\./(?!(?:event-line|failure-kind)\\.js$)|\\.\\./(?!runtime/(?:rate-limit|step-event-error|decision-summary)\\.js$))',
              allowTypeImports: true,
              message:
                'Event line modules must stay free of I/O: import values only from ./event-line.js, ./failure-kind.js and the pure ../runtime/rate-limit.js, ../runtime/step-event-error.js and ../runtime/decision-summary.js; everything else must be import type.',
            },
          ],
        },
      ],
    },
  },
  {
    // The decision step summary is shared by inspect, the live event sink and the follower: a pure
    // function of the record, so it imports no value at all.
    files: ['src/workflow/runtime/decision-summary.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', ...builtinModules, './**', '../**'],
              allowTypeImports: true,
              message:
                'The decision step summary must stay a pure function of the record: every import must be import type.',
            },
          ],
        },
      ],
    },
  },
  {
    // The failure kind helpers read stored kinds and compute `retryable`; the event line modules
    // import them, so they stay free of I/O. Only the pure transient-set lookup is a value import.
    files: ['src/workflow/loader/failure-kind.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', ...builtinModules],
              allowTypeImports: true,
              message:
                'The failure kind helpers must stay free of I/O: import values only from ../runtime/step-error.js; everything else must be import type.',
            },
            {
              // A regex, because a gitignore group cannot re-include a file below ../runtime/.
              regex: '^(?:\\./|\\.\\./(?!runtime/step-error\\.js$))',
              allowTypeImports: true,
              message:
                'The failure kind helpers must stay free of I/O: import values only from ../runtime/step-error.js; everything else must be import type.',
            },
          ],
        },
      ],
    },
  },
  {
    // The durability lint (ADR 0041): a pure function of a compiler program. It may import the
    // TypeScript compiler API; everything else must be `import type`.
    files: ['src/workflow/typecheck/durability-lint.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*', ...builtinModules, './**', '../**'],
              allowTypeImports: true,
              message:
                'The durability lint must stay free of I/O: import values only from typescript; everything else must be import type.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'The durability lint must not read the process.' },
        { name: 'Date', message: 'The durability lint must not read the clock.' },
      ],
    },
  },
  prettier,
);
