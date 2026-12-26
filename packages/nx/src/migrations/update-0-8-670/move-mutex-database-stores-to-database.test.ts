import assert from 'node:assert/strict';

import { type Tree, writeJson } from '@nx/devkit';

import { test } from '@zukhruf/parameterized-test';

import { readManifest } from '../../testing/generated-json.ts';
import { generatorTree } from '../../testing/generator-tree.ts';
import moveMutexDatabaseStoresToDatabase from './move-mutex-database-stores-to-database.ts';

const prefix = 'move-mutex-database-stores-to-database:';

/** A workspace whose root package.json declares @zukhruf/mutex ^0.8.70. */
function mutexTree(): Tree {
  const tree = generatorTree();
  writeJson(tree, 'package.json', {
    name: '@acme/source',
    dependencies: { '@zukhruf/mutex': '^0.8.70' },
  });
  return tree;
}

void test.each(
  [
    {
      store: 'PostgresStore',
      engine: 'postgres',
      objects: 'sequence',
      call: "PostgresStore.install(queryable, { schema: 'locks' })",
    },
    {
      store: 'SqlServerStore',
      engine: 'sqlserver',
      objects: 'lease table and sequence',
      call: 'SqlServerStore.install(this.#dataSource)',
    },
  ],
  ({ store, engine, objects, call }) =>
    test(`a statement of await ${store}.install goes, with the import that nothing else reads, and no package.json changes`, async () => {
      const tree = mutexTree();
      const path = 'apps/api/src/setup.ts';
      tree.write(
        path,
        `import { ${store} } from '@zukhruf/mutex/${engine}';
import pg from 'pg';

try {
  await declaration.apply(queryable, { rows: 'keep' });
  await ${call};
} finally {
  await pool.end();
}
`,
      );

      const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

      assert.equal(
        tree.read(path, 'utf8'),
        `import pg from 'pg';

try {
  await declaration.apply(queryable, { rows: 'keep' });
} finally {
  await pool.end();
}
`,
      );
      assert.deepEqual(readManifest(tree, 'package.json'), {
        name: '@acme/source',
        dependencies: { '@zukhruf/mutex': '^0.8.70' },
      });
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:6 drops ${store}.install(…): new ${store} provisions its ${objects} at its first acquire, tryAcquire or isHeld`,
      ]);
    }),
);

void test.each(
  [
    {
      title: 'is the body of an if',
      code: `if (fresh) await PostgresStore.install(queryable);`,
      what: 'PostgresStore.install(…) is the body of an if, a loop or a label',
      step: 'delete it, since new PostgresStore provisions its sequence at its first acquire, tryAcquire or isHeld',
    },
    {
      title: 'takes an argument that runs a call',
      code: `await PostgresStore.install(connectQueryable());`,
      what: 'PostgresStore.install(…) takes an argument that runs a call or an await',
      step: 'delete the install, since new PostgresStore provisions its sequence at its first acquire, tryAcquire or isHeld, and keep what the argument does',
    },
    {
      title: 'is not a statement of its own',
      code: `const installed = PostgresStore.install(queryable);`,
      what: 'PostgresStore.install(…) is not a statement of its own',
      step: 'delete the call, since new PostgresStore provisions its sequence at its first acquire, tryAcquire or isHeld',
    },
    {
      title: 'is read but not called',
      code: `const install = PostgresStore.install;`,
      what: 'reads PostgresStore.install, which @zukhruf/mutex no longer has',
      step: 'drop it, since new PostgresStore provisions its sequence at its first acquire, tryAcquire or isHeld',
    },
  ],
  ({ title, code, what, step }) =>
    test(`an install that ${title} stays, named in a next step with its line and the step by hand`, async () => {
      const tree = mutexTree();
      const path = 'apps/api/src/setup.ts';
      const before = `import { PostgresStore } from '@zukhruf/mutex/postgres';

${code}
`;
      tree.write(path, before);

      const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

      assert.equal(tree.read(path, 'utf8'), before);
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:3 ${what}, so it stays; ${step} by hand.`,
      ]);
    }),
);

