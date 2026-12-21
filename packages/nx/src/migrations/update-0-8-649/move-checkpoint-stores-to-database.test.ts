import assert from 'node:assert/strict';

import { type Tree, readJson, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { generatorTree } from '../../testing/generator-tree.ts';
import moveCheckpointToDatabase from './move-checkpoint-stores-to-database.ts';

const prefix = 'move-checkpoint-stores-to-database:';

/** A workspace whose root package.json declares @zukhruf/checkpoint ^0.8.70. */
function checkpointTree(): Tree {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    dependencies: { '@zukhruf/checkpoint': '^0.8.70' },
  });
  return tree;
}

const manifestLine = `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`;

test('a SqliteCheckpointStore becomes a CheckpointStore over a SqliteDatabase, the apply of its declaration goes, and the package.json gets @zukhruf/database', async () => {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    dependencies: { '@zukhruf/checkpoint': '^0.8.70' },
  });
  const path = 'libs/feed/src/feed.ts';
  tree.write(
    path,
    `import { ConsumerGroup } from '@zukhruf/checkpoint';
import { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';
import { open } from '@zukhruf/sqlite-open';

const database = open('feed.sqlite');
SqliteCheckpointStore.declaration.apply(database, { rows: 'keep' });
export const group = new ConsumerGroup('feed', new SqliteCheckpointStore({ database }));
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { ConsumerGroup, CheckpointStore } from '@zukhruf/checkpoint';
import { open } from '@zukhruf/sqlite-open';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

const database = open('feed.sqlite');
export const group = new ConsumerGroup('feed', new CheckpointStore(new SqliteDatabase(database)));
`,
  );
  assert.deepEqual(readJson(tree, 'package.json'), {
    name: '@acme/source',
    dependencies: {
      '@zukhruf/checkpoint': '^0.8.70',
      '@zukhruf/database': '^0.8.70',
    },
  });
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:6 drops SqliteCheckpointStore.declaration.apply(…): CheckpointStore provisions its own tables at its first operation`,
    `${prefix} ${path}:7 new SqliteCheckpointStore({ database }) becomes new CheckpointStore(new SqliteDatabase(database))`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`,
  ]);
});

test('an awaited PostgresCheckpointStore.open becomes a CheckpointStore over a PostgresDatabase in its schema, the awaited apply of its declaration goes, and PostgresWrite as the engine of PartitionContext becomes postgres', async () => {
  const tree = checkpointTree();
  const path = 'apps/proactive/src/run.ts';
  tree.write(
    path,
    `import { ConsumerGroup, type PartitionContext } from '@zukhruf/checkpoint';
import { PostgresCheckpointStore, type PostgresWrite } from '@zukhruf/checkpoint/postgres';

export async function run(pool: Pool, context: PartitionContext<string, PostgresWrite>): Promise<void> {
  await PostgresCheckpointStore.declaration('proactive').apply(pool, { rows: 'keep' });
  const group = new ConsumerGroup('proactive', await PostgresCheckpointStore.open({ queryable: pool, schema: 'proactive' }));
}
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { ConsumerGroup, type PartitionContext, CheckpointStore } from '@zukhruf/checkpoint';
import { PostgresDatabase } from '@zukhruf/database/postgres';

export async function run(pool: Pool, context: PartitionContext<string, 'postgres'>): Promise<void> {
  const group = new ConsumerGroup('proactive', new CheckpointStore(new PostgresDatabase(pool, { schema: 'proactive' })));
}
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:4 PartitionContext<P, PostgresWrite> becomes PartitionContext<P, 'postgres'>`,
    `${prefix} ${path}:5 drops PostgresCheckpointStore.declaration(…).apply(…): CheckpointStore provisions its own tables at its first operation`,
    `${prefix} ${path}:6 await PostgresCheckpointStore.open({ queryable, schema }) becomes new CheckpointStore(new PostgresDatabase(queryable, { schema }))`,
    manifestLine,
  ]);
});

