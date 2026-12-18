import assert from 'node:assert/strict';

import { readJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import { captureLogs } from '../../testing/logger.ts';
import moveModelCacheToDatabase from './move-model-cache-to-database.ts';

const prefix = 'move-model-cache-to-database:';

test('a SqliteModelCacheStore becomes a ModelCacheStore over a SqliteDatabase, and the apply of its declaration goes', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    dependencies: { '@zukhruf/model-middleware': '^0.8.638' },
  });
  const path = 'libs/cache/src/cache.ts';
  tree.write(
    path,
    `import { embeddingCacheMiddleware } from '@zukhruf/model-middleware';
import { SqliteModelCacheStore } from '@zukhruf/model-middleware/sqlite';
import { open } from '@zukhruf/sqlite-open';

const database = open('cache.sqlite');
SqliteModelCacheStore.declaration('model_cache').apply(database, {
  rows: 'keep',
});
export const middleware = embeddingCacheMiddleware({
  store: new SqliteModelCacheStore({ database, table: 'model_cache' }),
});
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import { embeddingCacheMiddleware, ModelCacheStore } from '@zukhruf/model-middleware';
import { open } from '@zukhruf/sqlite-open';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

const database = open('cache.sqlite');
export const middleware = embeddingCacheMiddleware({
  store: new ModelCacheStore(new SqliteDatabase(database), { table: 'model_cache' }),
});
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:6 drops SqliteModelCacheStore.declaration(…).apply(…): ModelCacheStore provisions its own tables at its first operation`,
      `${prefix} ${path}:10 new SqliteModelCacheStore({ database, table }) becomes new ModelCacheStore(new SqliteDatabase(database), { table })`,
      `${prefix} package.json gets @zukhruf/database ^0.8.638 in dependencies, the range of its @zukhruf/model-middleware; run npm install`,
    ],
  );
  assert.deepEqual(logs.warn, []);
});

