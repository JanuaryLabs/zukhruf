import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';

import { embedMany, wrapEmbeddingModel } from 'ai';
import { MockEmbeddingModelV4 } from 'ai/test';

import { Latch, untilAborted } from '@zukhruf/async';
import type { Database } from '@zukhruf/database';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { MssqlDataSource } from '@zukhruf/sql/mssql';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import { ModelCacheStore, embeddingCacheMiddleware } from './index.ts';

// One connection that the host built, the databases a host builds on it, and
// a statement that the test runs behind the store's back.
type Connection = AsyncDisposable & {
  database(options: { readonly migrate: boolean }): Database;
  run(sql: string): Promise<void>;
  // The tables in the place of the store's tables, by name.
  tables(): Promise<string[]>;
  // The columns of a table there: name, type, and whether it may be null.
  columns(table: string): Promise<string[]>;
};

const engines = [
  {
    engine: 'sqlite',
    // The table of the embedding cache before this package, with its vector column.
    earlier:
      'CREATE TABLE "model_cache" (key TEXT PRIMARY KEY, vector BLOB NOT NULL)',
    shape: ['key TEXT null', 'value BLOB not null'],
    connect: async (): Promise<Connection> => {
      const connection = open(':memory:');
      return {
        database: (options) => new SqliteDatabase(connection, options),
        run: async (sql) => {
          connection.exec(sql);
        },
        tables: async () =>
          connection
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name",
            )
            .all()
            .map((row) => String(row['name'])),
        columns: async (table) =>
          connection
            .prepare(
              'SELECT name, type, "notnull" FROM pragma_table_info(?) ORDER BY cid',
            )
            .all(table)
            .map(
              (row) =>
                `${String(row['name'])} ${String(row['type'])} ${row['notnull'] === 1 ? 'not null' : 'null'}`,
            ),
        [Symbol.asyncDispose]: async () => {
          connection.close();
        },
      };
    },
  },
  {
    engine: 'postgres',
    earlier:
      'CREATE SCHEMA app; CREATE TABLE app.model_cache (key text PRIMARY KEY, vector bytea NOT NULL)',
    shape: ['key text not null', 'value bytea not null'],
    connect: async (): Promise<Connection> => {
      const server = await new Postgres({
        environment: process.env,
      }).database();
      const queryable = new NodePostgresQueryable(server.pool(), globalThis);
      return {
        database: (options) =>
          new PostgresDatabase(queryable, { schema: 'app', ...options }),
        run: async (sql) => {
          await queryable.query(sql, []);
        },
        tables: async () =>
          (
            await queryable.query(
              "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'app' ORDER BY table_name",
              [],
            )
          ).map((row) => String(row['name'])),
        columns: async (table) =>
          (
            await queryable.query(
              "SELECT column_name AS name, data_type AS type, is_nullable AS nullable FROM information_schema.columns WHERE table_schema = 'app' AND table_name = $1 ORDER BY ordinal_position",
              [table],
            )
          ).map(
            (row) =>
              `${String(row['name'])} ${String(row['type'])} ${row['nullable'] === 'YES' ? 'null' : 'not null'}`,
          ),
        [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
      };
    },
  },
  {
    engine: 'sqlserver',
    earlier:
      "EXEC (N'CREATE SCHEMA app'); CREATE TABLE [app].[model_cache] ([key] VARCHAR(64) NOT NULL PRIMARY KEY, vector VARBINARY(MAX) NOT NULL)",
    shape: ['key varchar(64) not null', 'value varbinary(-1) not null'],
    connect: async (): Promise<Connection> => {
      const server = await new SqlServer({
        environment: process.env,
      }).database();
      const source = new MssqlDataSource(server.config);
      return {
        database: (options) =>
          new SqlServerDatabase(source, { schema: 'app', ...options }),
        run: async (sql) => {
          await source.query(sql, {});
        },
        tables: async () =>
          (
            await source.query(
              "SELECT name FROM sys.tables WHERE SCHEMA_NAME(schema_id) = N'app' ORDER BY name",
              {},
            )
          ).map((row) => String(row['name'])),
        columns: async (table) =>
          (
            await source.query(
              "SELECT COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS length, IS_NULLABLE AS nullable FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = @table ORDER BY ORDINAL_POSITION",
              { table },
            )
          ).map(
            (row) =>
              `${String(row['name'])} ${String(row['type'])}(${String(row['length'])}) ${row['nullable'] === 'YES' ? 'null' : 'not null'}`,
          ),
        [Symbol.asyncDispose]: async () => {
          await source[Symbol.asyncDispose]();
          await server[Symbol.asyncDispose]();
        },
      };
    },
  },
] as const;

