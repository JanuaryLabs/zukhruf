import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson } from '@nx/devkit';

import { generatorTree } from '../../../../testing/generator-tree.ts';
import nodeAppGenerator from '../../generator.ts';

test('npm gets the package name of a backend to which Nx gives another name', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(tree, 'apps/backend/package.json', (manifest: { nx: object }) => ({
    ...manifest,
    nx: { ...manifest.nx, name: 'api' },
  }));

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const dockerfile = tree.read('apps/backend/Dockerfile', 'utf-8') ?? '';
  assert.match(dockerfile, / --workspace @acme\/backend$/m);
  assert.match(dockerfile, / --projects api$/m);
});
