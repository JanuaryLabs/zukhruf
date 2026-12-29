import assert from 'node:assert/strict';
import { posix } from 'node:path';

import { type Tree, getProjects, readJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { sourceFiles } from '../../migrations/workspace.ts';
import { readManifest, readTsconfig } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import reactAppGenerator from './generator.ts';

test('a web app alone denies the install script of the fsevents that vite brings', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  // strict-allow-scripts stops npm install on a package with no decision.
  assert.equal(readManifest(tree, 'package.json').allowScripts.fsevents, false);
});

test('Vite reads the condition under which a library exports its source, before its own', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const viteConfig = tree.read('apps/web/vite.config.ts', 'utf-8') ?? '';
  assert.match(
    viteConfig,
    /^import \{ defaultClientConditions, defineConfig \} from 'vite';$/m,
  );
  assert.match(
    viteConfig,
    /^ {4}resolve: \{\n.*\n {6}conditions: \['@acme\/source', \.\.\.defaultClientConditions\],$/m,
  );
});

/** The TypeScript files that no project but the root holds: the root lint reads them (ADR 0035). */
function rootTypeScriptFiles(tree: Tree): string[] {
  const roots = [...getProjects(tree).values()]
    .map(({ root }) => root)
    .filter((root) => root !== '.');
  return sourceFiles(tree).filter(
    (file) =>
      /\.[cm]?tsx?$/.test(file) &&
      !roots.some((root) => file.startsWith(`${root}/`)),
  );
}

/** Whether the tsconfig, or one that it references, lists the file in `files` or `include`. */
function typeChecks(tree: Tree, tsconfig: string, file: string): boolean {
  const { files, include, references } = readJson<{
    files?: string[];
    include?: string[];
    references?: { path: string }[];
  }>(tree, tsconfig);
  const directory = posix.dirname(tsconfig);
  return (
    [...(files ?? []), ...(include ?? [])].some((glob) =>
      posix.matchesGlob(file, posix.join(directory, glob)),
    ) ||
    (references ?? []).some(({ path }) => {
      const target = posix.join(directory, path);
      return typeChecks(
        tree,
        target.endsWith('.json') ? target : `${target}/tsconfig.json`,
        file,
      );
    })
  );
}

test('a tsconfig of the workspace includes each TypeScript file that the root lint reads', async () => {
  const tree = generatorTree();

  await reactAppGenerator(tree, { directory: 'apps/web' });

  const files = rootTypeScriptFiles(tree);
  assert.ok(files.includes('vitest.config.mts'), files.join(', '));
  assert.deepEqual(
    files.filter((file) => !typeChecks(tree, 'tsconfig.json', file)),
    [],
  );
  assert.deepEqual(readTsconfig(tree, 'tsconfig.json').references[0], {
    path: './tsconfig.scripts.json',
  });
});

// @nx/vitest writes no vitest.config.mts beside this file
// (configuration.js configurationGeneratorInternal).
test('a workspace with a root vitest.config.ts gets that file in the root tsconfig.scripts.json', async () => {
  const tree = generatorTree();
  tree.write('vitest.config.ts', 'export default {};\n');

  await reactAppGenerator(tree, { directory: 'apps/web' });

  assert.ok(!tree.exists('vitest.config.mts'));
  assert.deepEqual(readTsconfig(tree, 'tsconfig.scripts.json').include, [
    'vitest.config.ts',
  ]);
});

test('a root tsconfig.scripts.json that excludes vitest.config.mts stays as it is, with a warning', async () => {
  const tree = generatorTree();
  const scripts =
    '{ "include": ["*.mts"], "exclude": ["vitest.config.mts"] }\n';
  tree.write('tsconfig.scripts.json', scripts);

  const { warn } = await captureLogs(() =>
    reactAppGenerator(tree, { directory: 'apps/web' }),
  );

  assert.equal(tree.read('tsconfig.scripts.json', 'utf8'), scripts);
  assert.ok(
    warn
      .flat()
      .some((message) =>
        String(message).includes(
          'the "exclude" of tsconfig.scripts.json names vitest.config.mts',
        ),
      ),
  );
});