void test.each(
  [
    {
      store: 'PostgresCheckpointStore',
      engine: 'postgres',
      database: 'PostgresDatabase',
      schema: 'public',
    },
    {
      store: 'SqlServerCheckpointStore',
      engine: 'sqlserver',
      database: 'SqlServerDatabase',
      schema: 'dbo',
    },
  ],
  ({ store, engine, database, schema }) =>
    test(`an awaited ${store}.open with no schema becomes a ${database} in schema ${schema}, the default of 0.8.70`, async () => {
      const tree = generatorTree();
      const path = 'apps/api/src/checkpoints.ts';
      tree.write(
        path,
        `import { ${store} } from '@zukhruf/checkpoint/${engine}';

export const store = await ${store}.open({ queryable: pool });
`,
      );

      const { nextSteps } = await moveCheckpointToDatabase(tree);

      assert.equal(
        tree.read(path, 'utf8'),
        `import { CheckpointStore } from '@zukhruf/checkpoint';
import { ${database} } from '@zukhruf/database/${engine}';

export const store = new CheckpointStore(new ${database}(pool, { schema: '${schema}' }));
`,
      );
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:3 await ${store}.open({ queryable }) becomes new CheckpointStore(new ${database}(queryable, { schema: '${schema}' }))`,
        `${prefix} ${path} imports @zukhruf/database, and no package.json up from it declares @zukhruf/checkpoint or @zukhruf/database; add @zukhruf/database to its package.json at the version of @zukhruf/checkpoint it installs by hand.`,
      ]);
    }),
);

test('a MemoryCheckpointStore becomes a CheckpointStore over an in-memory SqliteDatabase that open of @zukhruf/sqlite-open makes, and its package.json gets @zukhruf/sqlite-open', async () => {
  const tree = checkpointTree();
  const path = 'libs/feed/src/feed.test.ts';
  tree.write(
    path,
    `import { ConsumerGroup, MemoryCheckpointStore } from '@zukhruf/checkpoint';

const group = new ConsumerGroup('test', new MemoryCheckpointStore());
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { ConsumerGroup, CheckpointStore } from '@zukhruf/checkpoint';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

const group = new ConsumerGroup('test', new CheckpointStore(new SqliteDatabase(open(':memory:'))));
`,
  );
  assert.deepEqual(readJson(tree, 'package.json'), {
    name: '@acme/source',
    dependencies: {
      '@zukhruf/checkpoint': '^0.8.70',
      '@zukhruf/database': '^0.8.70',
      '@zukhruf/sqlite-open': '^0.8.70',
    },
  });
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:3 new MemoryCheckpointStore() becomes new CheckpointStore(new SqliteDatabase(open(':memory:')))`,
    manifestLine,
    `${prefix} package.json gets @zukhruf/sqlite-open ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`,
  ]);
});

test('a type-only import of the port becomes a value import when the file then builds a CheckpointStore, and CheckpointStore<never> names sqlite', async () => {
  const tree = generatorTree();
  const path = 'libs/feed/src/store.ts';
  tree.write(
    path,
    `import type { CheckpointStore } from '@zukhruf/checkpoint';
import { MemoryCheckpointStore } from '@zukhruf/checkpoint';

export const store: CheckpointStore<never> = new MemoryCheckpointStore();
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { CheckpointStore } from '@zukhruf/checkpoint';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

export const store: CheckpointStore<'sqlite'> = new CheckpointStore(new SqliteDatabase(open(':memory:')));
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:4 CheckpointStore<never> becomes CheckpointStore<'sqlite'>, the engine of the SQLite store in memory that replaces MemoryCheckpointStore`,
    `${prefix} ${path}:4 new MemoryCheckpointStore() becomes new CheckpointStore(new SqliteDatabase(open(':memory:')))`,
    `${prefix} ${path} imports @zukhruf/database, and no package.json up from it declares @zukhruf/checkpoint or @zukhruf/database; add @zukhruf/database to its package.json at the version of @zukhruf/checkpoint it installs by hand.`,
    `${prefix} ${path} imports @zukhruf/sqlite-open, and no package.json up from it declares @zukhruf/checkpoint or @zukhruf/database; add @zukhruf/sqlite-open to its package.json at the version of @zukhruf/checkpoint it installs by hand.`,
  ]);
});