test('an awaited SqlServerModelCacheStore.open becomes a ModelCacheStore over a SqlServerDatabase in the schema of its table', async () => {
  const tree = generatorTree();
  const path = 'apps/api/src/cache.ts';
  tree.write(
    path,
    `import { SqlServerModelCacheStore } from '@zukhruf/model-middleware/sqlserver';

import { pool } from './pool.ts';

await SqlServerModelCacheStore.declaration('cache.model_cache').apply(pool, { rows: 'keep' });
export const store = await SqlServerModelCacheStore.open({ queryable: pool, table: 'cache.model_cache' });
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `
import { pool } from './pool.ts';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { ModelCacheStore } from '@zukhruf/model-middleware';

export const store = new ModelCacheStore(new SqlServerDatabase(pool, { schema: 'cache' }), { table: 'model_cache' });
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:5 drops SqlServerModelCacheStore.declaration(…).apply(…): ModelCacheStore provisions its own tables at its first operation`,
      `${prefix} ${path}:6 await SqlServerModelCacheStore.open({ queryable, table: 'cache.model_cache' }) becomes new ModelCacheStore(new SqlServerDatabase(queryable, { schema: 'cache' }), { table: 'model_cache' })`,
    ],
  );
});

const sqlServerStep = `build new ModelCacheStore(new SqlServerDatabase(<its queryable>, { schema: '<the schema of the table>' }), { table: '<the table>' }) of '@zukhruf/model-middleware' and '@zukhruf/database/sqlserver' by hand.`;

void test.each(
  [
    {
      call: `await SqlServerModelCacheStore.open({ queryable: pool, table: 'model_cache' })`,
      warning: `SqlServerModelCacheStore.open(…) names the table 'model_cache', which is not <schema>.<name>: the old store refused it, so it stays; ${sqlServerStep}`,
    },
    {
      call: `await SqlServerModelCacheStore.open({ queryable: pool, table })`,
      warning: `SqlServerModelCacheStore.open(…) takes its table from table, not a string literal, so it stays; ${sqlServerStep}`,
    },
    {
      call: `await SqlServerModelCacheStore.open({ queryable: pool, table: 'cache.model_cache', signal })`,
      warning: `SqlServerModelCacheStore.open(…) passes a signal, which ModelCacheStore takes on each get and set, since its constructor runs no query, so it stays; ${sqlServerStep.replace(' by hand.', ', and pass the signal to each get and set by hand.')}`,
    },
    {
      call: `SqlServerModelCacheStore.open({ queryable: pool, table: 'cache.model_cache' })`,
      warning: `SqlServerModelCacheStore.open(…) is not awaited where it is called, so it stays; put new ModelCacheStore(new SqlServerDatabase(<its queryable>, { schema: '<the schema of the table>' }), { table: '<the table>' }) of '@zukhruf/model-middleware' and '@zukhruf/database/sqlserver' where its promise is awaited by hand.`,
    },
  ],
  ({ call, warning }) =>
    test(`${call} stays and is logged with the step to take by hand`, async () => {
      const tree = generatorTree();
      const path = 'apps/api/src/cache.ts';
      const before = `import { SqlServerModelCacheStore } from '@zukhruf/model-middleware/sqlserver';

export const store = ${call};
`;
      tree.write(path, before);

      const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

      assert.equal(tree.read(path, 'utf8'), before);
      assert.deepEqual(
        logs.warn.map(([message]) => message),
        [`${prefix} ${path}:3 ${warning}`],
      );
    }),
);

test('a MemoryModelCacheStore becomes a ModelCacheStore over an in-memory SqliteDatabase that open of @zukhruf/sqlite-open makes, and its package.json gets @zukhruf/sqlite-open', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    devDependencies: { '@zukhruf/model-middleware': '^0.8.638' },
  });
  const path = 'libs/cache/src/cache.test.ts';
  tree.write(
    path,
    `import { MemoryModelCacheStore, embeddingCacheMiddleware } from '@zukhruf/model-middleware';

const middleware = embeddingCacheMiddleware({ store: new MemoryModelCacheStore() });
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import { embeddingCacheMiddleware, ModelCacheStore } from '@zukhruf/model-middleware';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

const middleware = embeddingCacheMiddleware({ store: new ModelCacheStore(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }) });
`,
  );
  assert.deepEqual(readJson(tree, 'package.json'), {
    name: '@acme/source',
    devDependencies: {
      '@zukhruf/database': '^0.8.638',
      '@zukhruf/model-middleware': '^0.8.638',
      '@zukhruf/sqlite-open': '^0.8.638',
    },
  });
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:3 new MemoryModelCacheStore() becomes new ModelCacheStore(new SqliteDatabase(open(':memory:')), { table: 'model_cache' })`,
      `${prefix} package.json gets @zukhruf/database ^0.8.638 in devDependencies, the range of its @zukhruf/model-middleware; run npm install`,
      `${prefix} package.json gets @zukhruf/sqlite-open ^0.8.638 in devDependencies, the range of its @zukhruf/model-middleware; run npm install`,
    ],
  );
  assert.deepEqual(logs.warn, []);
});

test('a Collection takes a SqliteDatabase, and the applies of its declarations go', async () => {
  const tree = generatorTree();
  const path = 'libs/feed/src/collection.ts';
  tree.write(
    path,
    `import type { DatabaseSync } from 'node:sqlite';

import { Collection } from '@zukhruf/embeddings';

export function collectionOf(database: DatabaseSync, model: Model): Collection {
  Collection.declaration.apply(database, { rows: 'replace' });
  Collection.cacheDeclaration.apply(database, { rows: 'keep' });
  return new Collection({ database, model });
}
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { DatabaseSync } from 'node:sqlite';

import { Collection } from '@zukhruf/embeddings';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export function collectionOf(database: DatabaseSync, model: Model): Collection {
  return new Collection(new SqliteDatabase(database), { model });
}
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:6 drops Collection.declaration.apply(…): Collection provisions its own tables at its first operation`,
      `${prefix} ${path}:7 drops Collection.cacheDeclaration.apply(…): Collection provisions its own tables at its first operation`,
      `${prefix} ${path}:8 new Collection({ database, … }) becomes new Collection(new SqliteDatabase(database), { … })`,
    ],
  );
});

