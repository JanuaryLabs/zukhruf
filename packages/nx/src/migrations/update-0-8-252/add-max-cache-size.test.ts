import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type NxJsonConfiguration, updateJson } from '@nx/devkit';

import { readNxJson } from '../../testing/generated-json.ts';
import { initializedTree } from '../../testing/generator-tree.ts';
import addMaxCacheSize from './add-max-cache-size.ts';

test('a cache cap that is there stays', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.maxCacheSize = '5GB';
    return nxJson;
  });
  const before = readNxJson(tree);

  await addMaxCacheSize(tree);

  assert.deepEqual(readNxJson(tree), before);
});
