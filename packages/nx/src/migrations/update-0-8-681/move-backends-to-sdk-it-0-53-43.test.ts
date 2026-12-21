import assert from 'node:assert/strict';
import { test } from 'node:test';

import { readJson, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import moveBackendsToSdkIt05343 from './move-backends-to-sdk-it-0-53-43.ts';

const manifestPath = 'apps/backend/package.json';

interface Manifest {
  dependencies?: Record<string, string>;
}

test('a backend that node-app wrote with @sdk-it/hono 0.53.17 gets the manifest node-app writes now, and the next step names the move', async () => {
  const today = generatorTree();
  await nodeAppGenerator(today, { directory: 'apps/backend' });
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(tree, manifestPath, (manifest: Manifest) => ({
    ...manifest,
    dependencies: { ...manifest.dependencies, '@sdk-it/hono': '0.53.17' },
  }));

  const { nextSteps } = await moveBackendsToSdkIt05343(tree);

  assert.deepEqual(
    readJson<Manifest>(tree, manifestPath),
    readJson<Manifest>(today, manifestPath),
  );
  assert.deepEqual(nextSteps, [
    `move-backends-to-sdk-it-0-53-43: ${manifestPath} @sdk-it/hono 0.53.17 -> 0.53.43`,
  ]);
});

test('a backend as node-app writes it today stays, and there is no next step', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const before = changes(tree);

  const { nextSteps } = await moveBackendsToSdkIt05343(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});