test('an EventDetector takes a SqliteDatabase, the apply and the check of its declaration go, and its package.json gets @zukhruf/database', async () => {
  const tree = generatorTree();
  writeJson(tree, 'libs/news/package.json', {
    name: '@acme/news',
    dependencies: { '@zukhruf/event-detection': '^0.8.640' },
  });
  const path = 'libs/news/src/detector.ts';
  tree.write(
    path,
    `import type { DatabaseSync } from 'node:sqlite';

import { EventDetector, design3152b } from '@zukhruf/event-detection';

export function detectorOf(database: DatabaseSync, vectors: Vectors): EventDetector {
  EventDetector.declaration.apply(database, { rows: 'replace' });
  EventDetector.declaration.check(database);
  return new EventDetector({ database, vectors, design: design3152b });
}
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { DatabaseSync } from 'node:sqlite';

import { EventDetector, design3152b } from '@zukhruf/event-detection';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export function detectorOf(database: DatabaseSync, vectors: Vectors): EventDetector {
  return new EventDetector(new SqliteDatabase(database), { vectors, design: design3152b });
}
`,
  );
  assert.deepEqual(readJson(tree, 'libs/news/package.json'), {
    name: '@acme/news',
    dependencies: {
      '@zukhruf/database': '^0.8.640',
      '@zukhruf/event-detection': '^0.8.640',
    },
  });
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:6 drops EventDetector.declaration.apply(…): EventDetector provisions its own tables at its first operation`,
      `${prefix} ${path}:7 drops EventDetector.declaration.check(…): EventDetector provisions its own tables at its first operation`,
      `${prefix} ${path}:8 new EventDetector({ database, … }) becomes new EventDetector(new SqliteDatabase(database), { … })`,
      `${prefix} libs/news/package.json gets @zukhruf/database ^0.8.640 in dependencies, the range of its @zukhruf/event-detection; run npm install`,
    ],
  );
  assert.deepEqual(logs.warn, []);
});

test('an EventDetector imported under another name keeps that name', async () => {
  const tree = generatorTree();
  const path = 'libs/news/src/detector.ts';
  tree.write(
    path,
    `import { EventDetector as Detector } from '@zukhruf/event-detection';

Detector.declaration.apply(database, { rows: 'replace' });
export const detector = new Detector({ database: open(file), vectors, design });
`,
  );

  await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import { EventDetector as Detector } from '@zukhruf/event-detection';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export const detector = new Detector(new SqliteDatabase(open(file)), { vectors, design });
`,
  );
});

test('an EventDetector whose options are not an object literal, and a declaration a variable holds, stay and are logged', async () => {
  const tree = generatorTree();
  const path = 'libs/news/src/detector.ts';
  const before = `import { EventDetector } from '@zukhruf/event-detection';

const tables = EventDetector.declaration;
export const detector = new EventDetector(options);
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:3 uses EventDetector.declaration, which is gone since EventDetector provisions its own tables at its first operation, so it stays; delete this use by hand.`,
      `${prefix} ${path}:4 new EventDetector(…) takes its database from options this cannot read, so it stays; pass new SqliteDatabase(<the DatabaseSync>) of '@zukhruf/database/sqlite' as the first argument and the other options as the second by hand.`,
    ],
  );
});

test('DecisionService.load takes its database as a SqliteDatabase, and the apply of its declaration goes', async () => {
  const tree = generatorTree();
  const path = 'apps/api/src/decisions.ts';
  tree.write(
    path,
    `import { DecisionService } from '@zukhruf/vector-decisions';

export async function service(cache: DatabaseSync): Promise<DecisionService> {
  DecisionService.declaration.apply(cache, { rows: 'keep' });
  return DecisionService.load({ model, database: cache, directory, registryPath });
}
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import { DecisionService } from '@zukhruf/vector-decisions';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export async function service(cache: DatabaseSync): Promise<DecisionService> {
  return DecisionService.load({ model, database: new SqliteDatabase(cache), directory, registryPath });
}
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:4 drops DecisionService.declaration.apply(…): DecisionService provisions its own tables at its first operation`,
      `${prefix} ${path}:5 DecisionService.load({ database, … }) takes database: new SqliteDatabase(database)`,
    ],
  );
});

test('a DecisionService.load whose database comes from a spread stays and is logged', async () => {
  const tree = generatorTree();
  const path = 'apps/api/src/decisions.ts';
  const before = `import { DecisionService } from '@zukhruf/vector-decisions';

export const service = await DecisionService.load({ ...options, directory });
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:3 DecisionService.load(…) takes options with no database key of their own, so it stays; pass database: new SqliteDatabase(<the DatabaseSync>) of '@zukhruf/database/sqlite' to DecisionService.load by hand.`,
    ],
  );
});

