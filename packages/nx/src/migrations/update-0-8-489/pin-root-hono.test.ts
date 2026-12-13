import '../../testing/temporary-workspace-root.ts';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, logger, readJson, updateJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import pinRootHono from './pin-root-hono.ts';

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** The root package.json with no hono, as node-app wrote it before #7272. */
function dropRootHono(tree: Tree): void {
  updateJson(tree, 'package.json', (manifest: Manifest) => {
    delete manifest.devDependencies?.['hono'];
    return manifest;
  });
}

/** Pins `version` of hono in the dependencies of the project at `path`. */
function pinHono(tree: Tree, path: string, version: string): void {
  updateJson(tree, path, (manifest: Manifest) => ({
    ...manifest,
    dependencies: { ...manifest.dependencies, hono: version },
  }));
}

test('a root with no hono gets the exact pin of the backend, as node-app writes it now', async (t) => {
  const today = generatorTree();
  await nodeAppGenerator(today, { directory: 'apps/backend' });
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  dropRootHono(tree);
  t.mock.method(logger, 'info', () => {});

  pinRootHono(tree);

  assert.deepEqual(
    readJson<Manifest>(tree, 'package.json'),
    readJson<Manifest>(today, 'package.json'),
  );
});

test('a root that declares hono keeps its version', async (t) => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  updateJson(tree, 'package.json', (manifest: Manifest) => {
    manifest.devDependencies = { ...manifest.devDependencies, hono: '4.13.0' };
    return manifest;
  });
  const before = changes(tree);
  const info = t.mock.method(logger, 'info', () => {});

  pinRootHono(tree);

  assert.deepEqual(changes(tree), before);
  assert.equal(info.mock.callCount(), 0);
});

test('a repo where no project pins hono stays as it is', (t) => {
  const tree = generatorTree();
  tree.write(
    'libs/util/package.json',
    JSON.stringify({ name: '@acme/util', dependencies: { zod: '4.0.0' } }),
  );
  const before = changes(tree);
  const info = t.mock.method(logger, 'info', () => {});

  pinRootHono(tree);

  assert.deepEqual(changes(tree), before);
  assert.equal(info.mock.callCount(), 0);
});

test('a hono range in a project is no pin, and the root stays as it is', async (t) => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  dropRootHono(tree);
  pinHono(tree, 'apps/backend/package.json', '^4.13.20');
  const before = changes(tree);
  t.mock.method(logger, 'info', () => {});

  pinRootHono(tree);

  assert.deepEqual(changes(tree), before);
});

test('projects that pin different versions of hono leave the root as it is, and the log names each pin', async (t) => {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  await nodeAppGenerator(tree, { directory: 'apps/admin' });
  dropRootHono(tree);
  pinHono(tree, 'apps/admin/package.json', '4.13.19');
  const backend = readJson<Manifest>(tree, 'apps/backend/package.json')
    .dependencies?.['hono'];
  const before = changes(tree);
  const info = t.mock.method(logger, 'info', () => {});

  pinRootHono(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(
    info.mock.calls.map((call) => call.arguments[0]),
    [
      `pin-root-hono: the projects pin different versions of hono, ${backend} (apps/backend/package.json), 4.13.19 (apps/admin/package.json); give them one version and add it to the root devDependencies, so npm installs one copy (#7272)`,
    ],
  );
});