test('an awaited PostgresStore.open over () => pool.connect() becomes new PostgresStore over a PostgresDatabase of a NodePostgresQueryable of the pool, keeps the comment of an option, and the package.json gets @zukhruf/database and @zukhruf/sql at the range of @zukhruf/mutex', async () => {
  const tree = mutexTree();
  const path = 'libs/accounts/src/account-store.ts';
  tree.write(
    path,
    `import { Mutex } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import type { Pool } from 'pg';

export async function open(pool: Pool, schema: string): Promise<Mutex> {
  const locks = await PostgresStore.open({
    connect: () => pool.connect(),
    schema,
    // A holder whose session ended learns it within 5 s.
    heartbeatInterval: 5_000,
    clock: globalThis,
  });
  return new Mutex(locks);
}
`,
  );

  const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { Mutex } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import type { Pool } from 'pg';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

export async function open(pool: Pool, schema: string): Promise<Mutex> {
  const locks = new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(pool), { schema }), { // A holder whose session ended learns it within 5 s.
    heartbeatInterval: 5_000, clock: globalThis });
  return new Mutex(locks);
}
`,
  );
  assert.deepEqual(readManifest(tree, 'package.json'), {
    name: '@acme/source',
    dependencies: {
      '@zukhruf/database': '^0.8.70',
      '@zukhruf/mutex': '^0.8.70',
      '@zukhruf/sql': '^0.8.70',
    },
  });
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:6 await PostgresStore.open({ connect: () => pool.connect(), … }) becomes new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(pool), { schema }), { … })`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/mutex; run npm install`,
    `${prefix} package.json gets @zukhruf/sql ^0.8.70 in dependencies, the range of its @zukhruf/mutex; run npm install`,
  ]);
});

void test.each(
  [
    {
      store: 'PostgresStore',
      engine: 'postgres',
      database: 'PostgresDatabase',
      schema: 'public',
      connect: 'async () => this.pool.connect()',
      options: 'heartbeatInterval: 5_000, clock',
      source: 'new NodePostgresQueryable(this.pool)',
      shown: '() => this.pool.connect()',
      imports: `import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';`,
      added: ['@zukhruf/database', '@zukhruf/sql'],
    },
    {
      store: 'SqlServerStore',
      engine: 'sqlserver',
      database: 'SqlServerDatabase',
      schema: 'dbo',
      connect: `async () => ({
      query: async (text, parameters) => [...(await source.query(text, parameters))],
      on: () => {},
      close: () => void 0,
    })`,
      options: 'heartbeatInterval: 10_000, leaseDuration: 60_000, clock',
      source: 'source',
      shown: '<the adapter over source>',
      imports: `import { SqlServerDatabase } from '@zukhruf/database/sqlserver';`,
      added: ['@zukhruf/database'],
    },
  ],
  ({
    store,
    engine,
    database,
    schema,
    connect,
    options,
    source,
    shown,
    imports,
    added,
  }) =>
    test(`an awaited ${store}.open with no schema becomes a ${database} in schema ${schema}, the default of 0.8.70, and keeps each option the constructor takes`, async () => {
      const tree = mutexTree();
      const path = 'apps/api/src/locks.ts';
      tree.write(
        path,
        `import { ${store} } from '@zukhruf/mutex/${engine}';

export const store = await ${store}.open({
    connect: ${connect},
    ${options},
  });
`,
      );

      const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

      assert.equal(
        tree.read(path, 'utf8'),
        `import { ${store} } from '@zukhruf/mutex/${engine}';
${imports}

export const store = new ${store}(new ${database}(${source}, { schema: '${schema}' }), { ${options} });
`,
      );
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:3 await ${store}.open({ connect: ${shown}, … }) becomes new ${store}(new ${database}(${source}, { schema: '${schema}' }), { … })`,
        ...added.map(
          (dependency) =>
            `${prefix} package.json gets ${dependency} ^0.8.70 in dependencies, the range of its @zukhruf/mutex; run npm install`,
        ),
      ]);
    }),
);

test('a PostgresStore.open in an awaited Promise.all of a function that pMemoize takes becomes the constructor in place, and the lazy wrapper is named in a next step', async () => {
  const tree = mutexTree();
  const path = 'packages/eve/src/channel/deepagents-channel.ts';
  tree.write(
    path,
    `import { Mutex } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import pMemoize from 'p-memoize';

function host(options: DeepagentsChannelOptions) {
  const opened = pMemoize(async () => {
    const [mirror, store] = await Promise.all([
      options.mirror(),
      PostgresStore.open({
        connect: () => options.pool.connect(),
        schema: options.schema ?? 'public',
        heartbeatInterval: 5_000,
        clock: globalThis,
      }),
    ]);
    return { mirror, mutex: new Mutex(store) };
  });
  return opened;
}
`,
  );

  const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { Mutex } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import pMemoize from 'p-memoize';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

function host(options: DeepagentsChannelOptions) {
  const opened = pMemoize(async () => {
    const [mirror, store] = await Promise.all([
      options.mirror(),
      new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(options.pool), { schema: options.schema ?? 'public' }), { heartbeatInterval: 5_000, clock: globalThis }),
    ]);
    return { mirror, mutex: new Mutex(store) };
  });
  return opened;
}
`,
  );
  assert.equal(
    nextSteps[0],
    `${prefix} ${path}:9 PostgresStore.open({ connect: () => options.pool.connect(), … }) becomes new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(options.pool), { schema: options.schema ?? 'public' }), { … })`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:9 PostgresStore.open({ connect: () => options.pool.connect(), … }) becomes new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(options.pool), { schema: options.schema ?? 'public' }), { … })`,
    `${prefix} ${path}:9 opened PostgresStore in the function that pMemoize(…) takes, to open it lazily; new PostgresStore runs no query, so when that function is there only for the store, build the store where it is used and delete the wrapper by hand.`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/mutex; run npm install`,
    `${prefix} package.json gets @zukhruf/sql ^0.8.70 in dependencies, the range of its @zukhruf/mutex; run npm install`,
  ]);
});

