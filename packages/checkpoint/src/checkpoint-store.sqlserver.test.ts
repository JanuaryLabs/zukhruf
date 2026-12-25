import assert from 'node:assert/strict';

import {
  SqlServerDatabase,
  type SqlServerDatabaseTransaction,
} from '@zukhruf/database/sqlserver';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { MssqlDataSource } from '@zukhruf/sql/mssql';
import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import {
  CheckpointStore,
  ConsumerGroup,
  CorruptCheckpointError,
} from './index.ts';
import { checkpointStoreClaimContract } from './testing/contract/checkpoint-store-claim.ts';
import { checkpointStoreResetLockContract } from './testing/contract/checkpoint-store-reset-lock.ts';
import { checkpointStoreWriteContract } from './testing/contract/checkpoint-store-write.ts';
import { checkpointStoreContract } from './testing/contract/checkpoint-store.ts';
import { position, text } from './testing/formats.ts';
import { inSmallHeap } from './testing/small-heap.ts';

// A test below reads the depth of the stack, which V8 cuts at 10 frames by
// default: the limit is off for every test of the file, set once here.
Error.stackTraceLimit = Infinity;

async function connected() {
  const database = await new SqlServer({ environment: process.env }).database();
  const source = new MssqlDataSource(database.config);
  return {
    source,
    options: database.config,
    [Symbol.asyncDispose]: async () => {
      await source[Symbol.asyncDispose]();
      await database[Symbol.asyncDispose]();
    },
  };
}

