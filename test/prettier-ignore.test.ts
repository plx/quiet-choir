import { getFileInfo } from 'prettier';
import { describe, expect, it } from 'vitest';

// Rendered template text is step identity (ADR 0064), so Prettier must never rewrite a template.
// docs/packages.md gives other repositories the same pattern.
describe('.prettierignore', () => {
  it.for([
    'packages/new.quiet-choir/prompts/Review.md',
    'anywhere/deep/new.quiet-choir/prompts/_fragments/Rules.md',
    'new.quiet-choir/prompts/Review.md',
  ])('keeps Prettier off the package template %s', async (file) => {
    expect(await getFileInfo(file, { ignorePath: '.prettierignore' })).toMatchObject({
      ignored: true,
    });
  });

  it.for([
    'packages/new.quiet-choir/README.md',
    'packages/new.quiet-choir/prompts.ts',
    'docs/prompts/Review.md',
  ])('still formats %s', async (file) => {
    expect(await getFileInfo(file, { ignorePath: '.prettierignore' })).toMatchObject({
      ignored: false,
    });
  });
});