test("datahub's WriterLockStore: the install goes, the SqlServerStore.open that the async function returns becomes new SqlServerStore over a SqlServerDatabase of the data source under an alias, since the file binds SqlServerDatabase already, and the lazy wrapper is named in a next step", async () => {
  const tree = mutexTree();
  const path = 'apps/backend/src/server.ts';
  tree.write(
    path,
    `import { SqlServerDatabase } from '@eltjs/sdk-microsoft-sql-server';
import { type LockStore } from '@zukhruf/mutex';
import { SqlServerStore } from '@zukhruf/mutex/sqlserver';
import pMemoize from 'p-memoize';

const writerDataSource = new SqlServerDatabase(login).dataSource();

class WriterLockStore implements LockStore {
  readonly #store = pMemoize(async () => {
    await SqlServerStore.install(writerDataSource);
    return SqlServerStore.open({
      // A session may come from a pool, and close() give it back.
      connect: async () => ({
        query: async (text, parameters) => [
          ...(await writerDataSource.query(text, parameters)),
        ],
        on: () => undefined,
        close: () => undefined,
      }),
      heartbeatInterval: 10_000,
      clock: globalThis,
    });
  });
}
`,
  );

  const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { SqlServerDatabase } from '@eltjs/sdk-microsoft-sql-server';
import { type LockStore } from '@zukhruf/mutex';
import { SqlServerStore } from '@zukhruf/mutex/sqlserver';
import pMemoize from 'p-memoize';
import { SqlServerDatabase as ZukhrufSqlServerDatabase } from '@zukhruf/database/sqlserver';

const writerDataSource = new SqlServerDatabase(login).dataSource();

class WriterLockStore implements LockStore {
  readonly #store = pMemoize(async () => {
    return new SqlServerStore(new ZukhrufSqlServerDatabase(writerDataSource, { schema: 'dbo' }), { heartbeatInterval: 10_000, clock: globalThis });
  });
}
`,
  );
  assert.deepEqual(readManifest(tree, 'package.json'), {
    name: '@acme/source',
    dependencies: {
      '@zukhruf/database': '^0.8.70',
      '@zukhruf/mutex': '^0.8.70',
    },
  });
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:10 drops SqlServerStore.install(…): new SqlServerStore provisions its lease table and sequence at its first acquire, tryAcquire or isHeld`,
    `${prefix} ${path}:11 SqlServerStore.open({ connect: <the adapter over writerDataSource>, … }) becomes new SqlServerStore(new SqlServerDatabase(writerDataSource, { schema: 'dbo' }), { … })`,
    `${prefix} ${path}:11 opened SqlServerStore in the function that pMemoize(…) takes, to open it lazily; new SqlServerStore runs no query, so when that function is there only for the store, build the store where it is used and delete the wrapper by hand.`,
    `${prefix} ${path} imports SqlServerDatabase of '@zukhruf/database/sqlserver' as ZukhrufSqlServerDatabase, since the file names SqlServerDatabase already`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/mutex; run npm install`,
  ]);
});

const postgresStep = `build new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(<its pool>, <its clock>), { schema: <its schema, 'public' if it named none> }), { heartbeatInterval, clock }) of '@zukhruf/mutex/postgres' and '@zukhruf/database/postgres'`;
const sqlServerStep = `build new SqlServerStore(new SqlServerDatabase(<its SqlServerQueryable>, { schema: <its schema, 'dbo' if it named none> }), { heartbeatInterval, leaseDuration, clock }) of '@zukhruf/mutex/sqlserver' and '@zukhruf/database/sqlserver'`;

void test.each(
  [
    {
      title: 'is not awaited where it is called',
      store: 'PostgresStore',
      engine: 'postgres',
      code: `const opening = PostgresStore.open({ connect: () => pool.connect(), heartbeatInterval: 5_000, clock: globalThis });`,
      what: 'PostgresStore.open(…) is not awaited, returned from an async function or put in an awaited Promise.all',
      step: `${postgresStep} where its promise is awaited`,
    },
    {
      title: 'is returned from a function that is not async',
      store: 'PostgresStore',
      engine: 'postgres',
      code: `const open = () => PostgresStore.open({ connect: () => pool.connect(), heartbeatInterval: 5_000, clock: globalThis });`,
      what: 'PostgresStore.open(…) is not awaited, returned from an async function or put in an awaited Promise.all',
      step: `${postgresStep} where its promise is awaited`,
    },
    {
      title: 'passes a signal',
      store: 'PostgresStore',
      engine: 'postgres',
      code: `const store = await PostgresStore.open({ connect: () => pool.connect(), heartbeatInterval: 5_000, clock: globalThis, signal });`,
      what: 'PostgresStore.open(…) passes a signal, which new PostgresStore does not take, since its constructor runs no query',
      step: `${postgresStep}, and pass the signal to each acquire`,
    },
    {
      title: 'connects with a session the host built',
      store: 'PostgresStore',
      engine: 'postgres',
      code: `const store = await PostgresStore.open({ connect: () => reconnecting(pool), heartbeatInterval: 5_000, clock: globalThis });`,
      what: 'PostgresStore.open(…) connects with another form than () => <pool>.connect()',
      step: postgresStep,
    },
    {
      title: 'takes options from a variable',
      store: 'PostgresStore',
      engine: 'postgres',
      code: `const store = await PostgresStore.open(options);`,
      what: 'PostgresStore.open(…) takes options other than { connect, schema, heartbeatInterval, clock }',
      step: postgresStep,
    },
    {
      title: 'is read but not called',
      store: 'PostgresStore',
      engine: 'postgres',
      code: `const open = PostgresStore.open;`,
      what: 'reads PostgresStore.open, which @zukhruf/mutex no longer has',
      step: 'build new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(<its pool>, <its clock>), { schema }), { … }) in its place',
    },
    {
      title: 'connects with an adapter whose close does something',
      store: 'SqlServerStore',
      engine: 'sqlserver',
      code: `const store = await SqlServerStore.open({ connect: async () => ({ query: async (text, parameters) => [...(await source.query(text, parameters))], on: () => undefined, close: () => source.close() }), heartbeatInterval: 10_000, clock: globalThis });`,
      what: 'SqlServerStore.open(…) connects with another form than async () => ({ query: async (text, parameters) => [...(await <source>.query(text, parameters))], on: () => undefined, close: () => undefined })',
      step: sqlServerStep,
    },
    {
      title: 'connects with an adapter whose query sends other parameters',
      store: 'SqlServerStore',
      engine: 'sqlserver',
      code: `const store = await SqlServerStore.open({ connect: async () => ({ query: async (text, parameters) => [...(await source.query(text, {}))], on: () => undefined, close: () => undefined }), heartbeatInterval: 10_000, clock: globalThis });`,
      what: 'SqlServerStore.open(…) connects with another form than async () => ({ query: async (text, parameters) => [...(await <source>.query(text, parameters))], on: () => undefined, close: () => undefined })',
      step: sqlServerStep,
    },
  ],
  ({ title, store, engine, code, what, step }) =>
    test(`a ${store}.open that ${title} stays, named in a next step with its line and the step by hand`, async () => {
      const tree = mutexTree();
      const path = 'apps/api/src/locks.ts';
      const before = `import { ${store} } from '@zukhruf/mutex/${engine}';

