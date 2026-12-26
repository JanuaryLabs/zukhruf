import test from '../../test.json' with { type: 'json' };

// A test file of `node:test`: the plugin finds the project roots by it, and
// `runWords` narrows a run by it.
export const testFile = new RegExp(test.testFile);

const selectionMarker = '--selection=';
const namesTestFile = (word: string) =>
  !word.startsWith('-') && testFile.test(word);

/**
 * The words of a test target, for its runner: the files that the run takes,
 * and every other word in its order. The words that name test files replace
 * the marked selection, as `nx test <project> -- <file>` does with
 * `@nx/jest` and `@nx/vite` (ADR 0004, ADR 0041).
 */
export function runWords(words: readonly string[]) {
  const forwarded = words.filter((word) => !word.startsWith(selectionMarker));
  const selection = words
    .filter((word) => word.startsWith(selectionMarker))
    .map((word) => word.slice(selectionMarker.length));
  const named = forwarded.filter(namesTestFile);
  return {
    others: forwarded.filter((word) => !namesTestFile(word)),
    files: named.length > 0 ? named : selection,
  };
}