test('a declaration whose apply gives a value, or that a variable holds, stays and is logged', async () => {
  const tree = generatorTree();
  const path = 'libs/feed/src/tables.ts';
  const before = `import { Collection } from '@zukhruf/embeddings';
import { SqliteModelCacheStore } from '@zukhruf/model-middleware/sqlite';

const applied = Collection.declaration.apply(database, { rows: 'replace' });
const cache = SqliteModelCacheStore.declaration('model_cache');
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:4 uses Collection.declaration, which is gone since Collection provisions its own tables at its first operation, so it stays; delete this use by hand.`,
      `${prefix} ${path}:5 uses SqliteModelCacheStore.declaration(…), which is gone since ModelCacheStore provisions its own tables at its first operation, so it stays; delete this use by hand.`,
    ],
  );
});

test('a type-only import of ModelCacheStore stays, and a class that implements it is logged', async () => {
  const tree = generatorTree();
  const path = 'libs/cache/src/redis-store.ts';
  const before = `import type { ModelCacheStore } from '@zukhruf/model-middleware';

export function cached(store: ModelCacheStore): void {}

export class RedisStore implements ModelCacheStore {}
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:5 RedisStore implements ModelCacheStore, which is a class now and no interface, so it stays; keep the cache in a table of a Database of @zukhruf/database by hand: new ModelCacheStore(database, { table }).`,
    ],
  );
});

test('a store that is only named as a type stays imported and is logged', async () => {
  const tree = generatorTree();
  const path = 'libs/cache/src/cache.ts';
  const before = `import type { SqliteModelCacheStore } from '@zukhruf/model-middleware/sqlite';

export function cached(store: SqliteModelCacheStore): void {}
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:3 uses SqliteModelCacheStore, which @zukhruf/model-middleware no longer exports, so it stays; replace it with ModelCacheStore of '@zukhruf/model-middleware' over a Database of @zukhruf/database by hand.`,
    ],
  );
});