${code}
`;
      tree.write(path, before);

      const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

      assert.equal(tree.read(path, 'utf8'), before);
      assert.deepEqual(nextSteps, [
        `${prefix} ${path}:3 ${what}, so it stays; ${step} by hand.`,
      ]);
    }),
);

test("semantic-layer's writerLeaseHeld: an open in a try whose catch reads SchemaDriftError stays, named in a next step with the step to build the database with migrate: false", async () => {
  const tree = mutexTree();
  const path = 'apps/server/src/server.test.ts';
  const before = `import { SqlServerStore } from '@zukhruf/mutex/sqlserver';
import { SchemaDriftError } from '@zukhruf/schema-drift';

async function writerLeaseHeld(admin: SqlServerQueryable) {
  try {
    const locks = await SqlServerStore.open({
      connect: async () => ({
        query: async (text, parameters) => [
          ...(await admin.query(text, parameters)),
        ],
        on: () => undefined,
        close: () => undefined,
      }),
      heartbeatInterval: 10_000,
      clock: globalThis,
    });
    return await locks.isHeld('datahub/warehouse-writer');
  } catch (error) {
    if (error instanceof SchemaDriftError) return undefined;
    throw error;
  }
}
`;
  tree.write(path, before);

  const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:6 SqlServerStore.open(…) is in a try whose catch reads SchemaDriftError, which the first acquire, tryAcquire or isHeld throws now, and only on a database built with migrate: false, so it stays; ${sqlServerStep}, with migrate: false in the options of the SqlServerDatabase when the read must not make the lease table and sequence, and put the first verb in the try by hand.`,
  ]);
});