test("a spread of a store's statements in a host's declaration goes, and the apply with rows 'replace' it needs is named in a next step", async () => {
  const tree = generatorTree();
  const path = 'libs/warehouse/src/tables.ts';
  tree.write(
    path,
    `import { PostgresCheckpointStore } from '@zukhruf/checkpoint/postgres';
import { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';

export const warehouse = [
  'CREATE TABLE runs (id INTEGER PRIMARY KEY)',
  ...SqliteCheckpointStore.declaration.statements,
  'CREATE TABLE loads (id INTEGER PRIMARY KEY)',
];
export const cursors = [
  'CREATE SCHEMA proactive',
  ...PostgresCheckpointStore.declaration('proactive').statements,
];
export const tables = [...SqliteCheckpointStore.declaration.statements];
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `
export const warehouse = [
  'CREATE TABLE runs (id INTEGER PRIMARY KEY)',
  'CREATE TABLE loads (id INTEGER PRIMARY KEY)',
];
export const cursors = [
  'CREATE SCHEMA proactive',
];
export const tables = [];
`,
  );
  const step = (declaration: string) =>
    `the declaration that held ...${declaration}.statements no longer declares the checkpoint tables, and an apply with rows 'keep' refuses to drop them while they hold rows; apply it once with rows: 'replace' by hand, which drops the two tables and their checkpoints, so the store makes its own at its first operation and each partition starts with no checkpoint.`;
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:6 drops ...SqliteCheckpointStore.declaration.statements: CheckpointStore provisions its own tables at its first operation`,
    `${prefix} ${path}:6 ${step('SqliteCheckpointStore.declaration')}`,
    `${prefix} ${path}:11 drops ...PostgresCheckpointStore.declaration(…).statements: CheckpointStore provisions its own tables at its first operation`,
    `${prefix} ${path}:11 ${step('PostgresCheckpointStore.declaration(…)')}`,
    `${prefix} ${path}:13 drops ...SqliteCheckpointStore.declaration.statements: CheckpointStore provisions its own tables at its first operation`,
    `${prefix} ${path}:13 ${step('SqliteCheckpointStore.declaration')}`,
  ]);
});

test('a write type as the engine of ConsumerGroup or of new ConsumerGroup becomes the name of its engine', async () => {
  const tree = generatorTree();
  const path = 'libs/feed/src/claim.ts';
  tree.write(
    path,
    `import { ConsumerGroup } from '@zukhruf/checkpoint';
import type { SqliteWrite } from '@zukhruf/checkpoint/sqlite';
import type { SqlServerWrite } from '@zukhruf/checkpoint/sqlserver';

export function feed(group: ConsumerGroup<SqliteWrite>): void {}
export const loads = new ConsumerGroup<SqlServerWrite>('loads', store);
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { ConsumerGroup } from '@zukhruf/checkpoint';

export function feed(group: ConsumerGroup<'sqlite'>): void {}
export const loads = new ConsumerGroup<'sqlserver'>('loads', store);
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:5 ConsumerGroup<SqliteWrite> becomes ConsumerGroup<'sqlite'>`,
    `${prefix} ${path}:6 ConsumerGroup<SqlServerWrite> becomes ConsumerGroup<'sqlserver'>`,
  ]);
});

test("a write type in any other type becomes Write of its engine and its function is named in a next step, and a store's class as a type becomes CheckpointStore of its engine", async () => {
  const tree = generatorTree();
  const path = 'libs/destination/src/destination.ts';
  tree.write(
    path,
    `import { PostgresCheckpointStore, type PostgresWrite } from '@zukhruf/checkpoint/postgres';

export type Stage = { readonly write: PostgresWrite };
export let checkpoints: PostgresCheckpointStore;
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { CheckpointStore, Write } from '@zukhruf/checkpoint';

export type Stage = { readonly write: Write<'postgres'> };
export let checkpoints: CheckpointStore<'postgres'>;
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:3 PostgresWrite becomes Write<'postgres'>`,
    `${prefix} ${path}:3 Write<'postgres'> gets a PostgresDatabase, no longer a PostgresQueryable, so the function it types stays; in its body, read the PostgresQueryable from .queryable by hand.`,
    `${prefix} ${path}:4 the type PostgresCheckpointStore becomes CheckpointStore<'postgres'>`,
  ]);
});

test('a write type in the type of a SQLite function becomes Write<sqlite>, and the read of its DatabaseSync is named in a next step', async () => {
  const tree = generatorTree();
  const path = 'libs/destination/src/writer.ts';
  tree.write(
    path,
    `import { type SqliteWrite } from '@zukhruf/checkpoint/sqlite';

export const write: SqliteWrite = (database) => {
  database.exec('DELETE FROM staged');
  return undefined;
};
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { Write } from '@zukhruf/checkpoint';

export const write: Write<'sqlite'> = (database) => {
  database.exec('DELETE FROM staged');
  return undefined;
};
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:3 SqliteWrite becomes Write<'sqlite'>`,
    `${prefix} ${path}:3 Write<'sqlite'> gets a SqliteDatabase, no longer a DatabaseSync, so the function it types stays; in its body, read the DatabaseSync from .connection by hand.`,
  ]);
});

