import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, readJson, writeJson } from '@nx/devkit';

import nodeAppGenerator from '../../generators/node-app/generator.ts';
import { changes, generatorTree } from '../../testing/generator-tree.ts';
import serveBackendsOnNode from './serve-backends-on-node.ts';

const serverPath = 'apps/backend/src/server.ts';

async function today(): Promise<Tree> {
  const tree = generatorTree();
  await nodeAppGenerator(tree, { directory: 'apps/backend' });
  return tree;
}

/** A workspace as node-app wrote it before #9834: a tsx header, @nx/js/tsx and the root tsx. */
async function servedByTsx(): Promise<Tree> {
  const tree = await today();
  const server = tree.read(serverPath, 'utf-8') ?? '';
  tree.write(
    serverPath,
    server.replace('#!/usr/bin/env node\n', '#!/usr/bin/env tsx\n'),
  );
  const nxJson = readJson(tree, 'nx.json');
  writeJson(tree, 'nx.json', {
    ...nxJson,
    plugins: nxJson.plugins.map((entry: unknown) =>
      entry === '@nx/js/node' ? '@nx/js/tsx' : entry,
    ),
  });
  const manifest = readJson(tree, 'package.json');
  writeJson(tree, 'package.json', {
    ...manifest,
    devDependencies: { ...manifest.devDependencies, tsx: '4.23.16' },
  });
  return tree;
}

test('a backend that tsx served gets the server.ts, nx.json and root package.json that node-app writes now', async () => {
  const expected = await today();
  const tree = await servedByTsx();

  const { nextSteps } = await serveBackendsOnNode(tree);

  assert.equal(
    tree.read(serverPath, 'utf-8'),
    expected.read(serverPath, 'utf-8'),
  );
  assert.equal(
    tree.read('nx.json', 'utf-8'),
    expected.read('nx.json', 'utf-8'),
  );
  assert.equal(
    tree.read('package.json', 'utf-8'),
    expected.read('package.json', 'utf-8'),
  );
  assert.deepEqual(nextSteps, [
    `serve-backends-on-node: ${serverPath} serves on node`,
  ]);
});

test('a backend with src/instrumentation.ts imports it before the server', async () => {
  const tree = await servedByTsx();
  tree.write('apps/backend/src/instrumentation.ts', 'export {};\n');

  await serveBackendsOnNode(tree);

  assert.match(
    tree.read(serverPath, 'utf-8') ?? '',
    /^#!\/usr\/bin\/env -S node --import \.\/src\/instrumentation\.ts\n\/\/ @nx-target-name: serve\n/,
  );
});

test('a second run, and a run on what node-app writes now, change nothing', async () => {
  const tree = await servedByTsx();
  await serveBackendsOnNode(tree);
  const migrated = changes(tree);
  const fresh = await today();
  const freshBefore = changes(fresh);

  const { nextSteps: again } = await serveBackendsOnNode(tree);
  const { nextSteps: onFresh } = await serveBackendsOnNode(fresh);

  assert.deepEqual(changes(tree), migrated);
  assert.deepEqual(changes(fresh), freshBefore);
  assert.deepEqual([...again, ...onFresh], []);
});

test('a script that still runs tsx keeps @nx/js/tsx and the root tsx, named in a next step with its line', async () => {
  const tree = await servedByTsx();
  tree.write(
    'apps/backend/scripts/seed.ts',
    '#!/usr/bin/env tsx\nexport {};\n',
  );

  const { nextSteps } = await serveBackendsOnNode(tree);

  assert.ok(readJson(tree, 'nx.json').plugins.includes('@nx/js/tsx'));
  assert.ok(readJson(tree, 'nx.json').plugins.includes('@nx/js/node'));
  assert.equal(readJson(tree, 'package.json').devDependencies.tsx, '4.23.16');
  assert.deepEqual(nextSteps, [
    `serve-backends-on-node: ${serverPath} serves on node`,
    'serve-backends-on-node: apps/backend/scripts/seed.ts:1 runs tsx, so @nx/js/tsx and the root tsx stay; move it to node and run this migration again.',
  ]);
});

test('a target command that runs tsx keeps the root tsx, named in a next step', async () => {
  const tree = await servedByTsx();
  const manifest = readJson(tree, 'apps/backend/package.json');
  writeJson(tree, 'apps/backend/package.json', {
    ...manifest,
    nx: {
      ...manifest.nx,
      targets: {
        ...manifest.nx.targets,
        seed: { command: 'npx tsx scripts/seed.ts' },
      },
    },
  });

  const { nextSteps } = await serveBackendsOnNode(tree);

  assert.equal(readJson(tree, 'package.json').devDependencies.tsx, '4.23.16');
  assert.deepEqual(nextSteps.slice(1), [
    'serve-backends-on-node: apps/backend/package.json runs tsx, so @nx/js/tsx and the root tsx stay; move it to node and run this migration again.',
  ]);
});

test('a tsx header with arguments stays, named in a next step', async () => {
  const tree = await servedByTsx();
  const server = tree.read(serverPath, 'utf-8') ?? '';
  const changed = server.replace(
    '#!/usr/bin/env tsx\n',
    '#!/usr/bin/env -S tsx --tsconfig tsconfig.app.json\n',
  );
  tree.write(serverPath, changed);

  const { nextSteps } = await serveBackendsOnNode(tree);

  assert.equal(tree.read(serverPath, 'utf-8'), changed);
  assert.deepEqual(nextSteps, [
    `serve-backends-on-node: ${serverPath}:1 runs tsx with the arguments --tsconfig tsconfig.app.json, which node may not take, so it stays; serve it on node by hand, as node-app writes server.ts now.`,
    `serve-backends-on-node: ${serverPath}:1 runs tsx, so @nx/js/tsx and the root tsx stay; move it to node and run this migration again.`,
  ]);
});

test('a workspace with no backend of node-app changes nothing', async () => {
  const tree = generatorTree();
  writeJson(tree, 'nx.json', { plugins: ['@nx/js/tsx'] });
  tree.write('tools/run.ts', '#!/usr/bin/env tsx\nexport {};\n');
  const before = changes(tree);

  const { nextSteps } = await serveBackendsOnNode(tree);

  assert.deepEqual(changes(tree), before);
  assert.deepEqual(nextSteps, []);
});
