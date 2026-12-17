import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';

import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
import { open } from '@zukhruf/sqlite-open';
import { Postgres } from '@zukhruf/testing/postgres';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import type { Database } from './index.ts';
import { PostgresDatabase } from './postgres.ts';
import { SqliteDatabase } from './sqlite.ts';
import { SqlServerDatabase } from './sqlserver.ts';

// One connection that the host built, and the databases a host builds on it.
type Connection<Built extends Database = Database> = AsyncDisposable & {
  database(options: { readonly migrate: boolean }): Built;
};

// A server engine's transaction is async; SQLite's is synchronous.
type ServerDatabase = PostgresDatabase | SqlServerDatabase;

const servers = [
  {
    engine: 'postgres',
    connect: async (): Promise<Connection<ServerDatabase>> => {
      const server = await new Postgres({
        environment: process.env,
      }).database();
      const queryable = new NodePostgresQueryable(server.pool());
      return {
        database: (options) =>
          new PostgresDatabase(queryable, { schema: 'app', ...options }),
        [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
      };
    },
  },
  {
    engine: 'sqlserver',
    connect: async (): Promise<Connection<ServerDatabase>> => {
      const server = await new SqlServer({
        environment: process.env,
      }).database();
      const source = new SqlServerDataSource(server.config);
      return {
        database: (options) =>
          new SqlServerDatabase(source, { schema: 'app', ...options }),
        [Symbol.asyncDispose]: async () => {
          await source[Symbol.asyncDispose]();
          await server[Symbol.asyncDispose]();
        },
      };
    },
  },
] as const;

const engines = [
  {
    engine: 'sqlite',
    connect: async (): Promise<Connection> => {
      const connection = open(':memory:');
      return {
        database: (options) => new SqliteDatabase(connection, options),
        [Symbol.asyncDispose]: async () => {
          connection.close();
        },
      };
    },
  },
  ...servers,
] as const;

// The declaration of one table, as a store of the engine writes it.
function declaration(
  database: Database,
  name: string,
  table: string,
): { readonly name: string; readonly statements: readonly string[] } {
  switch (database.engine) {
    case 'sqlite':
      return {
        name,
        statements: [`CREATE TABLE ${table} (id INTEGER PRIMARY KEY) STRICT`],
      };
    case 'postgres':
    case 'sqlserver':
      return {
        name,
        statements: [
          `CREATE SCHEMA ${database.schema}`,
          `CREATE TABLE ${database.schema}.${table} (id int PRIMARY KEY)`,
        ],
      };
  }
}

async function insert(
  database: Database,
  table: string,
  id: number,
): Promise<void> {
  switch (database.engine) {
    case 'sqlite':
      database.connection
        .prepare(`INSERT INTO ${table} (id) VALUES (?)`)
        .run(id);
      return;
    case 'postgres':
      await database.queryable.query(
        `INSERT INTO ${database.schema}.${table} (id) VALUES ($1)`,
        [id],
      );
      return;
    case 'sqlserver':
      await database.queryable.query(
        `INSERT INTO ${database.schema}.${table} (id) VALUES (@id)`,
        { id },
      );
      return;
  }
}

async function ids(database: Database, table: string): Promise<number[]> {
  const sql = `SELECT id FROM ${database.engine === 'sqlite' ? table : `${database.schema}.${table}`} ORDER BY id`;
  switch (database.engine) {
    case 'sqlite':
      return database.connection
        .prepare(sql)
        .all()
        .map((row) => Number(row['id']));
    case 'postgres':
      return (await database.queryable.query(sql, [])).map((row) =>
        Number(row['id']),
      );
    case 'sqlserver':
      return (await database.queryable.query(sql, {})).map((row) =>
        Number(row['id']),
      );
  }
}

// Whether the engine's catalog holds the object, in the database's schema.
async function exists(database: Database, object: string): Promise<boolean> {
  switch (database.engine) {
    case 'sqlite':
      return (
        database.connection
          .prepare('SELECT 1 FROM sqlite_schema WHERE name = ?')
          .all(object).length > 0
      );
    case 'postgres':
      return (
        (
          await database.queryable.query(
            'SELECT to_regclass($1) IS NOT NULL AS found',
            [`${database.schema}.${object}`],
          )
        )[0]?.['found'] === true
      );
    case 'sqlserver':
      return (
        (
          await database.queryable.query(
            'SELECT CASE WHEN OBJECT_ID(@name) IS NULL THEN 0 ELSE 1 END AS found',
            { name: `${database.schema}.${object}` },
          )
        )[0]?.['found'] === 1
      );
  }
}

// What another process does behind the database's back.
async function drop(database: Database, table: string): Promise<void> {
  switch (database.engine) {
    case 'sqlite':
      database.connection.exec(`DROP TABLE ${table}`);
      return;
    case 'postgres':
      await database.queryable.query(
        `DROP TABLE ${database.schema}.${table}`,
        [],
      );
      return;
    case 'sqlserver':
      await database.queryable.query(
        `DROP TABLE ${database.schema}.${table}`,
        {},
      );
      return;
  }
}

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: a store's first provision makes its missing table, and a second provision runs nothing`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });
    const notes = declaration(database, 'test/notes', 'notes');

    await database.provision(notes, { rows: 'keep' });
    await insert(database, 'notes', 1);
    const kept = await ids(database, 'notes');
    await drop(database, 'notes');
    await database.provision(notes, { rows: 'keep' });

    assert.deepEqual(kept, [1]);
    assert.equal(await exists(database, 'notes'), false);
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: with migrate false a missing table fails the provision with SchemaDriftError and nothing is made`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: false });

    await assert.rejects(async () => {
      await database.provision(declaration(database, 'test/notes', 'notes'), {
        rows: 'keep',
      });
    }, SchemaDriftError);

    assert.equal(await exists(database, 'notes'), false);
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: a failed provision is not kept, so the next provision runs again`, async () => {
    await using connection = await connect();
    const checking = connection.database({ migrate: false });
    const notes = declaration(checking, 'test/notes', 'notes');
    await assert.rejects(async () => {
      await checking.provision(notes, { rows: 'keep' });
    }, SchemaDriftError);

    await connection
      .database({ migrate: true })
      .provision(notes, { rows: 'keep' });
    await checking.provision(notes, { rows: 'keep' });
    await insert(checking, 'notes', 1);

    assert.deepEqual(await ids(checking, 'notes'), [1]);
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: each declaration name is provisioned on its own`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });

    await database.provision(declaration(database, 'test/notes', 'notes'), {
      rows: 'keep',
    });
    await database.provision(declaration(database, 'test/tags', 'tags'), {
      rows: 'keep',
    });

    assert.equal(await exists(database, 'notes'), true);
    assert.equal(await exists(database, 'tags'), true);
  }),
);

void test.each(engines, ({ engine, connect }) =>
  test(`${engine}: one declaration name with other statements fails with a TypeError that names it`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });
    await database.provision(declaration(database, 'test/notes', 'notes'), {
      rows: 'keep',
    });

    await assert.rejects(
      async () => {
        await database.provision(declaration(database, 'test/notes', 'tags'), {
          rows: 'keep',
        });
      },
      { name: 'TypeError', message: /'test\/notes'/ },
    );
    assert.equal(await exists(database, 'tags'), false);
  }),
);

void test.each(servers, ({ engine, connect }) =>
  test(`${engine}: work that resolves commits through the bound database, and work that rejects rolls back`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });
    await database.provision(declaration(database, 'test/notes', 'notes'), {
      rows: 'keep',
    });

    await database.transaction(async (transaction) => {
      await insert(transaction, 'notes', 1);
    });
    await assert.rejects(
      database.transaction(async (transaction) => {
        await insert(transaction, 'notes', 2);
        throw new Error('stop');
      }),
      { message: 'stop' },
    );

    assert.deepEqual(await ids(database, 'notes'), [1]);
  }),
);

void test.each(servers, ({ engine, connect }) =>
  test(`${engine}: a transaction resolves with the value of its work once it has committed`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });
    await database.provision(declaration(database, 'test/notes', 'notes'), {
      rows: 'keep',
    });

    const value = await database.transaction(async (transaction) => {
      await insert(transaction, 'notes', 1);
      return { inserted: 1 };
    });

    assert.deepEqual(
      { value, ids: await ids(database, 'notes') },
      { value: { inserted: 1 }, ids: [1] },
    );
  }),
);

void test.each(servers, ({ engine, connect }) =>
  test(`${engine}: a transaction of a bound database resolves with the value of its own work`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });
    await database.provision(declaration(database, 'test/notes', 'notes'), {
      rows: 'keep',
    });

    const value = await database.transaction(async (transaction) => {
      const inner = await transaction.transaction(async (joined) => {
        await insert(joined, 'notes', 1);
        return 'inner';
      });
      return { inner };
    });

    assert.deepEqual(
      { value, ids: await ids(database, 'notes') },
      { value: { inner: 'inner' }, ids: [1] },
    );
  }),
);

void test.each(servers, ({ engine, connect }) =>
  test(`${engine}: a transaction of a bound database joins its transaction, and rolls back with it`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });
    await database.provision(declaration(database, 'test/notes', 'notes'), {
      rows: 'keep',
    });

    await assert.rejects(
      database.transaction(async (transaction) => {
        await transaction.transaction(async (inner) => {
          await insert(inner, 'notes', 1);
        });
        throw new Error('stop');
      }),
      { message: 'stop' },
    );

    assert.deepEqual(await ids(database, 'notes'), []);
  }),
);

void test.each(servers, ({ engine, connect }) =>
  test(`${engine}: a provision of a bound database runs outside its transaction, so a rollback keeps the table`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });

    await assert.rejects(
      database.transaction(async (transaction) => {
        await transaction.provision(
          declaration(transaction, 'test/notes', 'notes'),
          { rows: 'keep' },
        );
        throw new Error('stop');
      }),
      { message: 'stop' },
    );

    assert.equal(await exists(database, 'notes'), true);
  }),
);

void test.each(servers, ({ engine, connect }) =>
  test(`${engine}: a provision keeps its ledger in the schema of the database`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });

    await database.provision(declaration(database, 'test/notes', 'notes'), {
      rows: 'keep',
    });

    assert.equal(await exists(database, 'zukhruf_schema_drift'), true);
  }),
);

test('sqlite: a provision runs at the call, so the table is there when it returns', () => {
  using connection = open(':memory:');
  const database = new SqliteDatabase(connection);

  database.provision(declaration(database, 'test/notes', 'notes'), {
    rows: 'keep',
  });
  const made = connection
    .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'notes'")
    .all();

  assert.equal(made.length, 1);
});

test('sqlite: with migrate false a missing table throws SchemaDriftError at the call', () => {
  using connection = open(':memory:');
  const database = new SqliteDatabase(connection, { migrate: false });

  assert.throws(() => {
    database.provision(declaration(database, 'test/notes', 'notes'), {
      rows: 'keep',
    });
  }, SchemaDriftError);
});

test('sqlite: with migrate false a provision that throws is not kept, so the next provision of the same database checks again and throws again', () => {
  using connection = open(':memory:');
  const database = new SqliteDatabase(connection, { migrate: false });
  const notes = declaration(database, 'test/notes', 'notes');
  assert.throws(() => {
    database.provision(notes, { rows: 'keep' });
  }, SchemaDriftError);

  assert.throws(() => {
    database.provision(notes, { rows: 'keep' });
  }, SchemaDriftError);
});

test('sqlite: a provision whose statement SQLite refuses is not kept, so the next provision of the same database runs it again', () => {
  using connection = open(':memory:');
  const database = new SqliteDatabase(connection);
  const notes = {
    name: 'test/notes',
    statements: ['CREATE TABLE notes (id INTEGER PRIMARY KEY REFERENCES)'],
  };
  assert.throws(() => {
    database.provision(notes, { rows: 'keep' });
  }, /syntax error/);

  assert.throws(() => {
    database.provision(notes, { rows: 'keep' });
  }, /syntax error/);
});

test('sqlite: an aborted signal throws AbortError and runs nothing, so the next provision makes the table', async () => {
  using connection = open(':memory:');
  const database = new SqliteDatabase(connection);
  const notes = declaration(database, 'test/notes', 'notes');

  assert.throws(
    () => {
      database.provision(notes, {
        rows: 'keep',
        signal: AbortSignal.abort(),
      });
    },
    { name: 'AbortError' },
  );
  const skipped = !(await exists(database, 'notes'));
  database.provision(notes, { rows: 'keep' });

  assert.equal(skipped, true);
  assert.equal(await exists(database, 'notes'), true);
});

// A SQLite database with the table notes, and the ids in it.
function notes(connection: DatabaseSync): SqliteDatabase {
  const database = new SqliteDatabase(connection);
  database.provision(declaration(database, 'test/notes', 'notes'), {
    rows: 'keep',
  });
  return database;
}

function noteIds(connection: DatabaseSync): number[] {
  return connection
    .prepare('SELECT id FROM notes ORDER BY id')
    .all()
    .map((row) => Number(row['id']));
}

function insertNote(database: SqliteDatabase, id: number): void {
  database.connection.prepare('INSERT INTO notes (id) VALUES (?)').run(id);
}

test('sqlite: a transaction commits when its work returns, and gives back the value of the work at the call', () => {
  using connection = open(':memory:');
  const database = notes(connection);

  const value = database.transaction((transaction) => {
    insertNote(transaction, 1);
    return { inserted: 1 };
  });

  assert.deepEqual(
    { value, ids: noteIds(connection), open: connection.isTransaction },
    { value: { inserted: 1 }, ids: [1], open: false },
  );
});

test('sqlite: a transaction whose work throws rolls back and rethrows the error of the work', () => {
  using connection = open(':memory:');
  const database = notes(connection);

  assert.throws(
    () =>
      database.transaction((transaction) => {
        insertNote(transaction, 1);
        throw new Error('stop');
      }),
    { message: 'stop' },
  );

  assert.deepEqual(
    { ids: noteIds(connection), open: connection.isTransaction },
    { ids: [], open: false },
  );
});

test('sqlite: a transaction of a bound database joins it and gives back the value of its own work', () => {
  using connection = open(':memory:');
  const database = notes(connection);

  const value = database.transaction((transaction) => {
    const inner = transaction.transaction((joined) => {
      insertNote(joined, 1);
      return 'inner';
    });
    return { inner, open: connection.isTransaction };
  });

  assert.deepEqual(
    { value, ids: noteIds(connection) },
    { value: { inner: 'inner', open: true }, ids: [1] },
  );
});

test('sqlite: a transaction of a bound database rolls back with the transaction it joined', () => {
  using connection = open(':memory:');
  const database = notes(connection);

  assert.throws(
    () =>
      database.transaction((transaction) => {
        transaction.transaction((joined) => {
          insertNote(joined, 1);
        });
        throw new Error('stop');
      }),
    { message: 'stop' },
  );

  assert.deepEqual(noteIds(connection), []);
});

test('sqlite: a work that returns a promise is refused with a TypeError and nothing it wrote is committed', () => {
  using connection = open(':memory:');
  const database = notes(connection);

  assert.throws(
    () =>
      // @ts-expect-error an async work is refused at compile time too; this checks the refusal at run time
      database.transaction(async (transaction) => {
        insertNote(transaction, 1);
      }),
    { name: 'TypeError', message: /synchronously/ },
  );

  assert.deepEqual(
    { ids: noteIds(connection), open: connection.isTransaction },
    { ids: [], open: false },
  );
});

test('sqlite: a joined work that returns a promise is refused with a TypeError and its transaction rolls back', () => {
  using connection = open(':memory:');
  const database = notes(connection);

  assert.throws(
    () =>
      database.transaction((transaction) => {
        insertNote(transaction, 1);
        // @ts-expect-error an async work is refused at compile time too; this checks the refusal at run time
        void transaction.transaction(async () => {});
      }),
    { name: 'TypeError', message: /synchronously/ },
  );

  assert.deepEqual(noteIds(connection), []);
});

test('sqlite: a provision in a transaction that rolls back is undone and not kept, so the next provision makes the table', () => {
  using connection = open(':memory:');
  const database = new SqliteDatabase(connection);
  const declared = declaration(database, 'test/notes', 'notes');

  assert.throws(
    () =>
      database.transaction((transaction) => {
        transaction.provision(declared, { rows: 'keep' });
        throw new Error('stop');
      }),
    { message: 'stop' },
  );
  const undone = !tableExists(connection, 'notes');
  database.provision(declared, { rows: 'keep' });

  assert.deepEqual(
    { undone, made: tableExists(connection, 'notes') },
    { undone: true, made: true },
  );
});

test('sqlite: a database bound to a transaction shares the provisions of its root, so its provision of a kept declaration runs nothing', () => {
  using connection = open(':memory:');
  const database = new SqliteDatabase(connection);
  const declared = declaration(database, 'test/notes', 'notes');
  database.provision(declared, { rows: 'keep' });
  connection.exec('DROP TABLE notes');

  database.transaction((bound) => {
    bound.provision(declared, { rows: 'keep' });
  });

  assert.equal(tableExists(connection, 'notes'), false);
});

test('sqlite: a transaction of the root database while one is open throws and leaves the open one to its work', () => {
  using connection = open(':memory:');
  const database = notes(connection);

  database.transaction((transaction) => {
    insertNote(transaction, 1);
    assert.throws(() => database.transaction(() => {}), {
      message: /within a transaction/,
    });
    insertNote(transaction, 2);
  });

  assert.deepEqual(noteIds(connection), [1, 2]);
});

test('sqlite: a bound database whose transaction ended refuses a transaction', () => {
  using connection = open(':memory:');
  const database = new SqliteDatabase(connection);
  const bound = database.transaction((transaction) => transaction);

  assert.throws(() => bound.transaction(() => {}), { message: /has ended/ });
});

function tableExists(connection: DatabaseSync, name: string): boolean {
  return (
    connection.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').all(name)
      .length > 0
  );
}

void test.each(servers, ({ engine, connect }) =>
  test(`${engine}: a caller whose signal aborts stops waiting at once, while the shared provision runs to its end for the other caller`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });
    const notes = declaration(database, 'test/notes', 'notes');
    const controller = new AbortController();

    // A server engine's provision is a promise; Database also holds SQLite's void.
    const aborted = Promise.resolve(
      database.provision(notes, { rows: 'keep', signal: controller.signal }),
    );
    const other = Promise.resolve(database.provision(notes, { rows: 'keep' }));
    controller.abort();

    await assert.rejects(aborted, { name: 'AbortError' });
    await other;
    assert.equal(await exists(database, 'notes'), true);
  }),
);

void test.each(servers, ({ engine, connect }) =>
  test(`${engine}: a database bound to a transaction shares the provisions of its root, so its provision of a kept declaration runs nothing`, async () => {
    await using connection = await connect();
    const database = connection.database({ migrate: true });
    const notes = declaration(database, 'test/notes', 'notes');
    await database.provision(notes, { rows: 'keep' });
    await drop(database, 'notes');

    await database.transaction(async (bound) => {
      await bound.provision(notes, { rows: 'keep' });
    });

    assert.equal(await exists(database, 'notes'), false);
  }),
);