test("the write of a commit is named in a next step with the database of the file's one engine", async () => {
  const tree = checkpointTree();
  const path = 'apps/api/src/load.ts';
  tree.write(
    path,
    `import { SqlServerCheckpointStore } from '@zukhruf/checkpoint/sqlserver';

export const store = await SqlServerCheckpointStore.open({ queryable: pool, schema: 'elt' });
await context.commit(position, { write: (transaction) => save(transaction) });
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { CheckpointStore } from '@zukhruf/checkpoint';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';

export const store = new CheckpointStore(new SqlServerDatabase(pool, { schema: 'elt' }));
await context.commit(position, { write: (transaction) => save(transaction) });
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:3 await SqlServerCheckpointStore.open({ queryable, schema }) becomes new CheckpointStore(new SqlServerDatabase(queryable, { schema }))`,
    `${prefix} ${path}:4 passes a write, which gets a SqlServerDatabase now, no longer a SqlServerQueryable, so it stays; in its body, read the SqlServerQueryable from .queryable by hand.`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`,
  ]);
});

test('the write of a commit in a file of two engines is named in a next step with each database', async () => {
  const tree = checkpointTree();
  const path = 'apps/api/src/load.ts';
  tree.write(
    path,
    `import { MemoryCheckpointStore } from '@zukhruf/checkpoint';
import { PostgresCheckpointStore } from '@zukhruf/checkpoint/postgres';

export const memory = new MemoryCheckpointStore();
export const store = await PostgresCheckpointStore.open({ queryable: pool, schema: 'elt' });
await context.commit(position, { write });
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:4 new MemoryCheckpointStore() becomes new CheckpointStore(new SqliteDatabase(open(':memory:')))`,
    `${prefix} ${path}:5 await PostgresCheckpointStore.open({ queryable, schema }) becomes new CheckpointStore(new PostgresDatabase(queryable, { schema }))`,
    `${prefix} ${path}:6 passes a write, which gets the database of its store now (a SqliteDatabase, PostgresDatabase or SqlServerDatabase), so it stays; in its body, read the DatabaseSync from .connection or the queryable from .queryable by hand.`,
    `${prefix} ${path} imports open of '@zukhruf/sqlite-open' as zukhrufOpen, since the file names open already`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`,
    `${prefix} package.json gets @zukhruf/sqlite-open ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`,
  ]);
});

test('a type parameter as the engine of ConsumerGroup is named in a next step with the engine of the file', async () => {
  const tree = checkpointTree();
  const path = 'libs/feed/src/feed.ts';
  tree.write(
    path,
    `import type { ConsumerGroup } from '@zukhruf/checkpoint';
import { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';

export function claim<W>(group: ConsumerGroup<W>): void {}
export const store = new SqliteCheckpointStore({ database });
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import type { ConsumerGroup } from '@zukhruf/checkpoint';
import { CheckpointStore } from '@zukhruf/checkpoint';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export function claim<W>(group: ConsumerGroup<W>): void {}
export const store = new CheckpointStore(new SqliteDatabase(database));
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:4 ConsumerGroup<W> names no engine, so it stays; a store is invariant in its engine: name it, as ConsumerGroup<'sqlite'>, or take a type parameter E extends Engine of '@zukhruf/checkpoint' and write ConsumerGroup<E> by hand.`,
    `${prefix} ${path}:5 new SqliteCheckpointStore({ database }) becomes new CheckpointStore(new SqliteDatabase(database))`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`,
  ]);
});

test('a connection that the file already wraps in a SqliteDatabase is named in a next step where the store wraps it again', async () => {
  const tree = checkpointTree();
  const path = 'libs/feed/src/feed.ts';
  tree.write(
    path,
    `import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';
import { ModelCacheStore } from '@zukhruf/model-middleware';

const cache = new ModelCacheStore(new SqliteDatabase(database), { table: 'model_cache' });
const store = new SqliteCheckpointStore({ database });
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { ModelCacheStore } from '@zukhruf/model-middleware';
import { CheckpointStore } from '@zukhruf/checkpoint';

const cache = new ModelCacheStore(new SqliteDatabase(database), { table: 'model_cache' });
const store = new CheckpointStore(new SqliteDatabase(database));
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:6 new SqliteCheckpointStore({ database }) becomes new CheckpointStore(new SqliteDatabase(database))`,
    `${prefix} ${path}:6 wraps database in a SqliteDatabase, which this file does 2 times; one connection takes one SqliteDatabase, so build it once and pass that one to each use by hand.`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`,
  ]);
});