// A real embedding model cannot run in CI. The AI SDK's own mock model stands
// in for it at the provider boundary: it gives the vector that the test names
// for each text and records each call.
function model(
  vectors: Record<string, readonly number[]>,
): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: 100,
    doEmbed: async ({ values }) => ({
      embeddings: values.map((text) => {
        const vector = vectors[text];
        if (vector === undefined)
          throw new Error(`The test names no vector for ${text}`);
        return [...vector];
      }),
      warnings: [],
    }),
  });
}

// A key of the middleware is a sha256 in hex, 64 characters.
const k = 'f'.repeat(64);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: a hit from the store gives exactly the numbers that the model gave`, async () => {
    // Arrange
    await using connection = await connect();
    const numbers = [
      0.1,
      1 / 3,
      -1e-300,
      123456.789,
      -0,
      Infinity,
      -Infinity,
      5e-324,
      NaN,
    ];
    const fake = model({ a: numbers });
    const cached = wrapEmbeddingModel({
      model: fake,
      middleware: embeddingCacheMiddleware({
        store: new ModelCacheStore(connection.database({ migrate: true }), {
          table: 'model_cache',
        }),
      }),
    });
    await embedMany({ model: cached, values: ['a'] });

    // Act
    const { embeddings } = await embedMany({ model: cached, values: ['a'] });

    // Assert
    assert.deepEqual(
      fake.doEmbedCalls.map(({ values }) => values),
      [['a']],
    );
    assert.deepEqual(embeddings, [numbers]);
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: the store keeps the first value that it got for a key`, async () => {
    // Arrange
    await using connection = await connect();
    const store = new ModelCacheStore(connection.database({ migrate: true }), {
      table: 'model_cache',
    });
    await store.set(new Map([[k, new Uint8Array([1, 0])]]));

    // Act
    await store.set(new Map([[k, new Uint8Array([0, 1])]]));

    // Assert
    assert.deepEqual(
      await store.get([k]),
      new Map([[k, new Uint8Array([1, 0])]]),
    );
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: the store gives only the keys that it holds, a short key among them`, async () => {
    // Arrange
    await using connection = await connect();
    const store = new ModelCacheStore(connection.database({ migrate: true }), {
      table: 'model_cache',
    });
    await store.set(new Map([['k', new Uint8Array([1])]]));

    // Act
    const found = await store.get(['k', 'other']);

    // Assert
    assert.deepEqual(found, new Map([['k', new Uint8Array([1])]]));
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: one get of several keys gives each stored key with its value, and no absent key`, async () => {
    // Arrange
    await using connection = await connect();
    const store = new ModelCacheStore(connection.database({ migrate: true }), {
      table: 'model_cache',
    });
    const first = 'a'.repeat(64);
    const second = 'b'.repeat(64);
    const third = 'c'.repeat(64);
    await store.set(
      new Map([
        [first, new Uint8Array([1])],
        [second, new Uint8Array([2])],
        [third, new Uint8Array([3])],
      ]),
    );

    // Act
    const found = await store.get([first, k, second, third]);

    // Assert
    assert.deepEqual(
      found,
      new Map([
        [first, new Uint8Array([1])],
        [second, new Uint8Array([2])],
        [third, new Uint8Array([3])],
      ]),
    );
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: a change to the bytes that the caller gave or got does not change the stored value`, async () => {
    // Arrange
    await using connection = await connect();
    const store = new ModelCacheStore(connection.database({ migrate: true }), {
      table: 'model_cache',
    });
    const given = new Uint8Array([1, 2]);
    await store.set(new Map([['k', given]]));
    const got = (await store.get(['k'])).get('k');

    // Act
    given[0] = 9;
    if (got !== undefined) got[1] = 9;

    // Assert
    assert.deepEqual(
      await store.get(['k']),
      new Map([['k', new Uint8Array([1, 2])]]),
    );
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: the store rejects a get or a set with an aborted signal with its reason, and writes nothing`, async () => {
    // Arrange
    await using connection = await connect();
    const store = new ModelCacheStore(connection.database({ migrate: true }), {
      table: 'model_cache',
    });
    const reason = new Error('the host stops');
    const signal = AbortSignal.abort(reason);

    // Act
    const get = store.get(['k'], { signal });
    const set = store.set(new Map([['k', new Uint8Array([1])]]), { signal });

    // Assert
    await assert.rejects(get, (error) => error === reason);
    await assert.rejects(set, (error) => error === reason);
    assert.deepEqual(await store.get(['k']), new Map());
  }),
);