test('the nearest package.json that declares model-middleware gets @zukhruf/database, and @zukhruf/sqlite-open for a MemoryModelCacheStore, at its range and in its section', async () => {
  const tree = generatorTree();
  writeJson(tree, 'libs/cache/package.json', {
    name: '@acme/cache',
    dependencies: { '@zukhruf/model-middleware': '^0.8.638', ai: '^7.1.5' },
  });
  writeJson(tree, 'libs/feed/package.json', {
    name: '@acme/feed',
    devDependencies: { '@zukhruf/embeddings': '~0.8.638' },
  });
  tree.write(
    'libs/cache/src/stores/cache.ts',
    `import { MemoryModelCacheStore } from '@zukhruf/model-middleware';

export const store = new MemoryModelCacheStore();
`,
  );
  tree.write(
    'libs/feed/src/collection.test.ts',
    `import { Collection } from '@zukhruf/embeddings';

const collection = new Collection({ database, model });
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.deepEqual(readJson(tree, 'libs/cache/package.json'), {
    name: '@acme/cache',
    dependencies: {
      '@zukhruf/database': '^0.8.638',
      '@zukhruf/model-middleware': '^0.8.638',
      '@zukhruf/sqlite-open': '^0.8.638',
      ai: '^7.1.5',
    },
  });
  assert.deepEqual(readJson(tree, 'libs/feed/package.json'), {
    name: '@acme/feed',
    devDependencies: {
      '@zukhruf/database': '~0.8.638',
      '@zukhruf/embeddings': '~0.8.638',
    },
  });
  assert.deepEqual(
    logs.info
      .map(([message]) => message)
      .filter((message) => message.includes('package.json')),
    [
      `${prefix} libs/cache/package.json gets @zukhruf/database ^0.8.638 in dependencies, the range of its @zukhruf/model-middleware; run npm install`,
      `${prefix} libs/cache/package.json gets @zukhruf/sqlite-open ^0.8.638 in dependencies, the range of its @zukhruf/model-middleware; run npm install`,
      `${prefix} libs/feed/package.json gets @zukhruf/database ~0.8.638 in devDependencies, the range of its @zukhruf/embeddings; run npm install`,
    ],
  );
});

test('a second run changes nothing and logs nothing', async () => {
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
  await captureLogs(() => moveModelCacheToDatabase(tree));
  const once = tree.read(path, 'utf8');
  assert.notEqual(once, before);
  const manifest = tree.read('libs/feed/package.json', 'utf8');

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), once);
  assert.equal(tree.read('libs/feed/package.json', 'utf8'), manifest);
  assert.equal(logs.info.length + logs.warn.length, 0);
});

test('a file that uses none of these stores stays as it is', async () => {
  const tree = generatorTree();
  const path = 'libs/cache/src/budget.ts';
  const before = `import { UsageBudget, budgetMiddleware } from '@zukhruf/model-middleware';
import { Collection as Shelf } from './shelf.ts';

export const shelf = new Shelf({ database, model });
export const middleware = budgetMiddleware({ budget: new UsageBudget(10) });
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.equal(logs.info.length + logs.warn.length, 0);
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

  await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import { ModelCacheStore, type embeddingCacheMiddleware } from '@zukhruf/model-middleware';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

export const store: ModelCacheStore = new ModelCacheStore(new SqliteDatabase(open(':memory:')), { table: 'model_cache' });
`,
  );
});

test('a re-export or a dynamic import of a gone subpath stays and is logged', async () => {
  const tree = generatorTree();
  const path = 'libs/cache/src/index.ts';
  const before = `export { SqliteModelCacheStore } from '@zukhruf/model-middleware/sqlite';
export const later = await import('@zukhruf/model-middleware/sqlserver');
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:1 names '@zukhruf/model-middleware/sqlite', a subpath that @zukhruf/model-middleware no longer has, so it stays; import ModelCacheStore from '@zukhruf/model-middleware' and build it over a Database of @zukhruf/database by hand.`,
      `${prefix} ${path}:2 names '@zukhruf/model-middleware/sqlserver', a subpath that @zukhruf/model-middleware no longer has, so it stays; import ModelCacheStore from '@zukhruf/model-middleware' and build it over a Database of @zukhruf/database by hand.`,
    ],
  );
});

test('a file that imports @zukhruf/database under no package.json that declares these packages is logged', async () => {
  const tree = generatorTree();
  const path = 'tools/seed.ts';
  tree.write(
    path,
    `import { Collection } from '@zukhruf/embeddings';

export const collection = new Collection({ database, model });
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.deepEqual(readJson(tree, 'package.json'), {
    name: '@acme/source',
    dependencies: {},
    devDependencies: {},
  });
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path} imports @zukhruf/database, and no package.json up from it declares @zukhruf/model-middleware, @zukhruf/embeddings, @zukhruf/vector-decisions, @zukhruf/event-detection or @zukhruf/database; add @zukhruf/database to its package.json at the version of @zukhruf/model-middleware it installs by hand.`,
    ],
  );
});

test('a Collection whose options are not an object literal stays and is logged', async () => {
  const tree = generatorTree();
  const path = 'libs/feed/src/collection.ts';
  const before = `import { Collection } from '@zukhruf/embeddings';

export const collection = new Collection(options);
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:3 new Collection(…) takes its database from options this cannot read, so it stays; pass new SqliteDatabase(<the DatabaseSync>) of '@zukhruf/database/sqlite' as the first argument and the other options as the second by hand.`,
    ],
  );
});

test('a type-only import that loses a gone store stays type-only', async () => {
  const tree = generatorTree();
  const path = 'libs/feed/src/collection.ts';
  tree.write(
    path,
    `import type { ModelCacheStore, MemoryModelCacheStore } from '@zukhruf/model-middleware';
import { Collection } from '@zukhruf/embeddings';

export function collectionOf(store: ModelCacheStore): Collection {
  return new Collection({ database, model });
}
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { ModelCacheStore } from '@zukhruf/model-middleware';
import { Collection } from '@zukhruf/embeddings';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export function collectionOf(store: ModelCacheStore): Collection {
  return new Collection(new SqliteDatabase(database), { model });
}
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:5 new Collection({ database, … }) becomes new Collection(new SqliteDatabase(database), { … })`,
    ],
  );
});

test('a MemoryModelCacheStore built with arguments stays and is logged', async () => {
  const tree = generatorTree();
  const path = 'libs/cache/src/cache.ts';
  const before = `import { MemoryModelCacheStore } from '@zukhruf/model-middleware';

export const store = new MemoryModelCacheStore(entries);
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(logs.info, []);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:3 new MemoryModelCacheStore(…) takes arguments, so it stays; build new ModelCacheStore(new SqliteDatabase(open(':memory:')), { table: 'model_cache' }) of '@zukhruf/model-middleware', '@zukhruf/database/sqlite' and '@zukhruf/sqlite-open' by hand.`,
    ],
  );
});

test('a DecisionService.load in a file that imports SqliteDatabase already stays and is logged', async () => {
  const tree = generatorTree();
  const path = 'apps/api/src/decisions.ts';
  const before = `import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { DecisionService } from '@zukhruf/vector-decisions';

const decisions = new SqliteDatabase(open('decisions.sqlite'));
export const service = await DecisionService.load({ database: decisions, model, directory });
`;
  tree.write(path, before);

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(logs.info, []);
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:5 DecisionService.load(…) takes database: decisions in a file that imports SqliteDatabase already, so it may be one, so it stays; if it is a DatabaseSync, pass database: new SqliteDatabase(<the DatabaseSync>) of '@zukhruf/database/sqlite' to DecisionService.load by hand.`,
    ],
  );
});

