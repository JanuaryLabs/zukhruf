import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson } from '@nx/devkit';

import { readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import initGenerator from './generator.ts';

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
