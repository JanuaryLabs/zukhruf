import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, readJson, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { appPackageVersions } from '../../generators/versions.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import { restoreDefaultPorts } from '../../testing/restore-default-ports.ts';
import moveBackendsToNewestHonoAndEvlog from './move-backends-to-newest-hono-and-evlog.ts';

const manifestPath = 'apps/backend/package.json';

interface Manifest {
  dependencies?: Record<string, string>;
}

async function backendWith(pins: Record<string, string>): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(tree, manifestPath, (manifest: Manifest) => ({
    ...manifest,
    dependencies: { ...manifest.dependencies, ...pins },
  }));
  restoreDefaultPorts(tree);
  return tree;
}

test('a backend at or above the pins of node-app stays, and there is no next step', async () => {
  const tree = await backendWith({ evlog: '2.99.0' });
  const before = changes(tree);

  const { nextSteps } = await moveBackendsToNewestHonoAndEvlog(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});

test('a backend with older pins gets the manifest that node-app writes now, and the next steps name each move and the install', async () => {
  const today = await backendWith({});
  const tree = await backendWith({
    '@hono/node-server': '2.1.11',
    evlog: '2.38.1',
    hono: '5.0.3',
  });

  const { nextSteps } = await moveBackendsToNewestHonoAndEvlog(tree);

  assert.deepEqual(
    readJson<Manifest>(tree, manifestPath),
    readJson<Manifest>(today, manifestPath),
  );
  const prefix = 'move-backends-to-newest-hono-and-evlog:';
  assert.deepEqual(nextSteps, [
    `${prefix} ${manifestPath} @hono/node-server 2.1.11 -> ${appPackageVersions['@hono/node-server']}`,
    `${prefix} ${manifestPath} evlog 2.38.1 -> ${appPackageVersions.evlog}`,
    `${prefix} ${manifestPath} hono 5.0.3 -> ${appPackageVersions.hono}`,
    `${prefix} run npm install; nx migrate reinstalls only when the root package.json changes (#5689)`,
  ]);
});
