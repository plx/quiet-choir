import v8 from '@vitest/coverage-v8';
import type { BaseCoverageProvider, CoverageProvider, CoverageProviderModule } from 'vitest/node';

// Vitest's V8 coverage, except that all copies of a module that workflow loads made count as one
// script (#909). Each load imports the engine again under a new tsx namespace, and V8 reports every
// copy as a script of its own. Vitest converts each script to lines and branches after the last test
// file, one at a time, which took minutes for a file with many loads. The copies have the same text,
// so adding up their counts before the conversion gives the same report.

interface Script {
  url: string;
  /** Vitest's correction of the script's offsets. */
  startOffset: number;
}

/**
 * The URL under which Vitest should add up this script's counts: the same for all copies of a module
 * whose offsets agree. A script without a namespace keeps its URL, because Vite compiled it to
 * different text.
 */
export function sharedUrl({ url, startOffset }: Script): string {
  return url.replace(/([?&]tsx-namespace=)[^&]*/u, `$1shared-${String(startOffset)}`);
}

const provider: CoverageProviderModule = {
  ...v8,
  async getProvider() {
    const coverage = (await v8.getProvider()) as CoverageProvider &
      Pick<BaseCoverageProvider, 'readCoverageFiles'>;
    const read = coverage.readCoverageFiles.bind(coverage);
    coverage.readCoverageFiles = (callbacks) =>
      read<{ result: Script[] }>({
        ...callbacks,
        onFileRead(file) {
          for (const script of file.result) script.url = sharedUrl(script);
          callbacks.onFileRead(file as never);
        },
      });
    return coverage;
  },
};

export default provider;
