import type { Tree } from '@nx/devkit';

import { addLines } from '../../add-lines.ts';
import { composePath } from '../../compose.ts';

/**
 * What the tests, the type check and a FileSink of @zukhruf/evlog write beside
 * the source. In the build context, each run would make the next image build
 * start again at `COPY . .` (#9894). node-app wrote a FileSink up to 0.8.840, so
 * its log files can still be in .evlog.
 */
export const toolOutput = `**/test-results.xml
**/test-cpu.jsonl
**/.evlog
**/*.tsbuildinfo
`;

export const dockerignore = `.git
.nx
node_modules
**/node_modules
**/dist
**/out-tsc
**/coverage
**/.env
**/.env.*
**/.sdk-it/src
**/.sdk-it/dist
**/.sdk-it/.project-hash
${toolOutput}`;

/**
 * Keeps the logs of the stacks out of Git, and the tests of an app and
 * compose.yml out of the build context, where each run or edit of them would
 * build the image again. A .dockerignore that no generator wrote stays, or
 * stays missing: the lines that it lacks are returned.
 */
export function ignoreTests(tree: Tree, projectRoot: string): string[] {
  if (!addBelow(tree, '.gitignore', ['test-output/'], /^coverage\/$/))
    addLines(tree, '.gitignore', 'test-output/\n');
  const tests = [
    '**/test-output',
    '**/*.test.ts',
    `${projectRoot}/src/testing`,
  ];
  const own = tree.read('.dockerignore', 'utf-8') ?? '';
  const present = new Set(own.split('\n').map((line) => line.trim()));
  if (!present.has('**/.sdk-it/.project-hash'))
    return [...tests, composePath].filter((line) => !present.has(line));
  const compose = [
    '# No image step reads it, and an edit of it would build the image again.',
    composePath,
  ];
  if (
    !present.has(composePath) &&
    !addBelow(tree, '.dockerignore', compose, /^\.git$/)
  )
    addLines(tree, '.dockerignore', composePath);
  addBelow(
    tree,
    '.dockerignore',
    tests,
    /^\*\*\/\.sdk-it\/\.project-hash$|^\*\*\/\*\.test\.ts$|\/src\/testing$/,
  );
  return [];
}

/** Adds the lines that the file does not have below the last one that `anchor` matches. Returns false when none does. */
function addBelow(
  tree: Tree,
  path: string,
  lines: string[],
  anchor: RegExp,
): boolean {
  const own = (tree.read(path, 'utf-8') ?? '').split('\n');
  const present = new Set(own.map((line) => line.trim()));
  const last = own.findLastIndex((line) => anchor.test(line.trim()));
  if (last === -1) return false;
  const missing = lines.filter((line) => !present.has(line));
  if (missing.length > 0)
    tree.write(path, own.toSpliced(last + 1, 0, ...missing).join('\n'));
  return true;
}