test('a Collection built inline as the vectors of an EventDetector, and one built alone, take a SqliteDatabase, and the connection that the file wraps twice is logged', async () => {
  const tree = generatorTree();
  writeJson(tree, 'apps/what-is-going-on/package.json', {
    name: '@acme/what-is-going-on',
    dependencies: { '@zukhruf/event-detection': '^0.8.640' },
  });
  const path = 'apps/what-is-going-on/src/reports.ts';
  tree.write(
    path,
    `import { Collection } from '@zukhruf/embeddings';
import { EventDetector } from '@zukhruf/event-detection';

export const detector = new EventDetector({ database, vectors: new Collection({ database, model }), design });
export const archive = new Collection({ database: archiveConnection, model });
`,
  );

  const logs = await captureLogs(() => moveModelCacheToDatabase(tree));
  const once = tree.read(path, 'utf8');
  const again = await captureLogs(() => moveModelCacheToDatabase(tree));

  assert.equal(
    once,
    `import { Collection } from '@zukhruf/embeddings';
import { EventDetector } from '@zukhruf/event-detection';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export const detector = new EventDetector(new SqliteDatabase(database), { vectors: new Collection(new SqliteDatabase(database), { model }), design });
export const archive = new Collection(new SqliteDatabase(archiveConnection), { model });
`,
  );
  assert.deepEqual(
    logs.info.map(([message]) => message),
    [
      `${prefix} ${path}:4 new Collection({ database, … }) becomes new Collection(new SqliteDatabase(database), { … })`,
      `${prefix} ${path}:4 new EventDetector({ database, … }) becomes new EventDetector(new SqliteDatabase(database), { … })`,
      `${prefix} ${path}:5 new Collection({ database, … }) becomes new Collection(new SqliteDatabase(database), { … })`,
      `${prefix} apps/what-is-going-on/package.json gets @zukhruf/database ^0.8.640 in dependencies, the range of its @zukhruf/event-detection; run npm install`,
    ],
  );
  assert.deepEqual(
    logs.warn.map(([message]) => message),
    [
      `${prefix} ${path}:4 wraps database in a SqliteDatabase, which this file does 2 times; one connection takes one SqliteDatabase, so build it once and pass that one to each use by hand.`,
      `${prefix} ${path}:4 wraps database in a SqliteDatabase, which this file does 2 times; one connection takes one SqliteDatabase, so build it once and pass that one to each use by hand.`,
    ],
  );
  assert.equal(tree.read(path, 'utf8'), once);
  assert.equal(again.info.length + again.warn.length, 0);
});