// A server engine with a second session that can block the store's table.
type Server = AsyncDisposable & {
  readonly database: Database;
  // Locks the store's table against every read and write, in a transaction of
  // its own session that stays open until the lock is disposed.
  lock(): Promise<AsyncDisposable>;
  // How many statements of the database wait on the server for a lock.
  waiting(): Promise<number>;
};

// Runs `transaction`, whose work locks the table and then calls `hold`, and
// keeps it open until the returned lock is disposed.
async function locked(
  transaction: (hold: () => Promise<void>) => Promise<void>,
): Promise<AsyncDisposable> {
  const taken = new Latch();
  const release = new Latch();
  const held = transaction(() => {
    taken.open();
    return release.wait();
  });
  await Promise.race([taken.wait(), held]);
  return {
    [Symbol.asyncDispose]: async () => {
      release.open();
      await held;
    },
  };
}

const servers = [
  {
    engine: 'postgres',
    connect: async (): Promise<Server> => {
      const server = await new Postgres({
        environment: process.env,
      }).database();
      const queryable = new NodePostgresQueryable(server.pool(), globalThis);
      return {
        database: new PostgresDatabase(queryable, { schema: 'app' }),
        // A row lock does not block a read in Postgres; ACCESS EXCLUSIVE does.
        lock: () =>
          locked((hold) =>
            queryable.transaction(async (transaction) => {
              await transaction.query(
                'LOCK TABLE app.model_cache IN ACCESS EXCLUSIVE MODE',
                [],
              );
              await hold();
            }),
          ),
        waiting: async () => {
          const [row] = await queryable.query(
            "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
            [],
          );
          return Number(row?.['waiting']);
        },
        [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
      };
    },
  },
  {
    engine: 'sqlserver',
    connect: async (): Promise<Server> => {
      const server = await new SqlServer({
        environment: process.env,
      }).database();
      const source = new MssqlDataSource(server.config);
      return {
        database: new SqlServerDatabase(source, { schema: 'app' }),
        // A database of the test reads with READ_COMMITTED_SNAPSHOT, which
        // reads past a table lock; the schema lock of an ALTER TABLE blocks
        // it. LOCK_ESCALATION = TABLE is the default, so the table stays as
        // it was.
        lock: () =>
          locked((hold) =>
            source.transaction(async (transaction) => {
              await transaction.query(
                'ALTER TABLE [app].[model_cache] SET (LOCK_ESCALATION = TABLE)',
                {},
              );
              await hold();
            }),
          ),
        waiting: async () => {
          const [row] = await source.query(
            "SELECT COUNT(*) AS waiting FROM sys.dm_exec_requests WHERE database_id = DB_ID() AND wait_type LIKE 'LCK[_]%'",
            {},
          );
          return Number(row?.['waiting']);
        },
        [Symbol.asyncDispose]: async () => {
          await source[Symbol.asyncDispose]();
          await server[Symbol.asyncDispose]();
        },
      };
    },
  },
] as const;

void test.each(servers, ({ engine, connect }) =>
  test(`${engine}: an abort of a get and a set that wait on the server for a lock rejects each with its reason, the server drops both statements, and the set writes nothing`, async (t) => {
    // Arrange
    await using server = await connect();
    const store = new ModelCacheStore(server.database, {
      table: 'model_cache',
    });
    const other = 'e'.repeat(64);
    await store.set(new Map([[k, new Uint8Array([1])]]));
    const controller = new AbortController();
    const reason = new Error('the host stops');
    {
      await using _lock = await server.lock();

      // Act
      const get = store.get([k], { signal: controller.signal });
      const set = store.set(new Map([[other, new Uint8Array([2])]]), {
        signal: controller.signal,
      });
      get.catch(() => {});
      set.catch(() => {});
      // The abort must land while both statements wait on the server.
      await waitFor(async () => assert.equal(await server.waiting(), 2), {
        signal: t.signal,
      });
      controller.abort(reason);

      // Assert, with the table still locked: neither call waits for the lock,
      // and the server holds neither statement.
      await assert.rejects(
        untilAborted(get, t.signal),
        (error) => error === reason,
      );
      await assert.rejects(
        untilAborted(set, t.signal),
        (error) => error === reason,
      );
      await waitFor(async () => assert.equal(await server.waiting(), 0), {
        signal: t.signal,
      });
    }

    // Assert: a set that ran on after the lock went would have written its key.
    assert.deepEqual(
      await store.get([k, other]),
      new Map([[k, new Uint8Array([1])]]),
    );
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: a value of no bytes round-trips through the store`, async () => {
    // Arrange
    await using connection = await connect();
    const store = new ModelCacheStore(connection.database({ migrate: true }), {
      table: 'model_cache',
    });
    await store.set(new Map([['k', new Uint8Array()]]));

    // Act
    const found = await store.get(['k']);

    // Assert
    assert.deepEqual(found, new Map([['k', new Uint8Array()]]));
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: a store of a new database over the same connection reads the entries of an earlier one`, async () => {
    // Arrange
    await using connection = await connect();
    await embedMany({
      model: wrapEmbeddingModel({
        model: model({ a: [0.1, 0.2] }),
        middleware: embeddingCacheMiddleware({
          store: new ModelCacheStore(connection.database({ migrate: true }), {
            table: 'model_cache',
          }),
        }),
      }),
      values: ['a'],
    });
    const later = model({});

    // Act
    const { embeddings } = await embedMany({
      model: wrapEmbeddingModel({
        model: later,
        middleware: embeddingCacheMiddleware({
          store: new ModelCacheStore(connection.database({ migrate: true }), {
            table: 'model_cache',
          }),
        }),
      }),
      values: ['a'],
    });

    // Assert
    assert.deepEqual(embeddings, [[0.1, 0.2]]);
    assert.equal(later.doEmbedCalls.length, 0);
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: a reserved word such as order works as the table name`, async () => {
    // Arrange
    await using connection = await connect();
    const fake = model({ a: [1, 0] });
    const cached = wrapEmbeddingModel({
      model: fake,
      middleware: embeddingCacheMiddleware({
        store: new ModelCacheStore(connection.database({ migrate: true }), {
          table: 'order',
        }),
      }),
    });
    await embedMany({ model: cached, values: ['a'] });

    // Act
    const { embeddings } = await embedMany({ model: cached, values: ['a'] });

    // Assert
    assert.deepEqual(embeddings, [[1, 0]]);
    assert.equal(fake.doEmbedCalls.length, 1);
  }),
);

void test.each(engines, ({ engine, shape, connect }) =>
  test(`${engine}: the first operation of the store makes its table and the ledger of schema-drift in the place of the database`, async () => {
    // Arrange
    await using connection = await connect();
    const store = new ModelCacheStore(connection.database({ migrate: true }), {
      table: 'model_cache',
    });
    const before = await connection.tables();

    // Act
    await store.get([k]);

    // Assert
    assert.deepEqual(before, []);
    assert.deepEqual(await connection.tables(), [
      'model_cache',
      'zukhruf_schema_drift',
    ]);
    assert.deepEqual(await connection.columns('model_cache'), shape);
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: with migrate false the first operation on a database with no table rejects with SchemaDriftError that names it as missing, and makes no table`, async () => {
    // Arrange
    await using connection = await connect();
    const store = new ModelCacheStore(connection.database({ migrate: false }), {
      table: 'model_cache',
    });

    // Act
    const read = store.get([k]);

    // Assert
    await assert.rejects(read, (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(
        error.objects
          .filter(({ kind }) => kind === 'table')
          .map(({ drift }) => drift),
        ['missing'],
      );
      return true;
    });
    assert.deepEqual(await connection.tables(), []);
  }),
);

void test.each(engines, ({ engine, earlier, connect }) =>
  test(`${engine}: with migrate false a table of the earlier embedding cache, with its vector column, rejects with SchemaDriftError that names it as stale, so a host takes a new table`, async () => {
    // Arrange
    await using connection = await connect();
    await connection.run(earlier);
    const store = new ModelCacheStore(connection.database({ migrate: false }), {
      table: 'model_cache',
    });

    // Act
    const read = store.get([k]);

    // Assert
    await assert.rejects(read, (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(
        error.objects
          .filter(({ kind }) => kind === 'table')
          .map(({ drift }) => drift),
        ['stale'],
      );
      return true;
    });
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: the store refuses a table name that is not one identifier, and sends no SQL`, async () => {
    // Arrange
    await using connection = await connect();
    const database = connection.database({ migrate: true });
    const refused = (error: unknown) =>
      Error.isError(error) && error instanceof TypeError;

    // Act
    const create = (table: string) => new ModelCacheStore(database, { table });

    // Assert
    assert.throws(() => create('main.model_cache'), refused);
    assert.throws(() => create('1cache'), refused);
    assert.throws(() => create('cache; DROP TABLE x'), refused);
    assert.deepEqual(await connection.tables(), []);
  }),
);

test('sqlite: the message of a refused table name of 128 characters quotes it whole, with no mark', async () => {
  // Arrange
  await using connection = await engines[0].connect();
  const database = connection.database({ migrate: true });
  const table = `${'k'.repeat(127)}-`;

  // Act
  const create = () => new ModelCacheStore(database, { table });

  // Assert
  assert.throws(create, {
    name: 'TypeError',
    message: `The table name "${table}" is not an identifier: use letters, digits and underscores, with no schema.`,
  });
});

test('sqlite: the message of a refused table name of 129 characters keeps the first 128 and marks the cut', async () => {
  // Arrange
  await using connection = await engines[0].connect();
  const database = connection.database({ migrate: true });
  const table = `${'k'.repeat(128)}-`;

  // Act
  const create = () => new ModelCacheStore(database, { table });

  // Assert
  assert.throws(create, {
    name: 'TypeError',
    message: `The table name "${'k'.repeat(128)}"... is not an identifier: use letters, digits and underscores, with no schema.`,
  });
});

test('sqlite: a refused flat table name of 256 MiB (the test takes 512 MiB of memory) gives the error, and the process goes on', async () => {
  // Arrange: '-'.repeat(n) is not flat, and does not meet the V8 abort
  // (#10889). The byte is 45, a hyphen, as a name of letters only is not refused.
  await using connection = await engines[0].connect();
  const database = connection.database({ migrate: true });
  const table = Buffer.alloc(256 * 1024 * 1024, 45).toString('latin1');

  // Act
  const create = () => new ModelCacheStore(database, { table });

  // Assert
  assert.throws(create, (error) => {
    assert.ok(error instanceof TypeError);
    assert.equal(
      error.message.length,
      `The table name "${'-'.repeat(128)}"... is not an identifier: use letters, digits and underscores, with no schema.`
        .length,
    );
    return true;
  });
});

test('sqlite: a store whose table the host names in another case reads and writes the same table', async () => {
  // Arrange
  await using connection = await engines[0].connect();
  await new ModelCacheStore(connection.database({ migrate: true }), {
    table: 'Model_Cache',
  }).set(new Map([[k, new Uint8Array([1])]]));

  // Act
  const found = await new ModelCacheStore(
    connection.database({ migrate: true }),
    { table: 'model_cache' },
  ).get([k]);

  // Assert
  assert.deepEqual(found, new Map([[k, new Uint8Array([1])]]));
});

test('sqlite: a table name of 368 letters works, and a store of a new database over the same connection reads what an earlier one wrote', async () => {
  // Arrange: with this length the name of the declaration has 401 characters,
  // one more than its limit on SQL Server.
  await using connection = await engines[0].connect();
  const table = 't'.repeat(368);
  await new ModelCacheStore(connection.database({ migrate: true }), {
    table,
  }).set(new Map([[k, new Uint8Array([1])]]));

  // Act
  const found = await new ModelCacheStore(
    connection.database({ migrate: true }),
    { table },
  ).get([k]);

  // Assert
  assert.deepEqual(found, new Map([[k, new Uint8Array([1])]]));
  assert.deepEqual(await connection.tables(), [table, 'zukhruf_schema_drift']);
});

// The longest table or schema name of each engine that has a limit, and a
// database whose queryable reaches no server and records each call.
const limits = [
  {
    engine: 'postgres',
    longest: 63,
    message: 'A Postgres identifier has at most 63 bytes; this name has 64.',
    databaseThatRecords: (calls: string[], schema: string) =>
      new PostgresDatabase(
        {
          query: async (sql) => {
            calls.push(sql);
            return [];
          },
          transaction: async () => {
            calls.push('transaction');
            throw new Error('The test has no server for a transaction');
          },
        },
        { schema },
      ),
  },
  {
    engine: 'sqlserver',
    longest: 128,
    message:
      'A SQL Server identifier has at most 128 characters; this name has 129.',
    databaseThatRecords: (calls: string[], schema: string) =>
      new SqlServerDatabase(
        {
          query: async (sql) => {
            calls.push(sql);
            return [];
          },
          transaction: async () => {
            calls.push('transaction');
            throw new Error('The test has no server for a transaction');
          },
        },
        { schema },
      ),
  },
] as const;

void test.each(limits, ({ engine, longest, databaseThatRecords }) =>
  test(`${engine}: the store takes a table name of ${longest} characters, the longest of the engine, and sends no SQL when it is built`, async () => {
    // Arrange
    const calls: string[] = [];
    const database = databaseThatRecords(calls, 'app');

    // Act
    const store = new ModelCacheStore(database, { table: 't'.repeat(longest) });

    // Assert
    assert.ok(store instanceof ModelCacheStore);
    // SQL that the constructor starts reaches the queryable after this tick.
    await setImmediate();
    assert.deepEqual(calls, []);
  }),
);

void test.each(limits, ({ engine, longest, message, databaseThatRecords }) =>
  test(`${engine}: the store refuses a table name of ${longest + 1} characters with a RangeError when it is built, and sends no SQL`, () => {
    // Arrange
    const calls: string[] = [];
    const database = databaseThatRecords(calls, 'app');

    // Act
    const create = () =>
      new ModelCacheStore(database, { table: 't'.repeat(longest + 1) });

    // Assert
    assert.throws(create, (error) => {
      assert.ok(error instanceof RangeError);
      assert.equal(error.message, message);
      return true;
    });
    assert.deepEqual(calls, []);
  }),
);

void test.each(limits, ({ engine, longest, message, databaseThatRecords }) =>
  test(`${engine}: the store refuses a schema of ${longest + 1} characters with a RangeError when it is built, and sends no SQL`, () => {
    // Arrange
    const calls: string[] = [];
    const database = databaseThatRecords(calls, 's'.repeat(longest + 1));

    // Act
    const create = () =>
      new ModelCacheStore(database, { table: 'model_cache' });

    // Assert
    assert.throws(create, (error) => {
      assert.ok(error instanceof RangeError);
      assert.equal(error.message, message);
      return true;
    });
    assert.deepEqual(calls, []);
  }),
);

// `nx run model-middleware:typecheck` proves each line under
// `@ts-expect-error`: it fails when such a line compiles. The function never
// runs.
function aStoreTakesNoTransaction(
  postgres: PostgresDatabase,
  sqlServer: SqlServerDatabase,
  sqlite: SqliteDatabase,
): void {
  void postgres.transaction(async (transaction) => {
    // @ts-expect-error -- its statements would run in the host's transaction
    return new ModelCacheStore(transaction, { table: 'model_cache' });
  });
  void sqlServer.transaction(async (transaction) => {
    // @ts-expect-error -- its statements would run in the host's transaction
    return new ModelCacheStore(transaction, { table: 'model_cache' });
  });
  sqlite.transaction((transaction) => {
    // @ts-expect-error -- its statements would run in the host's transaction
    return new ModelCacheStore(transaction, { table: 'model_cache' });
  });
}

test('a store does not take the database of a transaction on any engine', () => {
  // Assert: the claims are the @ts-expect-error lines above, which the typecheck target proves.
  assert.equal(typeof aStoreTakesNoTransaction, 'function');
});
