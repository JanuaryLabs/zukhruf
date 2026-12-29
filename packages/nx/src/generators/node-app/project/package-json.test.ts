import assert from 'node:assert/strict';
import { test } from 'node:test';

import { updateJson } from '@nx/devkit';

import { readManifest } from '../../../testing/generated-json.ts';
import { generatorTree } from '../../../testing/generator-tree.ts';
import prismaGenerator from '../../prisma/generator.ts';
import nodeAppGenerator from '../generator.ts';

test('node-app run again on a backend that prisma wired keeps the ^up of its serve and its portless target', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await prismaGenerator(tree, {
    directory: 'packages/db',
    backend: 'apps/backend',
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { serve, portless } = readManifest(tree, 'apps/backend/package.json').nx
    .targets;
  assert.deepEqual(serve, {
    command: 'docker compose up --build --watch backend',
    dependsOn: ['pull-base-image', '...', '^up'],
  });
  assert.deepEqual(portless, {
    command: 'portless compose up --build --watch backend',
    dependsOn: ['pull-base-image', '...', '^up'],
  });
});

test('node-app run again keeps a serve that a person moved to this machine, and gives it no portless target', async () => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  const path = 'apps/backend/package.json';
  const serve = { command: 'node src/server.ts' };
  updateJson(tree, path, (manifest: { nx: { targets: object } }) => {
    Object.assign(manifest.nx.targets, { serve });
    Reflect.deleteProperty(manifest.nx.targets, 'portless');
    return manifest;
  });

  await nodeAppGenerator(tree, { directory: 'apps/backend' });

  const { targets } = readManifest(tree, path).nx;
  assert.deepEqual(targets.serve, serve);
  assert.equal(targets.portless, undefined);
});
