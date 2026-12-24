import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson } from '@nx/devkit';

import { readManifest } from '../../testing/generated-json.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import initGenerator from './generator.ts';

test('a repository sets the root package.json repository to the git URL', async () => {
  const tree = generatorTree();

  await initGenerator(tree, { repository: 'https://github.com/acme/source' });

  assert.deepEqual(readManifest(tree, 'package.json').repository, {
    type: 'git',
    url: 'https://github.com/acme/source',
  });
});

test('a repository that is there stays as it is', async () => {
  const tree = generatorTree();
  updateJson(tree, 'package.json', (json: object) => ({
    ...json,
    repository: {
      type: 'git',
      url: 'git+https://github.com/acme/monorepo.git',
    },
  }));

  await initGenerator(tree, { repository: 'https://github.com/acme/source' });

  assert.deepEqual(readManifest(tree, 'package.json').repository, {
    type: 'git',
    url: 'git+https://github.com/acme/monorepo.git',
  });
});

test('with no repository, init writes none', async () => {
  const tree = generatorTree();

  await initGenerator(tree);

  assert.equal(readManifest(tree, 'package.json').repository, undefined);
});

test('a second run with the same repository changes nothing', async () => {
  const tree = generatorTree();
  await initGenerator(tree, { repository: 'https://github.com/acme/source' });
  const first = changes(tree);

  await initGenerator(tree, { repository: 'https://github.com/acme/source' });

  assert.deepEqual(changes(tree), first);
});
