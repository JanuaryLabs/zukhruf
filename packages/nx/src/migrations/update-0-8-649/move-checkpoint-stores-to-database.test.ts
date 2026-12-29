import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writeJson } from '@nx/devkit';

import { generatorTree } from '../../testing/generator-tree.ts';
import moveCheckpointToDatabase from './move-checkpoint-stores-to-database.ts';

test('a second run changes nothing and gives no next step', async () => {
  const tree = generatorTree();
  writeJson(tree, 'libs/feed/package.json', {
    name: '@acme/feed',
    dependencies: { '@zukhruf/checkpoint': '^0.8.70' },
  });
  const path = 'libs/feed/src/feed.ts';
  tree.write(
    path,
    `import { ConsumerGroup, MemoryCheckpointStore, type PartitionContext } from '@zukhruf/checkpoint';
import { PostgresCheckpointStore, type PostgresWrite } from '@zukhruf/checkpoint/postgres';
import { SqliteCheckpointStore, type SqliteWrite } from '@zukhruf/checkpoint/sqlite';
import { SqlServerCheckpointStore } from '@zukhruf/checkpoint/sqlserver';

SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
await SqlServerCheckpointStore.declaration('elt').apply(pool, { rows: 'keep' });
export const tables = ['CREATE SCHEMA elt', ...PostgresCheckpointStore.declaration('elt').statements];
export const memory = new ConsumerGroup('memory', new MemoryCheckpointStore());
export const sqlite = new SqliteCheckpointStore({ database });
export const postgres = await PostgresCheckpointStore.open({ queryable: pool, schema: 'elt' });
export const sqlServer = await SqlServerCheckpointStore.open({ queryable: pool });
export type Stage = { readonly write: SqliteWrite };
export async function load(context: PartitionContext<string, PostgresWrite>): Promise<void> {
  await context.commit(position, { write: (transaction) => save(transaction) });
}
`,
  );
  const before = tree.read(path, 'utf8');
  await moveCheckpointToDatabase(tree);
  const once = tree.read(path, 'utf8');
  assert.notEqual(once, before);
  const manifest = tree.read('libs/feed/package.json', 'utf8');

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(tree.read(path, 'utf8'), once);
  assert.equal(tree.read('libs/feed/package.json', 'utf8'), manifest);
  assert.deepEqual(nextSteps, []);
});
