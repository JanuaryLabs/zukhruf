import type { Tree } from '@nx/devkit';

import { addLines } from '../../add-lines.ts';
import { composePath } from '../../compose.ts';

/**
 * What the tests and the type check write beside the source. In the build
 * context, each run would make the next image build start again at `COPY . .`
 * (#9894).
 */
export const toolOutput = `**/test-results.xml
**/test-cpu.jsonl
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
${toolOutput}`;

/** What sdk-it writes on this machine: the image generates its own client. */
const clientOutput = [
  '**/.sdk-it/src',
  '**/.sdk-it/dist',
  '**/.sdk-it/.project-hash',
];

const dockerignoreLines = (tree: Tree) =>
  new Set(
    (tree.read('.dockerignore', 'utf-8') ?? '')
      .split('\n')
      .map((line) => line.trim()),
  );

/** Whether a generator wrote the file. Before ADR 0047 each one had the lines of the client, and one from before #9894 can lack the tool output. */
const isGenerated = (lines: Set<string>) =>
  lines.has('**/test-cpu.jsonl') || lines.has('**/.sdk-it/.project-hash');

/** Keeps the generated clients out of the build context. A file that no generator wrote stays: the lines that it lacks are returned. */
export function ignoreClientOutput(tree: Tree): string[] {
  if (!tree.exists('.dockerignore')) tree.write('.dockerignore', dockerignore);
  const lines = dockerignoreLines(tree);
  if (!isGenerated(lines))
    return clientOutput.filter((line) => !lines.has(line));
  if (!addBelow(tree, '.dockerignore', clientOutput, /^\*\*\/\.env\.\*$/))
    addLines(tree, '.dockerignore', clientOutput.join('\n'));
  return [];
}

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
  const present = dockerignoreLines(tree);
  if (!isGenerated(present))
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
  const above =
    /^\*\*\/\.env\.\*$|^\*\*\/\.sdk-it\/\.project-hash$|^\*\*\/\*\.test\.ts$|\/src\/testing$/;
  if (!addBelow(tree, '.dockerignore', tests, above))
    addLines(tree, '.dockerignore', tests.join('\n'));
  return [];
}

/** Adds the lines that the file does not have below the last one that `anchor` matches. Returns false when none does. */
export function addBelow(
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
