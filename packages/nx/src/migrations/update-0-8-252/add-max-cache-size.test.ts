import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  type NxJsonConfiguration,
  type Tree,
  readJson,
  readJsonFile,
  updateJson,
} from '@nx/devkit';

import initGenerator from '../../generators/init/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import addMaxCacheSize from './add-max-cache-size.ts';

/** A workspace as today's init writes it. */
async function workspace(): Promise<Tree> {
  const tree = generatorTree();
  await initGenerator(tree);
  return tree;
}

test('a repo that ran init before the cap gets the nx.json that init writes now', async () => {
  const today = await workspace();
  const tree = await workspace();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    delete nxJson.maxCacheSize;
    return nxJson;
  });

  await addMaxCacheSize(tree);

  assert.deepEqual(readJson(tree, 'nx.json'), readJson(today, 'nx.json'));
});

test('a cache cap that is there stays', async () => {
  const tree = await workspace();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    nxJson.maxCacheSize = '5GB';
    return nxJson;
  });
  const before = readJson(tree, 'nx.json');

  await addMaxCacheSize(tree);

  assert.deepEqual(readJson(tree, 'nx.json'), before);
});

test('a repo whose nx.json init did not write gets no change', async () => {
  const tree = generatorTree();
  const before = changes(tree);

  await addMaxCacheSize(tree);

  assert.deepEqual(changes(tree), before);
});

test('a repo with only some of the plugins that init writes gets no change', async () => {
  const tree = await workspace();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => {
    delete nxJson.maxCacheSize;
    assert.ok(nxJson.plugins, 'init writes plugins');
    nxJson.plugins = nxJson.plugins.filter(
      (plugin) =>
        (typeof plugin === 'string' ? plugin : plugin.plugin) !==
        '@zukhruf/nx/test',
    );
    return nxJson;
  });
  const before = readJson(tree, 'nx.json');

  await addMaxCacheSize(tree);

  assert.deepEqual(readJson(tree, 'nx.json'), before);
});

test('migrations.json names the module of the migration, so nx migrate runs it', () => {
  const { generators } = readJsonFile<{
    generators: Record<string, { implementation: string }>;
  }>(join(import.meta.dirname, '../../../migrations.json'));

  assert.equal(
    generators['add-max-cache-size']?.implementation,
    './dist/migrations/update-0-8-252/add-max-cache-size.js',
  );
});
