import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type NxJsonConfiguration, type Tree, updateJson } from '@nx/devkit';

import { initializedTree } from '../../testing/generator-tree.ts';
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

test('a second run changes nothing', async () => {
  const tree = await olderTree();
  await addDatasetPlugin(tree);
  const once = tree.read('nx.json', 'utf8');

  await addDatasetPlugin(tree);

  assert.equal(tree.read('nx.json', 'utf8'), once);
});
