import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  type NxJsonConfiguration,
  type Tree,
  readJson,
  readJsonFile,
  updateJson,
  writeJson,
} from '@nx/devkit';

import {
  changes,
  generatorTree,
  initializedTree,
} from '../../testing/generator-tree.ts';
import addDatasetPlugin from './add-dataset-plugin.ts';

const apps = [
  '@nx/js/tsx',
  { plugin: '@nx/vite/plugin', options: { buildTargetName: 'build' } },
];

/** An init workspace whose nx.json has no dataset plugin, as init wrote it before 0.8.676, with the plugins of two app generators last. */
async function olderTree(): Promise<Tree> {
  const tree = await initializedTree();
  updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => ({
    ...nxJson,
    plugins: [
      ...(nxJson.plugins ?? []).filter(
        (entry) => entry !== '@zukhruf/nx/dataset',
      ),
      ...apps,
    ],
  }));
  return tree;
}

test('a repo that ran init before the dataset plugin gets the nx.json that init writes now, before the plugins that app generators added', async () => {
  const today = await initializedTree();
  updateJson<NxJsonConfiguration>(today, 'nx.json', (nxJson) => ({
    ...nxJson,
    plugins: [...(nxJson.plugins ?? []), ...apps],
  }));
  const tree = await olderTree();

  await addDatasetPlugin(tree);

  assert.deepEqual(readJson(tree, 'nx.json'), readJson(today, 'nx.json'));
});

test('a repo that registers the dataset plugin already keeps its nx.json', async () => {
  const tree = await initializedTree();
  updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => ({
    ...nxJson,
    plugins: [
      '@zukhruf/nx/dataset',
      ...(nxJson.plugins ?? []).filter(
        (entry) => entry !== '@zukhruf/nx/dataset',
      ),
    ],
  }));
  const before = tree.read('nx.json', 'utf8');

  await addDatasetPlugin(tree);

  assert.equal(tree.read('nx.json', 'utf8'), before);
});

test('nx.json gets the plugin right after the plugins of init when an older dokploy left @zukhruf/nx/opentofu last', async () => {
  const init = [
    '@nx/js/typescript',
    '@nx/eslint/plugin',
    '@zukhruf/nx/lint',
    '@zukhruf/nx/format',
    '@zukhruf/nx/test',
  ];
  const others = ['@nx/vite/plugin', '@nx/vitest', '@zukhruf/nx/opentofu'];
  const tree = await olderTree();
  writeJson(tree, 'nx.json', { plugins: [...init, ...others] });

  await addDatasetPlugin(tree);

  assert.deepEqual(readJson<NxJsonConfiguration>(tree, 'nx.json').plugins, [
    ...init,
    '@zukhruf/nx/dataset',
    ...others,
  ]);
});

test('a second run changes nothing', async () => {
  const tree = await olderTree();
  await addDatasetPlugin(tree);
  const once = tree.read('nx.json', 'utf8');

  await addDatasetPlugin(tree);

  assert.equal(tree.read('nx.json', 'utf8'), once);
});

test('a repo whose nx.json init did not write gets no change', async () => {
  const tree = generatorTree();
  const before = changes(tree);

  await addDatasetPlugin(tree);

  assert.deepEqual(changes(tree), before);
});

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['add-dataset-plugin']?.implementation,
    './dist/migrations/update-0-8-676/add-dataset-plugin.js',
  );
});