test('a use of PostgresSession, PostgresStoreOptions, SqlServerSession or SqlServerStoreOptions stays with its import, named in a next step with the step by hand', async () => {
  const tree = mutexTree();
  const path = 'apps/api/src/sessions.ts';
  const before = `import { type PostgresSession, type PostgresStoreOptions } from '@zukhruf/mutex/postgres';
import type { SqlServerSession, SqlServerStoreOptions } from '@zukhruf/mutex/sqlserver';

class Reconnecting implements PostgresSession {}
declare const postgres: PostgresStoreOptions;
declare const sqlServer: SqlServerStoreOptions;
const session: SqlServerSession = wrap(source);
`;
  tree.write(path, before);

  const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:4 uses PostgresSession, which @zukhruf/mutex no longer exports, so it stays; pass new PostgresStore a PostgresDatabase of '@zukhruf/database/postgres' over a PostgresDataSource (NodePostgresQueryable of '@zukhruf/sql/pg' over a pg pool), which lends the session of each key by hand.`,
    `${prefix} ${path}:5 uses PostgresStoreOptions, which @zukhruf/mutex no longer exports, so it stays; type the options as ConstructorParameters<typeof PostgresStore>[1] by hand.`,
    `${prefix} ${path}:6 uses SqlServerStoreOptions, which @zukhruf/mutex no longer exports, so it stays; type the options as ConstructorParameters<typeof SqlServerStore>[1] by hand.`,
    `${prefix} ${path}:7 uses SqlServerSession, which @zukhruf/mutex no longer exports, so it stays; pass new SqlServerStore a SqlServerDatabase of '@zukhruf/database/sqlserver' over the SqlServerQueryable that the session wrapped by hand.`,
  ]);
});

test('a file that opens two stores over one pool and schema gets two databases, each named in a next step, since one database is enough', async () => {
  const tree = mutexTree();
  const path = 'apps/api/src/locks.ts';
  tree.write(
    path,
    `import { PostgresStore } from '@zukhruf/mutex/postgres';

export const jobs = await PostgresStore.open({ connect: () => pool.connect(), heartbeatInterval: 5_000, clock: globalThis });
export const mirror = await PostgresStore.open({ connect: () => pool.connect(), schema: 'public', heartbeatInterval: 1_000, clock: globalThis });
export const other = await PostgresStore.open({ connect: () => replica.connect(), heartbeatInterval: 5_000, clock: globalThis });
`,
  );

  const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

  assert.deepEqual(nextSteps, [
    ...[3, 4, 5].map(
      (line) =>
        `${prefix} ${path}:${line} await PostgresStore.open({ connect: () => ${line === 5 ? 'replica' : 'pool'}.connect(), … }) becomes new PostgresStore(new PostgresDatabase(new NodePostgresQueryable(${line === 5 ? 'replica' : 'pool'}), { schema: 'public' }), { … })`,
    ),
    ...[3, 4].map(
      (line) =>
        `${prefix} ${path}:${line} builds a PostgresDatabase over new NodePostgresQueryable(pool, <its clock>) in schema 'public', which this file does 2 times; one source and schema take one PostgresDatabase, which provisions once, so build it once and pass that one to each store by hand.`,
    ),
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/mutex; run npm install`,
    `${prefix} package.json gets @zukhruf/sql ^0.8.70 in dependencies, the range of its @zukhruf/mutex; run npm install`,
  ]);
});

