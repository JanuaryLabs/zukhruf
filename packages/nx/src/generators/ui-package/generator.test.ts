import assert from 'node:assert/strict';
import { test } from 'node:test';

import { changes, generatorTree } from '../../testing/generator-tree.ts';
import { lintManifests } from '../../testing/lint-manifests.ts';
import uiPackageGenerator from './generator.ts';

const options = { directory: 'packages/ui', importPath: '@acme/ui' };

test('a second run keeps the files of the package', async () => {
  const tree = generatorTree();
  await uiPackageGenerator(tree, options);
  tree.write('packages/ui/src/index.ts', 'export const kept = true;\n');
  const firstRun = changes(tree);

  await uiPackageGenerator(tree, options);

  assert.deepEqual(changes(tree), firstRun);
});

test('what ui-package writes lints clean under @zukhruf/eslint', async () => {
  const tree = generatorTree();

  await uiPackageGenerator(tree, options);

  assert.deepEqual(await lintManifests(tree), []);
});
