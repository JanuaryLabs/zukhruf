import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import libraryGenerator from '../../generators/library/generator.ts';
import uiPackageGenerator from '../../generators/ui-package/generator.ts';
import type { GeneratedTsconfig } from '../../testing/generated-json.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import addLibraryEslintConfig from './add-library-eslint-config.ts';

const options = {
  importPath: '@acme/signals',
  visibility: 'private',
  description: 'Signals of a session.',
} as const;

/** A workspace with the library as the generator wrote it before 0.8.531: no eslint.config.mjs of its own. */
async function libraryBefore(): Promise<Tree> {
  const tree = generatorTree();
  await libraryGenerator(tree, options);
  tree.delete('packages/signals/eslint.config.mjs');
  return tree;
}

test('a library made before gets the eslint.config.mjs that the library generator writes now', async () => {
  const today = generatorTree();
  await libraryGenerator(today, options);
  const tree = await libraryBefore();

  const { nextSteps } = addLibraryEslintConfig(tree);

  assert.equal(
    tree.read('packages/signals/eslint.config.mjs', 'utf-8'),
    today.read('packages/signals/eslint.config.mjs', 'utf-8'),
  );
  assert.deepEqual(nextSteps, [
    'add-library-eslint-config: packages/signals/eslint.config.mjs spreads modernNodeRecommended of the root config',
  ]);
});

test('a project with its own eslint config, of any extension, keeps it', async () => {
  const tree = await libraryBefore();
  tree.write('packages/signals/eslint.config.js', 'export default [];\n');
  const before = changes(tree);

  addLibraryEslintConfig(tree);

  assert.deepEqual(changes(tree), before);
});

test('browser code gets no Modern Node: a UI package, and a library whose tsconfig names the DOM or JSX', async () => {
  const tree = generatorTree();
  await uiPackageGenerator(tree, {
    directory: 'packages/ui',
    importPath: '@acme/ui',
  });
  tree.delete('packages/ui/eslint.config.mjs');
  await libraryGenerator(tree, { ...options, importPath: '@acme/dom' });
  tree.delete('packages/dom/eslint.config.mjs');
  updateJson(
    tree,
    'packages/dom/tsconfig.lib.json',
    (tsconfig: GeneratedTsconfig) => ({
      ...tsconfig,
      compilerOptions: { ...tsconfig.compilerOptions, lib: ['ESNext', 'DOM'] },
    }),
  );
  await libraryGenerator(tree, { ...options, importPath: '@acme/jsx' });
  tree.delete('packages/jsx/eslint.config.mjs');
  updateJson(
    tree,
    'packages/jsx/tsconfig.lib.json',
    (tsconfig: GeneratedTsconfig) => ({
      ...tsconfig,
      compilerOptions: { ...tsconfig.compilerOptions, jsx: 'react-jsx' },
    }),
  );
  const before = changes(tree);

  addLibraryEslintConfig(tree);

  assert.deepEqual(changes(tree), before);
});
