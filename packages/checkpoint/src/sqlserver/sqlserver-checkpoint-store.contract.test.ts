import assert from 'node:assert/strict';
import { test } from 'node:test';

import mssql from 'mssql';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import { ConsumerGroup, CorruptCheckpointError } from '../index.ts';
import {
  SqlServerCheckpointStore,
  type SqlServerSession,
} from '../sqlserver.ts';
import { checkpointStoreWriteContract } from '../testing/contract/checkpoint-store-write.ts';
import { checkpointStoreContract } from '../testing/contract/checkpoint-store.ts';
import { position, text } from '../testing/formats.ts';

// The session a host writes over mssql: queries on the pool, and a
// transaction of mssql.Transaction.
const session = (pool: mssql.ConnectionPool): SqlServerSession => ({
  query: async (sql, parameters) => {
    const request = pool.request();
    for (const [name, value] of Object.entries(parameters))
      request.input(name, value);
    return (await request.query(sql)).recordset ?? [];
  },
  transaction: async (work) => {
    const transaction = new mssql.Transaction(pool);
    await transaction.begin();
    try {
      const inner: SqlServerSession = {
        query: async (sql, parameters) => {
          const request = new mssql.Request(transaction);
          for (const [name, value] of Object.entries(parameters))
            request.input(name, value);
          return (await request.query(sql)).recordset ?? [];
        },
        transaction: async (nested) => nested(inner),
      };
      await work(inner);
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  },
});

async function connected() {
  const database = await new SqlServer({ environment: process.env }).database();
  const pool = await new mssql.ConnectionPool(
    database.connectionString,
  ).connect();
  return {
    pool,
    [Symbol.asyncDispose]: async () => {
      await pool.close();
      await database[Symbol.asyncDispose]();
    },
  };
}

checkpointStoreContract({
  name: 'SqlServerCheckpointStore',
  open: async () => {
    const database = await connected();
    await SqlServerCheckpointStore.declaration().apply(session(database.pool), {
      rows: 'keep',
    });
    return {
      store: await SqlServerCheckpointStore.open({
        session: session(database.pool),
      }),
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

checkpointStoreWriteContract({
  name: 'SqlServerCheckpointStore',
  open: async () => {
    const database = await connected();
    await database.pool
      .request()
      .query(
        'CREATE TABLE dbo.output (id int IDENTITY PRIMARY KEY, row nvarchar(200) NOT NULL)',
      );
    await SqlServerCheckpointStore.declaration().apply(session(database.pool), {
      rows: 'keep',
    });
    const ran: string[] = [];
    const insert = async (transaction: SqlServerSession, row: string) => {
      ran.push(row);
      await transaction.query('INSERT INTO dbo.output (row) VALUES (@row)', {
        row,
      });
    };
    return {
      store: await SqlServerCheckpointStore.open({
        session: session(database.pool),
      }),
      write: (row) => (transaction) => insert(transaction, row),
      failingWrite: (row, error) => async (transaction) => {
        await insert(transaction, row);
        throw error;
      },
      outputs: async () =>
        (
          await database.pool
            .request()
            .query<{ row: string }>('SELECT row FROM dbo.output ORDER BY id')
        ).recordset.map(({ row }) => String(row)),
      ran: () => ran,
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

const inbox = { stream: 'messages', partition: 'inbox' };

test('open on a database with no tables throws SchemaDriftError that names both tables as missing, and makes no table', async () => {
  await using database = await connected();

  await assert.rejects(
    SqlServerCheckpointStore.open({ session: session(database.pool) }),
    (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(error.objects, [
        { name: 'dbo.zukhruf_checkpoints', kind: 'table', drift: 'missing' },
        {
          name: 'dbo.zukhruf_checkpoint_states',
          kind: 'table',
          drift: 'missing',
        },
      ]);
      return true;
    },
  );
  assert.deepEqual(
    (await database.pool.request().query('SELECT name FROM sys.tables'))
      .recordset,
    [],
  );
});

test('open on the tables that the earlier version made throws SchemaDriftError that names both as stale, and gives a store after the host applies with rows keep', async () => {
  await using database = await connected();
  // The DDL of the earlier open: the same shape, and no ledger row.
  await database.pool.request().query(
    `CREATE TABLE dbo.zukhruf_checkpoints (id binary(32) NOT NULL PRIMARY KEY, consumer_group nvarchar(max) NOT NULL, stream nvarchar(max) NOT NULL, partition nvarchar(max) NOT NULL, group_id binary(32) NOT NULL, stream_id binary(32) NOT NULL, epoch bigint NOT NULL, checkpoint_id bigint NULL, version int NULL, position nvarchar(max) NULL);
       CREATE TABLE dbo.zukhruf_checkpoint_states (id binary(32) NOT NULL, state_id binary(32) NOT NULL, key_id binary(32) NOT NULL, [key] nvarchar(max) NOT NULL, version int NOT NULL, value nvarchar(max) NOT NULL, PRIMARY KEY (id, state_id, key_id));`,
  );

  await assert.rejects(
    SqlServerCheckpointStore.open({ session: session(database.pool) }),
    (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(error.objects, [
        { name: 'dbo.zukhruf_checkpoints', kind: 'table', drift: 'stale' },
        {
          name: 'dbo.zukhruf_checkpoint_states',
          kind: 'table',
          drift: 'stale',
        },
      ]);
      return true;
    },
  );
  await SqlServerCheckpointStore.declaration().apply(session(database.pool), {
    rows: 'keep',
  });
  const group = new ConsumerGroup(
    'copy',
    await SqlServerCheckpointStore.open({ session: session(database.pool) }),
  );
  await (await group.claim(inbox, position)).commit(1);
  assert.deepEqual((await group.claim(inbox, position)).checkpoint, {
    position: 1,
    checkpointId: 1,
  });
});

test('the declaration of a schema makes the tables in that schema, and open with that schema keeps checkpoints there', async () => {
  await using database = await connected();
  await database.pool.request().query('CREATE SCHEMA copy');
  await SqlServerCheckpointStore.declaration('copy').apply(
    session(database.pool),
    { rows: 'keep' },
  );

  const group = new ConsumerGroup(
    'copy',
    await SqlServerCheckpointStore.open({
      session: session(database.pool),
      schema: 'copy',
    }),
  );
  const context = await group.claim(inbox, position);
  context.state('seen', text).set('row', 'inbox');
  await context.commit(1);

  const reader = await group.claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
  assert.equal(await reader.state('seen', text).get('row'), 'inbox');
  assert.deepEqual(
    (
      await database.pool
        .request()
        .query<{ name: string }>(
          "SELECT SCHEMA_NAME(schema_id) + N'.' + name AS name FROM sys.tables ORDER BY name",
        )
    ).recordset.map(({ name }) => name),
    [
      'copy.zukhruf_checkpoint_states',
      'copy.zukhruf_checkpoints',
      'copy.zukhruf_schema_drift',
    ],
  );
});

test('open gives its signal to the queries of its check, so a driver that honors the signal stops it', async () => {
  const reason = new Error('the host stops');
  // A driver that honors the signal of a query, over a database it never reaches.
  const driver: SqlServerSession = {
    query: async (_sql, _parameters, options) => {
      options?.signal?.throwIfAborted();
      throw new Error('no signal reached the query');
    },
    transaction: async (work) => work(driver),
  };

  await assert.rejects(
    SqlServerCheckpointStore.open({
      session: driver,
      signal: AbortSignal.abort(reason),
    }),
    (error) => error === reason,
  );
});

test('a stored position that is not JSON makes the claim reject with CorruptCheckpointError', async () => {
  await using database = await connected();
  await SqlServerCheckpointStore.declaration().apply(session(database.pool), {
    rows: 'keep',
  });
  const group = new ConsumerGroup(
    'copy',
    await SqlServerCheckpointStore.open({ session: session(database.pool) }),
  );
  await (await group.claim(inbox, position)).commit(1);
  // No operation of the package writes a broken row: a fault of the disk or a
  // hand edit does. The test writes it as such a fault would.
  await database.pool
    .request()
    .input('position', '{not json')
    .query('UPDATE dbo.zukhruf_checkpoints SET position = @position');

  await assert.rejects(group.claim(inbox, position), (error) => {
    assert.ok(error instanceof CorruptCheckpointError);
    assert.deepEqual(error.key, { consumerGroup: 'copy', ...inbox });
    return true;
  });
});
