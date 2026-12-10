import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import {
  SqlServerDataSource,
  type SqlServerQueryable,
} from '@zukhruf/sql/sqlserver';
import { SqlServer, type SqlServerDatabase } from '@zukhruf/testing/sqlserver';

import { ConsumerGroup, CorruptCheckpointError } from '../index.ts';
import { SqlServerCheckpointStore } from '../sqlserver.ts';
import { checkpointStoreWriteContract } from '../testing/contract/checkpoint-store-write.ts';
import { checkpointStoreContract } from '../testing/contract/checkpoint-store.ts';
import { position, text } from '../testing/formats.ts';
import { inSmallHeap } from '../testing/small-heap.ts';

// The options of a data source over the database of a test.
const options = (database: SqlServerDatabase) => ({
  server: database.host,
  port: database.port,
  user: database.user,
  password: database.password,
  database: database.database,
  options: { encrypt: false, trustServerCertificate: true },
});

async function connected() {
  const database = await new SqlServer({ environment: process.env }).database();
  const source = new SqlServerDataSource(options(database));
  return {
    source,
    options: options(database),
    [Symbol.asyncDispose]: async () => {
      await source[Symbol.asyncDispose]();
      await database[Symbol.asyncDispose]();
    },
  };
}

checkpointStoreContract({
  name: 'SqlServerCheckpointStore',
  open: async () => {
    const database = await connected();
    await SqlServerCheckpointStore.declaration().apply(database.source, {
      rows: 'keep',
    });
    return {
      store: await SqlServerCheckpointStore.open({
        queryable: database.source,
      }),
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

checkpointStoreWriteContract({
  name: 'SqlServerCheckpointStore',
  open: async () => {
    const database = await connected();
    await database.source.query(
      'CREATE TABLE dbo.output (id int IDENTITY PRIMARY KEY, row nvarchar(200) NOT NULL)',
      {},
    );
    await SqlServerCheckpointStore.declaration().apply(database.source, {
      rows: 'keep',
    });
    const ran: string[] = [];
    const insert = async (transaction: SqlServerQueryable, row: string) => {
      ran.push(row);
      await transaction.query('INSERT INTO dbo.output (row) VALUES (@row)', {
        row,
      });
    };
    return {
      store: await SqlServerCheckpointStore.open({
        queryable: database.source,
      }),
      write: (row) => (transaction) => insert(transaction, row),
      failingWrite: (row, error) => async (transaction) => {
        await insert(transaction, row);
        throw error;
      },
      outputs: async () =>
        (
          await database.source.query(
            'SELECT row FROM dbo.output ORDER BY id',
            {},
          )
        ).map(({ row }) => String(row)),
      ran: () => ran,
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

const inbox = { stream: 'messages', partition: 'inbox' };

test('open on a database with no tables throws SchemaDriftError that names both tables as missing, and makes no table', async () => {
  await using database = await connected();

  await assert.rejects(
    SqlServerCheckpointStore.open({ queryable: database.source }),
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
    await database.source.query('SELECT name FROM sys.tables', {}),
    [],
  );
});

test('open on the tables that the earlier version made throws SchemaDriftError that names both as stale, and gives a store after the host applies with rows keep', async () => {
  await using database = await connected();
  // The DDL of the earlier open: the same shape, and no ledger row.
  await database.source.query(
    `CREATE TABLE dbo.zukhruf_checkpoints (id binary(32) NOT NULL PRIMARY KEY, consumer_group nvarchar(max) NOT NULL, stream nvarchar(max) NOT NULL, partition nvarchar(max) NOT NULL, group_id binary(32) NOT NULL, stream_id binary(32) NOT NULL, epoch bigint NOT NULL, checkpoint_id bigint NULL, version int NULL, position nvarchar(max) NULL);
       CREATE TABLE dbo.zukhruf_checkpoint_states (id binary(32) NOT NULL, state_id binary(32) NOT NULL, key_id binary(32) NOT NULL, [key] nvarchar(max) NOT NULL, version int NOT NULL, value nvarchar(max) NOT NULL, PRIMARY KEY (id, state_id, key_id));`,
    {},
  );

  await assert.rejects(
    SqlServerCheckpointStore.open({ queryable: database.source }),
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
  await SqlServerCheckpointStore.declaration().apply(database.source, {
    rows: 'keep',
  });
  const group = new ConsumerGroup(
    'copy',
    await SqlServerCheckpointStore.open({ queryable: database.source }),
  );
  await (await group.claim(inbox, position)).commit(1);
  assert.deepEqual((await group.claim(inbox, position)).checkpoint, {
    position: 1,
    checkpointId: 1,
  });
});

test('the declaration of a schema makes the tables in that schema, and open with that schema keeps checkpoints there', async () => {
  await using database = await connected();
  await database.source.query('CREATE SCHEMA copy', {});
  await SqlServerCheckpointStore.declaration('copy').apply(database.source, {
    rows: 'keep',
  });

  const group = new ConsumerGroup(
    'copy',
    await SqlServerCheckpointStore.open({
      queryable: database.source,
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
      await database.source.query(
        "SELECT SCHEMA_NAME(schema_id) + N'.' + name AS name FROM sys.tables ORDER BY name",
        {},
      )
    ).map(({ name }) => name),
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
  const driver: SqlServerQueryable = {
    query: async (_sql, _parameters, options) => {
      options?.signal?.throwIfAborted();
      throw new Error('no signal reached the query');
    },
    transaction: async () => {
      throw new Error('open runs no transaction');
    },
  };

  await assert.rejects(
    SqlServerCheckpointStore.open({
      queryable: driver,
      signal: AbortSignal.abort(reason),
    }),
    (error) => error === reason,
  );
});

test('a stored position that is not JSON makes the claim reject with CorruptCheckpointError', async () => {
  await using database = await connected();
  await SqlServerCheckpointStore.declaration().apply(database.source, {
    rows: 'keep',
  });
  const group = new ConsumerGroup(
    'copy',
    await SqlServerCheckpointStore.open({ queryable: database.source }),
  );
  await (await group.claim(inbox, position)).commit(1);
  // No operation of the package writes a broken row: a fault of the disk or a
  // hand edit does. The test writes it as such a fault would.
  await database.source.query(
    'UPDATE dbo.zukhruf_checkpoints SET position = @position',
    { position: '{not json' },
  );

  await assert.rejects(group.claim(inbox, position), (error) => {
    assert.ok(error instanceof CorruptCheckpointError);
    assert.deepEqual(error.key, { consumerGroup: 'copy', ...inbox });
    return true;
  });
});

// A host's commit over SqlServerDataSource, in a process: `KEYS` values of
// `SIZE` characters in one map state. The values share one string, so the
// state itself takes one value of the heap. On 2026-12-10 the commit in
// batches needed 24 to 32 MB of heap, whatever the number of values, and the
// commit of all values in one statement more than 48 MB from 12 values of
// 1 MiB on.
const largeCommit = `
  const { SqlServerDataSource } = await import(process.env.SQL);
  const { ConsumerGroup } = await import(process.env.ENTRY);
  const { SqlServerCheckpointStore } = await import(process.env.STORE);
  const queryable = new SqlServerDataSource(JSON.parse(process.env.OPTIONS));
  const format = { version: 1, encode: (value) => value, decode: (version, json) => json };
  try {
    const group = new ConsumerGroup('copy', await SqlServerCheckpointStore.open({ queryable }));
    const context = await group.claim({ stream: 'messages', partition: 'inbox' }, format);
    const body = 'x'.repeat(Number(process.env.SIZE));
    const seen = context.state('seen', format);
    for (let key = 0; key < Number(process.env.KEYS); key++) seen.set(String(key), body);
    await context.commit(1);
  } finally {
    await queryable[Symbol.asyncDispose]();
  }
`;

test('a commit of a map state larger than the heap commits in a heap of 48 MB, and every value reads back', async () => {
  await using database = await connected();
  await SqlServerCheckpointStore.declaration().apply(database.source, {
    rows: 'keep',
  });
  const keys = 24;
  const size = 1024 * 1024;

  await inSmallHeap(largeCommit, 48, 'sqlserver', {
    SQL: import.meta.resolve('@zukhruf/sql/sqlserver'),
    OPTIONS: JSON.stringify(database.options),
    KEYS: String(keys),
    SIZE: String(size),
  });

  const reader = await new ConsumerGroup(
    'copy',
    await SqlServerCheckpointStore.open({ queryable: database.source }),
  ).claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
  const body = 'x'.repeat(size);
  for (let key = 0; key < keys; key++)
    assert.ok(
      (await reader.state('seen', text).get(String(key))) === body,
      `the value of ${key} is not the one committed`,
    );
});

test('a commit whose last batch the table refuses writes none of its batches, and keeps the checkpoint and the map state as they were', async () => {
  await using database = await connected();
  await SqlServerCheckpointStore.declaration().apply(database.source, {
    rows: 'keep',
  });
  const group = new ConsumerGroup(
    'copy',
    await SqlServerCheckpointStore.open({ queryable: database.source }),
  );
  const first = await group.claim(inbox, position);
  first.state('seen', text).set('kept', 'committed');
  await first.commit(1);
  const context = await group.claim(inbox, position);
  // 2500 values take three batches of at most 1000 rows. The key set last is
  // in the last batch, and its version is out of the range of the int
  // column, so the table refuses that batch only.
  for (let key = 0; key < 2500; key++)
    context.state('seen', text).set(String(key), 'new');
  context.state('seen', { ...text, version: 2 ** 31 }).set('last', 'refused');

  await assert.rejects(context.commit(2), /overflow/);

  const reader = await group.claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
  assert.deepEqual(
    await Array.fromAsync(reader.state('seen', text).entries()),
    [['kept', 'committed']],
  );
});

// A scan that delegates to a generator of the next page, page by page, adds
// frames to the stack of each later page, and each value of page p passes
// through p generators (#7610: a million values took 45.9 s against 0.2 s for
// a loop). The stack of each query after the first is the same when the scan
// reads its pages in one loop; the first runs in the first step of the
// reader, whose stack differs.
test('a scan of many pages sends the query of each page after the first from the same stack depth', async () => {
  await using database = await connected();
  await SqlServerCheckpointStore.declaration().apply(database.source, {
    rows: 'keep',
  });
  const depths: number[] = [];
  let recording = false;
  const inner = database.source;
  const recorded: SqlServerQueryable = {
    query: async (sql, parameters, options) => {
      if (recording) depths.push(String(new Error().stack).split('\n').length);
      return inner.query(sql, parameters, options);
    },
    transaction: (work, options) => inner.transaction(work, options),
  };
  const group = new ConsumerGroup(
    'copy',
    await SqlServerCheckpointStore.open({ queryable: recorded }),
  );
  const writer = await group.claim(
    { stream: 'messages', partition: 'inbox' },
    position,
  );
  const keys = Array.from({ length: 4001 }, (_, index) => `key ${index}`);
  for (const key of keys) writer.state('seen', text).set(key, key);
  await writer.commit(1);
  const reader = await group.claim(
    { stream: 'messages', partition: 'inbox' },
    position,
  );
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = Infinity;
  recording = true;
  try {
    const read = await Array.fromAsync(reader.state('seen', text).entries());

    assert.deepEqual(read.map(([key]) => key).toSorted(), keys.toSorted());
    assert.ok(depths.length > 4, `the scan sent ${depths.length} queries`);
    const [, ...later] = depths;
    assert.deepEqual(new Set(later), new Set([later[0]]));
  } finally {
    recording = false;
    Error.stackTraceLimit = limit;
  }
});
