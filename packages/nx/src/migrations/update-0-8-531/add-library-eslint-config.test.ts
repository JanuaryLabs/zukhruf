import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, logger, updateJson } from '@nx/devkit';

import libraryGenerator from '../../generators/library/generator.ts';
import uiPackageGenerator from '../../generators/ui-package/generator.ts';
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

test('a library made before gets the eslint.config.mjs that the library generator writes now', async (t) => {
  const today = generatorTree();
  await libraryGenerator(today, options);
  const tree = await libraryBefore();
  const info = t.mock.method(logger, 'info', () => {});

  addLibraryEslintConfig(tree);

  assert.equal(
    tree.read('packages/signals/eslint.config.mjs', 'utf-8'),
    today.read('packages/signals/eslint.config.mjs', 'utf-8'),
  );
  assert.deepEqual(
    info.mock.calls.map((call) => call.arguments[0]),
    [
      'add-library-eslint-config: packages/signals/eslint.config.mjs spreads modernNodeRecommended of the root config',
    ],
  );
});

test('a library deeper in the tree imports the root config from its own offset', async (t) => {
  const today = generatorTree();
  await libraryGenerator(today, { ...options, directory: 'libs/core/signals' });
  const tree = generatorTree();
  await libraryGenerator(tree, { ...options, directory: 'libs/core/signals' });
  tree.delete('libs/core/signals/eslint.config.mjs');
  t.mock.method(logger, 'info', () => {});

  addLibraryEslintConfig(tree);

  assert.equal(
    tree.read('libs/core/signals/eslint.config.mjs', 'utf-8'),
    today.read('libs/core/signals/eslint.config.mjs', 'utf-8'),
  );
});

test('a project with its own eslint config, of any extension, keeps it', async (t) => {
  const tree = await libraryBefore();
  tree.write('packages/signals/eslint.config.js', 'export default [];\n');
  const before = changes(tree);
  t.mock.method(logger, 'info', () => {});

  addLibraryEslintConfig(tree);

  assert.deepEqual(changes(tree), before);
});

test('browser code gets no Modern Node: a UI package, and a library whose tsconfig names the DOM or JSX', async (t) => {
  const tree = generatorTree();
  await uiPackageGenerator(tree, {
    directory: 'packages/ui',
    importPath: '@acme/ui',
  });
  tree.delete('packages/ui/eslint.config.mjs');
  await libraryGenerator(tree, { ...options, importPath: '@acme/dom' });
  tree.delete('packages/dom/eslint.config.mjs');
  updateJson(tree, 'packages/dom/tsconfig.lib.json', (tsconfig) => ({
    ...tsconfig,
    compilerOptions: { ...tsconfig.compilerOptions, lib: ['ESNext', 'DOM'] },
  }));
  await libraryGenerator(tree, { ...options, importPath: '@acme/jsx' });
  tree.delete('packages/jsx/eslint.config.mjs');
  updateJson(tree, 'packages/jsx/tsconfig.lib.json', (tsconfig) => ({
    ...tsconfig,
    compilerOptions: { ...tsconfig.compilerOptions, jsx: 'react-jsx' },
  }));
  const before = changes(tree);
  t.mock.method(logger, 'info', () => {});

  addLibraryEslintConfig(tree);

  assert.deepEqual(changes(tree), before);
});

test('an application gets no config, because the library generator makes only libraries', async (t) => {
  const tree = await libraryBefore();
  updateJson(tree, 'packages/signals/project.json', (project) => ({
    ...project,
    projectType: 'application',
  }));
  const before = changes(tree);
  t.mock.method(logger, 'info', () => {});

  addLibraryEslintConfig(tree);

  assert.deepEqual(changes(tree), before);
});

test('a root config that exports no modernNodeRecommended writes nothing and logs the step to take by hand', async (t) => {
  const tree = await libraryBefore();
  tree.write('eslint.config.mjs', 'export default [];\n');
  const before = changes(tree);
  const info = t.mock.method(logger, 'info', () => {});

  addLibraryEslintConfig(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(
    info.mock.calls.map((call) => call.arguments[0]),
    [
      'add-library-eslint-config: eslint.config.mjs exports no modernNodeRecommended, so no Node library gets an eslint.config.mjs (packages/signals); export it as init writes it, or give each Node library Modern Node by hand',
    ],
  );
});

test('a second run writes nothing', async (t) => {
  const tree = await libraryBefore();
  const info = t.mock.method(logger, 'info', () => {});
  addLibraryEslintConfig(tree);
  const once = changes(tree);
  const logged = info.mock.callCount();

  addLibraryEslintConfig(tree);

  assert.deepEqual(changes(tree), once);
  assert.equal(info.mock.callCount(), logged);
});

test('a library with no tsconfig.lib.json is no library of the generator and gets nothing', async (t) => {
  const tree = await libraryBefore();
  tree.delete('packages/signals/tsconfig.lib.json');
  const before = changes(tree);
  t.mock.method(logger, 'info', () => {});

  addLibraryEslintConfig(tree);

  assert.deepEqual(changes(tree), before);
});