void test.each(
  [
    {
      title:
        'a SqlServerDatabase that the file imports from another module (elt)',
      before: `import { SqlServerDatabase } from '@eltjs/sdk-microsoft-sql-server';
import { SqlServerModelCacheStore } from '@zukhruf/model-middleware/sqlserver';

export const source = new SqlServerDatabase(connection);
export const store = await SqlServerModelCacheStore.open({ queryable: pool, table: 'cache.model_cache' });
`,
      after: `import { SqlServerDatabase } from '@eltjs/sdk-microsoft-sql-server';
import { SqlServerDatabase as ZukhrufSqlServerDatabase } from '@zukhruf/database/sqlserver';
import { ModelCacheStore } from '@zukhruf/model-middleware';

export const source = new SqlServerDatabase(connection);
export const store = new ModelCacheStore(new ZukhrufSqlServerDatabase(pool, { schema: 'cache' }), { table: 'model_cache' });
`,
      aliases: [
        `imports SqlServerDatabase of '@zukhruf/database/sqlserver' as ZukhrufSqlServerDatabase, since the file names SqlServerDatabase already`,
      ],
    },
    {
      title: 'a SqliteDatabase that the file declares itself',
      before: `import { DecisionService } from '@zukhruf/vector-decisions';

class SqliteDatabase {}
export const service = await DecisionService.load({ model, database: cache, directory });
`,
      after: `import { DecisionService } from '@zukhruf/vector-decisions';
import { SqliteDatabase as ZukhrufSqliteDatabase } from '@zukhruf/database/sqlite';

class SqliteDatabase {}
export const service = await DecisionService.load({ model, database: new ZukhrufSqliteDatabase(cache), directory });
`,
      aliases: [
        `imports SqliteDatabase of '@zukhruf/database/sqlite' as ZukhrufSqliteDatabase, since the file names SqliteDatabase already`,
      ],
    },
    {
      title: 'an open of its own',
      before: `import { open } from 'node:fs/promises';
import { MemoryModelCacheStore } from '@zukhruf/model-middleware';

export const file = await open('cache.log');
export const store = new MemoryModelCacheStore();
`,
      after: `import { open } from 'node:fs/promises';
import { ModelCacheStore } from '@zukhruf/model-middleware';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open as zukhrufOpen } from '@zukhruf/sqlite-open';

export const file = await open('cache.log');
export const store = new ModelCacheStore(new SqliteDatabase(zukhrufOpen(':memory:')), { table: 'model_cache' });
`,
      aliases: [
        `imports open of '@zukhruf/sqlite-open' as zukhrufOpen, since the file names open already`,
      ],
    },
    {
      title: 'an open of @zukhruf/sqlite-open under another name',
      before: `import { MemoryModelCacheStore } from '@zukhruf/model-middleware';
import { open as openSqlite } from '@zukhruf/sqlite-open';

export const database = openSqlite('cache.sqlite');
export const store = new MemoryModelCacheStore();
`,
      after: `import { ModelCacheStore } from '@zukhruf/model-middleware';
import { open as openSqlite } from '@zukhruf/sqlite-open';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export const database = openSqlite('cache.sqlite');
export const store = new ModelCacheStore(new SqliteDatabase(openSqlite(':memory:')), { table: 'model_cache' });
`,
      aliases: [],
    },
    {
      title:
        'a SqliteDatabase that the file imports from @zukhruf/database under another name',
      before: `import { SqliteDatabase as Database } from '@zukhruf/database/sqlite';
import { Collection } from '@zukhruf/embeddings';

export const cache = new Database(other);
export const collection = new Collection({ database, model });
`,
      after: `import { SqliteDatabase as Database } from '@zukhruf/database/sqlite';
import { Collection } from '@zukhruf/embeddings';

export const cache = new Database(other);
export const collection = new Collection(new Database(database), { model });
`,
      aliases: [],
    },
  ],
  ({ title, before, after, aliases }) =>
    test(`in a file with ${title}, the new code names the import that cannot clash, and a second run changes nothing`, async () => {
      const tree = generatorTree();
      const path = 'libs/cache/src/cache.ts';
      tree.write(path, before);

      const logs = await captureLogs(() => moveModelCacheToDatabase(tree));
      const once = tree.read(path, 'utf8');
      const again = await captureLogs(() => moveModelCacheToDatabase(tree));

      assert.equal(once, after);
      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(
        logs.info
          .map(([message]) => message)
          .filter((message) => message.startsWith(`${prefix} ${path} `)),
        aliases.map((alias) => `${prefix} ${path} ${alias}`),
      );
      assert.equal(again.info.length + again.warn.length, 0);
    }),
);
