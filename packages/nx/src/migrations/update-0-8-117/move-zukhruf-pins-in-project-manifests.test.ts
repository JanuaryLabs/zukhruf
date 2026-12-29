import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import reactAppGenerator from '../../generators/react-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import moveZukhrufPinsInProjectManifests from './move-zukhruf-pins-in-project-manifests.ts';

const rootPath = 'package.json';
const webPath = 'apps/web/package.json';
const backendPath = 'apps/backend/package.json';
const target = '0.8.117';

interface Manifest {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

/**
 * A web and a backend as today's generators write them, with the @zukhruf
 * pins Meddit had after `nx migrate @zukhruf/nx@0.8.116` (#5688): the root on
 * the release nx migrate targeted, each project on the release it was
 * generated or last edited with.
 */
async function migratedWorkspace(): Promise<Tree> {
  const tree = generatorTree();
  await reactAppGenerator(tree, { directory: 'apps/web' });
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(tree, rootPath, (manifest: Manifest) => {
    manifest.devDependencies['@zukhruf/nx'] = target;
    manifest.devDependencies['@zukhruf/testing'] = target;
    return manifest;
  });
  updateJson(tree, webPath, (manifest: Manifest) => {
    manifest.dependencies['@zukhruf/authentication'] = '0.8.61';
    manifest.dependencies['@zukhruf/shadcn'] = '0.8.61';
    manifest.dependencies['@zukhruf/ui'] = '0.8.61';
    return manifest;
  });
  updateJson(tree, backendPath, (manifest: Manifest) => {
    // Meddit's backend had no @zukhruf/evlog, which node-app pins since #6701,
    // and no @zukhruf/shutdown, which it pins since #11692.
    delete manifest.dependencies['@zukhruf/evlog'];
    delete manifest.dependencies['@zukhruf/shutdown'];
    manifest.dependencies['@zukhruf/async'] = '0.8.74';
    manifest.dependencies['@zukhruf/authentication'] = '^0.8.61';
    // It had no other @zukhruf package either: node-app now pins the packages of its test harness.
    manifest.devDependencies = { '@zukhruf/testing': '0.8.96' };
    return manifest;
  });
  return tree;
}

test('a second run writes nothing and gives no next step', async () => {
  const tree = await migratedWorkspace();
  await moveZukhrufPinsInProjectManifests(tree);
  const first = new Map(changes(tree));

  const { nextSteps } = await moveZukhrufPinsInProjectManifests(tree);

  assert.deepEqual(new Map(changes(tree)), first);
  assert.deepEqual(nextSteps, []);
});
