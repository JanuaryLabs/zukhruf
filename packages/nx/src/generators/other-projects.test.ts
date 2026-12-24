import assert from 'node:assert/strict';

import { type Tree, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatedFile, generatorTree } from '../testing/generator-tree.ts';
import libraryGenerator from './library/generator.ts';
import nodeAppGenerator from './node-app/generator.ts';
import reactAppGenerator from './react-app/generator.ts';
import uiPackageGenerator from './ui-package/generator.ts';

void test.each(
  [
    {
      name: 'node-app',
      add: (tree: Tree) =>
        nodeAppGenerator(tree, { directory: 'apps/worker', port: 3001 }),
    },
    {
      name: 'react-app',
      add: (tree: Tree) => reactAppGenerator(tree, { directory: 'apps/web' }),
    },
    {
      name: 'ui-package',
      add: (tree: Tree) =>
        uiPackageGenerator(tree, {
          directory: 'packages/ui',
          importPath: '@acme/ui',
        }),
    },
    {
      name: 'library',
      add: (tree: Tree) =>
        libraryGenerator(tree, {
          importPath: '@acme/durations',
          visibility: 'private',
          description: 'Durations as a person reads them.',
        }),
    },
  ],
  ({ name, add }) =>
    test(`in a workspace whose root has a lint target, ${name} keeps the eslint.config.mjs of the other projects`, async () => {
      const tree = generatorTree();
      await nodeAppGenerator(tree, { directory: 'apps/backend' });
      writeJson(tree, 'project.json', {
        name: '@acme/source',
        // As @zukhruf/nx/lint gives it to the root, normalized by Nx.
        targets: {
          lint: {
            executor: 'nx:run-commands',
            options: { command: 'eslint .' },
          },
        },
      });
      const config = generatedFile(tree, 'apps/backend/eslint.config.mjs');

      await add(tree);

      assert.equal(
        generatedFile(tree, 'apps/backend/eslint.config.mjs'),
        config,
      );
      assert.ok(!tree.exists('eslint.base.config.mjs'));
    }),
);
