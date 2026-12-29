import assert from 'node:assert/strict';
import { test } from 'node:test';

import { writeJson } from '@nx/devkit';

import { generatorTree } from '../../testing/generator-tree.ts';
import moveModelCacheToDatabase from './move-model-cache-to-database.ts';

test('a second run changes nothing and gives no next step', async () => {
  const tree = generatorTree();
  writeJson(tree, 'libs/feed/package.json', {
    name: '@acme/feed',
    dependencies: {
      '@zukhruf/embeddings': '^0.8.638',
      '@zukhruf/model-middleware': '^0.8.638',
      '@zukhruf/vector-decisions': '^0.8.638',
    },
  });
  const path = 'libs/feed/src/feed.ts';
  tree.write(
    path,
    `import { Collection } from '@zukhruf/embeddings';
import { EventDetector } from '@zukhruf/event-detection';
import { MemoryModelCacheStore } from '@zukhruf/model-middleware';
import { SqlServerModelCacheStore } from '@zukhruf/model-middleware/sqlserver';
import { SqliteModelCacheStore } from '@zukhruf/model-middleware/sqlite';
import { DecisionService } from '@zukhruf/vector-decisions';

Collection.declaration.apply(database, { rows: 'replace' });
export const collection = new Collection({ database, model });
export const memory = new MemoryModelCacheStore();
export const sqlite = new SqliteModelCacheStore({ database, table: 'model_cache' });
export const sqlServer = await SqlServerModelCacheStore.open({ queryable, table: 'dbo.model_cache' });
export const service = await DecisionService.load({ database, model, directory, registryPath });
EventDetector.declaration.apply(database, { rows: 'replace' });
EventDetector.declaration.check(database);
export const detector = new EventDetector({ database, vectors, design });
`,
  );
  const before = tree.read(path, 'utf8');
  await moveModelCacheToDatabase(tree);
  const once = tree.read(path, 'utf8');
  assert.notEqual(once, before);
  const manifest = tree.read('libs/feed/package.json', 'utf8');

  const { nextSteps } = await moveModelCacheToDatabase(tree);

  assert.equal(tree.read(path, 'utf8'), once);
  assert.equal(tree.read('libs/feed/package.json', 'utf8'), manifest);
  assert.deepEqual(nextSteps, []);
});

test('a type-only import of ModelCacheStore becomes a value import when the file then builds one', async () => {
  const tree = generatorTree();
  const path = 'libs/cache/src/cache.ts';
  tree.write(
    path,
    `import type { ModelCacheStore, embeddingCacheMiddleware } from '@zukhruf/model-middleware';
import { MemoryModelCacheStore } from '@zukhruf/model-middleware';

export const store: ModelCacheStore = new MemoryModelCacheStore();
`,
  );

  await moveModelCacheToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { ModelCacheStore, type embeddingCacheMiddleware } from '@zukhruf/model-middleware';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

export const store: ModelCacheStore = new ModelCacheStore(new SqliteDatabase(open(':memory:')), { table: 'model_cache' });
`,
  );
});