const everyEngine = (shape: (engine: string) => string) =>
  `${shape("'sqlite'")}, ${shape("'postgres'")} or ${shape("'sqlserver'")}`;

void test.each(
  [
    {
      code: `import { PostgresCheckpointStore } from '@zukhruf/checkpoint/postgres';

export const store = await PostgresCheckpointStore.open({ queryable: pool, schema: 'elt', signal });
`,
      warning: `3 PostgresCheckpointStore.open(…) passes a signal, which a CheckpointStore takes on the first operation of its consumer group, since its constructor runs no query, so it stays; build new CheckpointStore(new PostgresDatabase(<its queryable>, { schema: <its schema, 'public' if it named none> })) of '@zukhruf/checkpoint' and '@zukhruf/database/postgres', and pass the signal to that operation by hand.`,
    },
    {
      code: `import { PostgresCheckpointStore } from '@zukhruf/checkpoint/postgres';

export const opening = PostgresCheckpointStore.open({ queryable: pool });
`,
      warning: `3 PostgresCheckpointStore.open(…) is not awaited where it is called, so it stays; put new CheckpointStore(new PostgresDatabase(<its queryable>, { schema: <its schema> })) of '@zukhruf/checkpoint' and '@zukhruf/database/postgres' where its promise is awaited by hand.`,
    },
    {
      code: `import { SqlServerCheckpointStore } from '@zukhruf/checkpoint/sqlserver';

export const store = await SqlServerCheckpointStore.open(options);
`,
      warning: `3 SqlServerCheckpointStore.open(…) takes options other than { queryable, schema }, so it stays; build new CheckpointStore(new SqlServerDatabase(<its queryable>, { schema: <its schema, 'dbo' if it named none> })) of '@zukhruf/checkpoint' and '@zukhruf/database/sqlserver' by hand.`,
    },
    {
      code: `import { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';

export const store = new SqliteCheckpointStore({ database, clock });
`,
      warning: `3 new SqliteCheckpointStore(…) takes options other than { database }, so it stays; build new CheckpointStore(new SqliteDatabase(<its DatabaseSync>)) of '@zukhruf/checkpoint' and '@zukhruf/database/sqlite' by hand.`,
    },
    {
      code: `import { MemoryCheckpointStore } from '@zukhruf/checkpoint';

export const store = new MemoryCheckpointStore(entries);
`,
      warning: `3 new MemoryCheckpointStore(…) takes arguments, so it stays; build new CheckpointStore(new SqliteDatabase(open(':memory:'))) of '@zukhruf/checkpoint', '@zukhruf/database/sqlite' and '@zukhruf/sqlite-open' by hand.`,
    },
    {
      code: `import { PostgresCheckpointStore } from '@zukhruf/checkpoint/postgres';

const tables = PostgresCheckpointStore.declaration('elt');
`,
      warning: `3 uses PostgresCheckpointStore.declaration(…), which is gone since CheckpointStore provisions its own tables at its first operation, so it stays; delete this use by hand.`,
    },
    {
      code: `import type { CheckpointStore } from '@zukhruf/checkpoint';
import type { SqliteWrite } from '@zukhruf/checkpoint/sqlite';

export class RecordingStore implements CheckpointStore<SqliteWrite> {}
`,
      warning: `4 RecordingStore implements CheckpointStore, which is a class now and no port, so it stays; keep the checkpoints in a CheckpointStore over a Database of @zukhruf/database, and read the effect of a commit in the database (SELECT total_changes(), the rows of zukhruf_checkpoint_states, a trigger RAISE(ABORT, …) for a refusal) by hand.`,
    },
    {
      code: `import type { CheckpointStore } from '@zukhruf/checkpoint';

export type ChangeLog = { readonly store: CheckpointStore<unknown> };
`,
      warning: `3 CheckpointStore<unknown> names no engine, so it stays; a store is invariant in its engine: name it, as ${everyEngine((engine) => `CheckpointStore<${engine}>`)}, or take a type parameter E extends Engine of '@zukhruf/checkpoint' and write CheckpointStore<E> by hand.`,
    },
    {
      code: `import type { PartitionContext } from '@zukhruf/checkpoint';

export function each<W>(context: PartitionContext<string, W>): void {}
`,
      warning: `3 PartitionContext<P, W> names no engine, so it stays; a store is invariant in its engine: name it, as ${everyEngine((engine) => `PartitionContext<P, ${engine}>`)}, or take a type parameter E extends Engine of '@zukhruf/checkpoint' and write PartitionContext<P, E> by hand.`,
    },
    {
      code: `export { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';
`,
      warning: `1 names '@zukhruf/checkpoint/sqlite', a subpath that @zukhruf/checkpoint no longer has, so it stays; import CheckpointStore from '@zukhruf/checkpoint' and build it over a Database of @zukhruf/database by hand.`,
    },
    {
      code: `export const later = await import('@zukhruf/checkpoint/postgres');
`,
      warning: `1 names '@zukhruf/checkpoint/postgres', a subpath that @zukhruf/checkpoint no longer has, so it stays; import CheckpointStore from '@zukhruf/checkpoint' and build it over a Database of @zukhruf/database by hand.`,
    },
    {
      code: `import * as sqlite from '@zukhruf/checkpoint/sqlite';
`,
      warning: `1 imports @zukhruf/checkpoint/sqlite as a namespace, a subpath that @zukhruf/checkpoint no longer has, so it stays; import CheckpointStore from '@zukhruf/checkpoint' and build it over a Database of @zukhruf/database by hand.`,
    },
    {
      code: `import { SqlServerCheckpointStore } from '@zukhruf/checkpoint/sqlserver';

export const isServer = (store: unknown) => store instanceof SqlServerCheckpointStore;
`,
      warning: `3 uses SqlServerCheckpointStore, which @zukhruf/checkpoint no longer exports, so it stays; use CheckpointStore of '@zukhruf/checkpoint' over a SqlServerDatabase of '@zukhruf/database/sqlserver' by hand.`,
    },
  ],
  ({ code, warning }) =>
    test(`${warning.slice(2, 90)}… stays, and a next step says what to do by hand`, async () => {
      const tree = generatorTree();
      const path = 'apps/api/src/checkpoints.ts';
      tree.write(path, code);

      const { nextSteps } = await moveCheckpointToDatabase(tree);

      assert.equal(tree.read(path, 'utf8'), code);
      assert.deepEqual(nextSteps, [`${prefix} ${path}:${warning}`]);
    }),
);

