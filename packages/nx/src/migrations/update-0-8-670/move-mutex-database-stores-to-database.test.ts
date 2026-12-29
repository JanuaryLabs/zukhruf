import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Tree, writeJson } from '@nx/devkit';

import { readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import moveMutexDatabaseStoresToDatabase from './move-mutex-database-stores-to-database.ts';

/** A workspace whose root package.json declares @zukhruf/mutex ^0.8.70. */
function mutexTree(): Tree {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    dependencies: { '@zukhruf/mutex': '^0.8.70' },
  });
  return tree;
}

test('a second run changes nothing and gives no next step', async () => {
  const tree = mutexTree();
  const path = 'apps/api/src/locks.ts';
  tree.write(
    path,
    `import { PostgresStore } from '@zukhruf/mutex/postgres';
import { SqlServerStore } from '@zukhruf/mutex/sqlserver';

await PostgresStore.install(queryable);
await SqlServerStore.install(source);
export const postgres = await PostgresStore.open({ connect: () => pool.connect(), schema: 'locks', heartbeatInterval: 5_000, clock: globalThis });
export const sqlServer = await SqlServerStore.open({
  connect: async () => ({ query: async (text, parameters) => [...(await source.query(text, parameters))], on: () => undefined, close: () => undefined }),
  schema: 'locks',
  heartbeatInterval: 10_000,
  clock: globalThis,
});
`,
  );
  const { nextSteps: first } = await moveMutexDatabaseStoresToDatabase(tree);
  const once = tree.read(path, 'utf8');
  assert.equal(first.length, 6);
  const manifest = readManifest(tree, 'package.json');

  const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

  assert.equal(tree.read(path, 'utf8'), once);
  assert.deepEqual(readManifest(tree, 'package.json'), manifest);
  assert.deepEqual(nextSteps, []);
});
