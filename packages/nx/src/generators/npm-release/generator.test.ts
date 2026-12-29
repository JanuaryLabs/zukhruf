import assert from 'node:assert/strict';

import { type NxJsonConfiguration, updateJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { changes, initializedTree } from '../../testing/generator-tree.ts';
import npmReleaseGenerator from './generator.ts';

test('.github/workflows/release.yml that is there stays', async () => {
  const tree = await initializedTree();
  tree.write('.github/workflows/release.yml', 'name: Mine\n');

  await npmReleaseGenerator(tree);

  assert.equal(
    tree.read('.github/workflows/release.yml', 'utf-8'),
    'name: Mine\n',
  );
});

test('a second run changes nothing', async () => {
  const tree = await initializedTree();
  await npmReleaseGenerator(tree);
  const firstRun = changes(tree);

  await npmReleaseGenerator(tree);

  assert.deepEqual(changes(tree), firstRun);
});

test('a release key in nx.json stops the generator, naming the key', async () => {
  const tree = await initializedTree();
  updateJson(tree, 'nx.json', (nxJson: NxJsonConfiguration) => ({
    ...nxJson,
    release: { projects: ['*'] },
  }));

  await assert.rejects(
    npmReleaseGenerator(tree),
    /nx\.json has a "release" key/,
  );
});