test('a database the file built already over the same data source and schema counts toward the two', async () => {
  const tree = mutexTree();
  const path = 'apps/api/src/locks.ts';
  tree.write(
    path,
    `import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { SqlServerStore } from '@zukhruf/mutex/sqlserver';

const checkpoints = new SqlServerDatabase(source, { schema: 'dbo' });
export const store = await SqlServerStore.open({
  connect: async () => ({ query: async (text, parameters) => [...(await source.query(text, parameters))], on: () => undefined, close: () => undefined }),
  heartbeatInterval: 10_000,
  clock: globalThis,
});
`,
  );

  const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

  assert.equal(
    tree.read(path, 'utf8'),
    `import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { SqlServerStore } from '@zukhruf/mutex/sqlserver';

const checkpoints = new SqlServerDatabase(source, { schema: 'dbo' });
export const store = new SqlServerStore(new SqlServerDatabase(source, { schema: 'dbo' }), { heartbeatInterval: 10_000, clock: globalThis });
`,
  );
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:5 await SqlServerStore.open({ connect: <the adapter over source>, … }) becomes new SqlServerStore(new SqlServerDatabase(source, { schema: 'dbo' }), { … })`,
    `${prefix} ${path}:5 builds a SqlServerDatabase over source in schema 'dbo', which this file does 2 times; one source and schema take one SqlServerDatabase, which provisions once, so build it once and pass that one to each store by hand.`,
    `${prefix} package.json gets @zukhruf/database ^0.8.70 in dependencies, the range of its @zukhruf/mutex; run npm install`,
  ]);
});

test('a namespace import, an import() and a re-export of a removed type of a mutex module stay, named in a next step, since this cannot follow what they read', async () => {
  const tree = mutexTree();
  const path = 'apps/api/src/locks.ts';
  const before = `import * as locks from '@zukhruf/mutex/postgres';

const sqlServer = await import('@zukhruf/mutex/sqlserver');
export { PostgresStore, type PostgresSession as Session } from '@zukhruf/mutex/postgres';
`;
  tree.write(path, before);

  const { nextSteps } = await moveMutexDatabaseStoresToDatabase(tree);

  assert.equal(tree.read(path, 'utf8'), before);
  assert.deepEqual(nextSteps, [
    `${prefix} ${path}:1 imports '@zukhruf/mutex/postgres' as a namespace, whose install, open and session types this cannot follow, so it stays; move each use to the constructor of the store by hand.`,
    `${prefix} ${path}:3 loads '@zukhruf/mutex/sqlserver' with import(), whose install, open and session types this cannot follow, so it stays; move each use to the constructor of the store by hand.`,
    `${prefix} ${path}:4 re-exports PostgresSession of '@zukhruf/mutex/postgres', which it no longer exports, so it stays; drop it and pass new PostgresStore a PostgresDatabase of '@zukhruf/database/postgres' over a PostgresDataSource (NodePostgresQueryable of '@zukhruf/sql/pg' over a pg pool), which lends the session of each key in the files that import it by hand.`,
  ]);
});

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