test('the nearest package.json that declares @zukhruf/checkpoint gets @zukhruf/database, and @zukhruf/sqlite-open for a MemoryCheckpointStore, at its range and in its section', async () => {
  const tree = generatorTree();
  writeJson(tree, 'libs/feed/package.json', {
    name: '@acme/feed',
    dependencies: { '@zukhruf/checkpoint': '^0.8.70', ai: '^7.1.5' },
  });
  writeJson(tree, 'libs/load/package.json', {
    name: '@acme/load',
    devDependencies: { '@zukhruf/checkpoint': '~0.8.70' },
  });
  tree.write(
    'libs/feed/src/stores/feed.ts',
    `import { MemoryCheckpointStore } from '@zukhruf/checkpoint';

export const store = new MemoryCheckpointStore();
`,
  );
  tree.write(
    'libs/load/src/load.test.ts',
    `import { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';

export const store = new SqliteCheckpointStore({ database });
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.deepEqual(readJson(tree, 'libs/feed/package.json'), {
    name: '@acme/feed',
    dependencies: {
      '@zukhruf/checkpoint': '^0.8.70',
      '@zukhruf/database': '^0.8.70',
      '@zukhruf/sqlite-open': '^0.8.70',
      ai: '^7.1.5',
    },
  });
  assert.deepEqual(readJson(tree, 'libs/load/package.json'), {
    name: '@acme/load',
    devDependencies: {
      '@zukhruf/checkpoint': '~0.8.70',
      '@zukhruf/database': '~0.8.70',
    },
  });
  assert.deepEqual(
    nextSteps.filter((message) => message.includes('package.json')),
    [
      `${prefix} libs/feed/package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`,
      `${prefix} libs/feed/package.json gets @zukhruf/sqlite-open ^0.8.70 in dependencies, the range of its @zukhruf/checkpoint; run npm install`,
      `${prefix} libs/load/package.json gets @zukhruf/database ~0.8.70 in devDependencies, the range of its @zukhruf/checkpoint; run npm install`,
    ],
  );
});

test('a file that imports @zukhruf/database under no package.json that declares @zukhruf/checkpoint is named in a next step', async () => {
  const tree = generatorTree();
  const path = 'tools/seed.ts';
  tree.write(
    path,
    `import { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';

export const store = new SqliteCheckpointStore({ database });
`,
  );

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.deepEqual(readJson(tree, 'package.json'), {
    name: '@acme/source',
    dependencies: {},
    devDependencies: {},
  });
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:3 new SqliteCheckpointStore({ database }) becomes new CheckpointStore(new SqliteDatabase(database))`,
    `${prefix} ${path} imports @zukhruf/database, and no package.json up from it declares @zukhruf/checkpoint or @zukhruf/database; add @zukhruf/database to its package.json at the version of @zukhruf/checkpoint it installs by hand.`,
  ]);
});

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