checkpointStoreContract({
  name: 'CheckpointStore over SQL Server',
  open: async () => {
    const database = await connected();
    const store = () =>
      new CheckpointStore(
        new SqlServerDatabase(database.source, { schema: 'dbo' }),
      );
    return {
      store: store(),
      stale: async () => {
        // The ledger row of a table that an older statement made has the
        // checksum of that statement.
        await database.source.query(
          `ALTER TABLE dbo.zukhruf_checkpoints ADD note nvarchar(max) NULL;
           ALTER TABLE dbo.zukhruf_checkpoint_states ADD note nvarchar(max) NULL;
           UPDATE dbo.zukhruf_schema_drift SET checksum = 'older' WHERE kind = 'table';`,
          {},
        );
        return store();
      },
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

checkpointStoreClaimContract({
  name: 'CheckpointStore over SQL Server',
  open: async (replied) => {
    const database = await connected();
    const queryable: SqlServerQueryable = {
      query: async (sql, parameters, options) => {
        const rows = await database.source.query(sql, parameters, options);
        await replied();
        return rows;
      },
      transaction: (work, options) =>
        database.source.transaction(work, options),
    };
    return {
      store: new CheckpointStore(
        new SqlServerDatabase(queryable, { schema: 'dbo' }),
      ),
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

const outputSubject = {
  name: 'CheckpointStore over SQL Server',
  open: async () => {
    const database = await connected();
    await database.source.query(
      'CREATE TABLE dbo.output (id int IDENTITY PRIMARY KEY, row nvarchar(200) NOT NULL)',
      {},
    );
    const ran: string[] = [];
    const insert = async (
      transaction: SqlServerDatabaseTransaction,
      row: string,
    ) => {
      ran.push(row);
      await transaction.queryable.query(
        'INSERT INTO dbo.output (row) VALUES (@row)',
        { row },
      );
    };
    return {
      store: new CheckpointStore(
        new SqlServerDatabase(database.source, { schema: 'dbo' }),
      ),
      write: (row: string) => (transaction: SqlServerDatabaseTransaction) =>
        insert(transaction, row),
      failingWrite:
        (row: string, error: Error) =>
        async (transaction: SqlServerDatabaseTransaction) => {
          await insert(transaction, row);
          throw error;
        },
      clear:
        (during: () => Promise<void>) =>
        async (transaction: SqlServerDatabaseTransaction) => {
          await during();
          await transaction.queryable.query('DELETE FROM dbo.output', {});
        },
      waiting: async () =>
        (
          await database.source.query(
            "SELECT 1 AS waits FROM sys.dm_tran_locks WHERE resource_database_id = DB_ID() AND request_status = 'WAIT'",
            {},
          )
        ).length,
      outputs: async () =>
        (
          await database.source.query(
            'SELECT row FROM dbo.output ORDER BY id',
            {},
          )
        ).map(({ row }) => String(row)),
      states: async () =>
        Number(
          (
            await database.source.query(
              'SELECT count(*) AS rows FROM dbo.zukhruf_checkpoint_states',
              {},
            )
          )[0]?.['rows'],
        ),
      ran: () => ran,
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
};

checkpointStoreWriteContract(outputSubject);

checkpointStoreResetLockContract(outputSubject);

const inbox = { stream: 'messages', partition: 'inbox' };

test('a signal that aborts while the write of a reset runs rejects the reset with its reason, and the live owner still commits', async () => {
  await using database = await connected();
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new SqlServerDatabase(database.source, { schema: 'dbo' }),
    ),
  );
  const owner = await group.claim(inbox, position);
  await owner.commit(1);
  const reason = new Error('the host stops');
  const controller = new AbortController();

  await assert.rejects(
    group.reset(inbox, {
      signal: controller.signal,
      write: async () => controller.abort(reason),
    }),
    (error) => error === reason,
  );

  assert.deepEqual(await owner.commit(2), { position: 2, checkpointId: 2 });
});

test('with migrate false, the first claim over a database with no tables throws SchemaDriftError that names both tables as missing, and makes no table', async () => {
  await using database = await connected();
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new SqlServerDatabase(database.source, {
        schema: 'dbo',
        migrate: false,
      }),
    ),
  );

  await assert.rejects(group.claim(inbox, position), (error) => {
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
  });
  assert.deepEqual(
    await database.source.query('SELECT name FROM sys.tables', {}),
    [],
  );
});

test('the first claim over the tables that an earlier version made with no ledger row makes them fit, and the store keeps checkpoints in them', async () => {
  await using database = await connected();
  // The DDL of the earlier open: the same shape, and no ledger row.
  await database.source.query(
    `CREATE TABLE dbo.zukhruf_checkpoints (id binary(32) NOT NULL PRIMARY KEY, consumer_group nvarchar(max) NOT NULL, stream nvarchar(max) NOT NULL, partition nvarchar(max) NOT NULL, group_id binary(32) NOT NULL, stream_id binary(32) NOT NULL, epoch bigint NOT NULL, checkpoint_id bigint NULL, version int NULL, position nvarchar(max) NULL);
       CREATE TABLE dbo.zukhruf_checkpoint_states (id binary(32) NOT NULL, state_id binary(32) NOT NULL, key_id binary(32) NOT NULL, [key] nvarchar(max) NOT NULL, version int NOT NULL, value nvarchar(max) NOT NULL, PRIMARY KEY (id, state_id, key_id));`,
    {},
  );
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new SqlServerDatabase(database.source, { schema: 'dbo' }),
    ),
  );

  await (await group.claim(inbox, position)).commit(1);

  assert.deepEqual((await group.claim(inbox, position)).checkpoint, {
    position: 1,
    checkpointId: 1,
  });
});

test('a store over a database of another schema makes its tables and the ledger in that schema, and keeps checkpoints there', async () => {
  await using database = await connected();
  await database.source.query('CREATE SCHEMA copy', {});

  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new SqlServerDatabase(database.source, { schema: 'copy' }),
    ),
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

test('a claim whose signal aborts while the provision of the tables waits rejects with its reason', async () => {
  const reason = new Error('the host stops');
  const controller = new AbortController();
  // A driver over a database that never answers: the abort ends the wait.
  const never = <T>(): Promise<T> => {
    controller.abort(reason);
    return new Promise<T>(() => {});
  };
  const driver: SqlServerQueryable = {
    query: () => never(),
    transaction: () => never(),
  };
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(new SqlServerDatabase(driver, { schema: 'dbo' })),
  );

  await assert.rejects(
    group.claim(inbox, position, { signal: controller.signal }),
    (error) => error === reason,
  );
});

test('a stored position that is not JSON makes the claim reject with CorruptCheckpointError', async () => {
  await using database = await connected();
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new SqlServerDatabase(database.source, { schema: 'dbo' }),
    ),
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

// A host's commit over MssqlDataSource, in a process: `KEYS` values of
// `SIZE` characters in one map state. The values share one string, so the
// state itself takes one value of the heap. On 2026-12-10 the commit in
// batches needed 24 to 32 MB of heap, whatever the number of values, and the
// commit of all values in one statement more than 48 MB from 12 values of
// 1 MiB on.
const largeCommit = `
  const { MssqlDataSource } = await import(process.env.SQL);
  const { CheckpointStore, ConsumerGroup } = await import(process.env.ENTRY);
  const { SqlServerDatabase } = await import(process.env.DATABASE);
  const queryable = new MssqlDataSource(JSON.parse(process.env.OPTIONS));
  const format = { version: 1, encode: (value) => value, decode: (version, json) => json };
  try {
    const group = new ConsumerGroup('copy', new CheckpointStore(new SqlServerDatabase(queryable, { schema: 'dbo' })));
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
  const keys = 24;
  const size = 1024 * 1024;

  await inSmallHeap(largeCommit, 48, {
    DATABASE: '@zukhruf/database/sqlserver',
    SQL: '@zukhruf/sql/mssql',
    OPTIONS: JSON.stringify(database.options),
    KEYS: String(keys),
    SIZE: String(size),
  });

  const reader = await new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new SqlServerDatabase(database.source, { schema: 'dbo' }),
    ),
  ).claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
  const body = 'x'.repeat(size);
  for (let key = 0; key < keys; key++)
    assert.equal(
      await reader.state('seen', text).get(String(key)),
      body,
      `the value of ${key} is not the one committed`,
    );
});

// A host's scan over MssqlDataSource, in a process: it reads every value
// of the map state and checks how many it read.
const largeScan = `
  const { MssqlDataSource } = await import(process.env.SQL);
  const { CheckpointStore, ConsumerGroup } = await import(process.env.ENTRY);
  const { SqlServerDatabase } = await import(process.env.DATABASE);
  const queryable = new MssqlDataSource(JSON.parse(process.env.OPTIONS));
  const format = { version: 1, encode: (value) => value, decode: (version, json) => json };
  try {
    const group = new ConsumerGroup('copy', new CheckpointStore(new SqlServerDatabase(queryable, { schema: 'dbo' })));
    const context = await group.claim({ stream: 'messages', partition: 'inbox' }, format);
    let read = 0;
    for await (const [, value] of context.state('seen', format).entries())
      if (value.length === Number(process.env.SIZE)) read++;
    if (read !== Number(process.env.KEYS)) throw new Error('read ' + read);
  } finally {
    await queryable[Symbol.asyncDispose]();
  }
`;

test('a scan of a map state larger than the heap reads every value in a heap of 48 MB', async () => {
  await using database = await connected();
  // A page with no bound of bytes holds all 64 MiB at once. Node keeps a
  // string that it decodes from a buffer of about 1 MB or more outside the
  // heap, so the values are smaller than that.
  const keys = 1024;
  const size = 64 * 1024;
  const writer = await new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new SqlServerDatabase(database.source, { schema: 'dbo' }),
    ),
  ).claim(inbox, position);
  const body = 'x'.repeat(size);
  for (let key = 0; key < keys; key++)
    writer.state('seen', text).set(String(key), body);
  await writer.commit(1);

  await inSmallHeap(largeScan, 48, {
    DATABASE: '@zukhruf/database/sqlserver',
    SQL: '@zukhruf/sql/mssql',
    OPTIONS: JSON.stringify(database.options),
    KEYS: String(keys),
    SIZE: String(size),
  });
});

// Each page of a scan is a round trip, in sequence. A page holds 20,000 rows,
// and ends early after the row that brings its key and value text to 4 MiB.
// SQL Server keeps nvarchar as UTF-16, so a JSON string of 1 MiB and 2
// characters holds 2 MiB and 4 bytes, and two of them fill a page.
void test.each(
  [
    { values: 40_001, size: 8, pages: [20_000, 20_000, 1] },
    { values: 9, size: 1024 * 1024, pages: [2, 2, 2, 2, 1] },
  ],
  ({ values, size, pages }) =>
    test(`a scan of ${values} values of ${size} characters reads them in pages of ${pages.join(', ')} rows`, async () => {
      await using database = await connected();
      const read: number[] = [];
      let recording = false;
      const inner = database.source;
      const recorded: SqlServerQueryable = {
        query: async (sql, parameters, options) => {
          const rows = await inner.query(sql, parameters, options);
          if (recording) read.push(rows.length);
          return rows;
        },
        transaction: (work, options) => inner.transaction(work, options),
      };
      const group = new ConsumerGroup(
        'copy',
        new CheckpointStore(new SqlServerDatabase(recorded, { schema: 'dbo' })),
      );
      const writer = await group.claim(inbox, position);
      const body = 'x'.repeat(size);
      for (let key = 0; key < values; key++)
        writer.state('seen', text).set(String(key), body);
      await writer.commit(1);
      const reader = await group.claim(inbox, position);

      recording = true;
      let count = 0;
      for await (const _ of reader.state('seen', text).entries()) count++;
      recording = false;

      assert.equal(count, values);
      assert.deepEqual(read, pages);
    }),
);

test('a commit whose last batch the table refuses writes none of its batches, and keeps the checkpoint and the map state as they were', async () => {
  await using database = await connected();
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new SqlServerDatabase(database.source, { schema: 'dbo' }),
    ),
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

test('a commit of 2500 values writes them in batches of at most 1000 rows', async () => {
  await using database = await connected();
  const batches: number[] = [];
  const inner = database.source;
  const recorded: SqlServerQueryable = {
    query: (sql, parameters, options) => inner.query(sql, parameters, options),
    transaction: (work, options) =>
      inner.transaction((transaction) => {
        const counted: SqlServerQueryable = {
          query: (sql, parameters, queryOptions) => {
            const rows: unknown =
              typeof parameters['rows'] === 'string'
                ? JSON.parse(parameters['rows'])
                : undefined;
            if (Array.isArray(rows)) batches.push(rows.length);
            return transaction.query(sql, parameters, queryOptions);
          },
          transaction: (nested) => nested(counted),
        };
        return work(counted);
      }, options),
  };
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(new SqlServerDatabase(recorded, { schema: 'dbo' })),
  );
  const context = await group.claim(inbox, position);
  for (let key = 0; key < 2500; key++)
    context.state('seen', text).set(String(key), 'seen');

  await context.commit(1);

  assert.deepEqual(batches, [1000, 1000, 500]);
  const reader = await group.claim(inbox, position);
  assert.equal(
    (await Array.fromAsync(reader.state('seen', text).entries())).length,
    2500,
  );
});

// A scan that delegates to a generator of the next page, page by page, adds
// frames to the stack of each later page, and each value of page p passes
// through p generators (#7610: a million values took 45.9 s against 0.2 s for
// a loop). The stack of each query after the first is the same when the scan
// reads its pages in one loop; the first runs in the first step of the
// reader, whose stack differs. 80,001 keys take five pages of at most
// 20,000 rows.
test('a scan of many pages sends the query of each page after the first from the same stack depth', async () => {
  await using database = await connected();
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
    new CheckpointStore(new SqlServerDatabase(recorded, { schema: 'dbo' })),
  );
  const writer = await group.claim(
    { stream: 'messages', partition: 'inbox' },
    position,
  );
  const keys = Array.from({ length: 80_001 }, (_, index) => `key ${index}`);
  for (const key of keys) writer.state('seen', text).set(key, key);
  await writer.commit(1);
  const reader = await group.claim(
    { stream: 'messages', partition: 'inbox' },
    position,
  );
  recording = true;
  try {
    const read = await Array.fromAsync(reader.state('seen', text).entries());

    assert.deepEqual(read.map(([key]) => key).toSorted(), keys.toSorted());
    assert.ok(depths.length > 4, `the scan sent ${depths.length} queries`);
    const [, ...later] = depths;
    assert.deepEqual(new Set(later), new Set([later[0]]));
  } finally {
    recording = false;
  }
});