test('a file of the new API, and a file with its own store of the same name, stay as they are', async () => {
  const tree = generatorTree();
  const current = 'libs/feed/src/feed.ts';
  const currentText = `import { CheckpointStore, ConsumerGroup, type Engine, type PartitionContext } from '@zukhruf/checkpoint';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export const group = new ConsumerGroup('feed', new CheckpointStore(new SqliteDatabase(database)));
export function each<E extends Engine>(context: PartitionContext<string, E>, store: CheckpointStore<'postgres'>): void {}
await context.commit(position, { write: (transaction) => undefined });
`;
  tree.write(current, currentText);
  const own = 'libs/feed/src/own.ts';
  const ownText = `import { MemoryCheckpointStore } from './memory.ts';

export const store = new MemoryCheckpointStore();
`;
  tree.write(own, ownText);

  const { nextSteps } = await moveCheckpointToDatabase(tree);

  assert.equal(tree.read(current, 'utf8'), currentText);
  assert.equal(tree.read(own, 'utf8'), ownText);
  assert.deepEqual(nextSteps, []);
});

void test.each(
  [
    {
      title:
        'a SqlServerDatabase that the file imports from another module (elt)',
      before: `import { SqlServerDatabase } from '@eltjs/sdk-microsoft-sql-server';
import { SqlServerCheckpointStore } from '@zukhruf/checkpoint/sqlserver';

export const source = new SqlServerDatabase(connection);
export const store = await SqlServerCheckpointStore.open({ queryable: pool, schema: 'elt' });
`,
      after: `import { SqlServerDatabase } from '@eltjs/sdk-microsoft-sql-server';
import { CheckpointStore } from '@zukhruf/checkpoint';
import { SqlServerDatabase as ZukhrufSqlServerDatabase } from '@zukhruf/database/sqlserver';

export const source = new SqlServerDatabase(connection);
export const store = new CheckpointStore(new ZukhrufSqlServerDatabase(pool, { schema: 'elt' }));
`,
      aliases: [
        `imports SqlServerDatabase of '@zukhruf/database/sqlserver' as ZukhrufSqlServerDatabase, since the file names SqlServerDatabase already`,
      ],
    },
    {
      title: 'a SqliteDatabase that the file declares itself',
      before: `import { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';

class SqliteDatabase {}
export const store = new SqliteCheckpointStore({ database });
`,
      after: `import { CheckpointStore } from '@zukhruf/checkpoint';
import { SqliteDatabase as ZukhrufSqliteDatabase } from '@zukhruf/database/sqlite';

class SqliteDatabase {}
export const store = new CheckpointStore(new ZukhrufSqliteDatabase(database));
`,
      aliases: [
        `imports SqliteDatabase of '@zukhruf/database/sqlite' as ZukhrufSqliteDatabase, since the file names SqliteDatabase already`,
      ],
    },
    {
      title: 'a SqlServerDatabase whose first alias the file names too',
      before: `import { SqlServerDatabase } from '@eltjs/sdk-microsoft-sql-server';
import { ZukhrufSqlServerDatabase } from './zukhruf.ts';
import { SqlServerCheckpointStore } from '@zukhruf/checkpoint/sqlserver';

export const databases = [SqlServerDatabase, ZukhrufSqlServerDatabase];
export const store = await SqlServerCheckpointStore.open({ queryable: pool });
`,
      after: `import { SqlServerDatabase } from '@eltjs/sdk-microsoft-sql-server';
import { ZukhrufSqlServerDatabase } from './zukhruf.ts';
import { CheckpointStore } from '@zukhruf/checkpoint';
import { SqlServerDatabase as ZukhrufSqlServerDatabase2 } from '@zukhruf/database/sqlserver';

export const databases = [SqlServerDatabase, ZukhrufSqlServerDatabase];
export const store = new CheckpointStore(new ZukhrufSqlServerDatabase2(pool, { schema: 'dbo' }));
`,
      aliases: [
        `imports SqlServerDatabase of '@zukhruf/database/sqlserver' as ZukhrufSqlServerDatabase2, since the file names SqlServerDatabase already`,
      ],
    },
    {
      title: 'a Write type of its own',
      before: `import { ConsumerGroup } from '@zukhruf/checkpoint';
import { type SqliteWrite } from '@zukhruf/checkpoint/sqlite';
import type { Write } from './journal.ts';

export function save(write: SqliteWrite, journal: Write): ConsumerGroup<never> {}
`,
      after: `import { ConsumerGroup, type Write as ZukhrufWrite } from '@zukhruf/checkpoint';
import type { Write } from './journal.ts';

export function save(write: ZukhrufWrite<'sqlite'>, journal: Write): ConsumerGroup<'sqlite'> {}
`,
      aliases: [
        `imports Write of '@zukhruf/checkpoint' as ZukhrufWrite, since the file names Write already`,
      ],
    },
    {
      title:
        'a SqliteDatabase that the file imports from @zukhruf/database under another name',
      before: `import { SqliteDatabase as Database } from '@zukhruf/database/sqlite';
import { SqliteCheckpointStore } from '@zukhruf/checkpoint/sqlite';

export const cache = new Database(other);
export const store = new SqliteCheckpointStore({ database });
`,
      after: `import { SqliteDatabase as Database } from '@zukhruf/database/sqlite';
import { CheckpointStore } from '@zukhruf/checkpoint';

export const cache = new Database(other);
export const store = new CheckpointStore(new Database(database));
`,
      aliases: [],
    },
    {
      title: 'an open of its own',
      before: `import { open } from 'node:fs/promises';
import { MemoryCheckpointStore } from '@zukhruf/checkpoint';

export const file = await open('feed.log');
export const store = new MemoryCheckpointStore();
`,
      after: `import { open } from 'node:fs/promises';
import { CheckpointStore } from '@zukhruf/checkpoint';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open as zukhrufOpen } from '@zukhruf/sqlite-open';

export const file = await open('feed.log');
export const store = new CheckpointStore(new SqliteDatabase(zukhrufOpen(':memory:')));
`,
      aliases: [
        `imports open of '@zukhruf/sqlite-open' as zukhrufOpen, since the file names open already`,
      ],
    },
    {
      title: 'an open of @zukhruf/sqlite-open under another name',
      before: `import { MemoryCheckpointStore } from '@zukhruf/checkpoint';
import { open as openSqlite } from '@zukhruf/sqlite-open';

export const database = openSqlite('feed.sqlite');
export const store = new MemoryCheckpointStore();
`,
      after: `import { CheckpointStore } from '@zukhruf/checkpoint';
import { open as openSqlite } from '@zukhruf/sqlite-open';
import { SqliteDatabase } from '@zukhruf/database/sqlite';

export const database = openSqlite('feed.sqlite');
export const store = new CheckpointStore(new SqliteDatabase(openSqlite(':memory:')));
`,
      aliases: [],
    },
  ],
  ({ title, before, after, aliases }) =>
    test(`in a file with ${title}, the new code names the import that cannot clash, and a second run changes nothing`, async () => {
      const tree = checkpointTree();
      const path = 'libs/feed/src/feed.ts';
      tree.write(path, before);

      const { nextSteps } = await moveCheckpointToDatabase(tree);
      const once = tree.read(path, 'utf8');
      const { nextSteps: again } = await moveCheckpointToDatabase(tree);

      assert.equal(once, after);
      assert.equal(tree.read(path, 'utf8'), after);
      assert.deepEqual(
        nextSteps.filter((message) => message.startsWith(`${prefix} ${path} `)),
        aliases.map((alias) => `${prefix} ${path} ${alias}`),
      );
      assert.deepEqual(again, []);
    }),
);
