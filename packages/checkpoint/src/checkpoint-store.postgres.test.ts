import assert from 'node:assert/strict';

import {
  PostgresDatabase,
  type PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import { test } from '@zukhruf/parameterized-test';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import type { PostgresQueryable } from '@zukhruf/sql/postgres';
import { Postgres } from '@zukhruf/testing/postgres';

import {
  CheckpointFencedError,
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

checkpointStoreContract({
  name: 'CheckpointStore over Postgres',
  open: async () => {
    const database = await new Postgres({
      environment: process.env,
    }).database();
    const pool = database.pool({ pipeline: true });
    const store = () =>
      new CheckpointStore(
        new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
          schema: 'public',
        }),
      );
    return {
      store: store(),
      stale: async () => {
        // The ledger row of a table that an older statement made has the
        // checksum of that statement.
        await pool.query(`ALTER TABLE public.zukhruf_checkpoints ADD COLUMN note text;
          ALTER TABLE public.zukhruf_checkpoint_states ADD COLUMN note text;
          UPDATE public.zukhruf_schema_drift SET checksum = 'older' WHERE kind = 'table'`);
        return store();
      },
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

checkpointStoreClaimContract({
  name: 'CheckpointStore over Postgres',
  open: async (replied) => {
    const database = await new Postgres({
      environment: process.env,
    }).database();
    const inner = new NodePostgresQueryable(
      database.pool({ pipeline: true }),
      globalThis,
    );
    const queryable: PostgresQueryable = {
      query: async (sql, parameters, options) => {
        const rows = await inner.query(sql, parameters, options);
        await replied();
        return rows;
      },
      transaction: (work, options) => inner.transaction(work, options),
    };
    return {
      store: new CheckpointStore(
        new PostgresDatabase(queryable, { schema: 'public' }),
      ),
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

const outputSubject = {
  name: 'CheckpointStore over Postgres',
  open: async () => {
    const database = await new Postgres({
      environment: process.env,
    }).database();
    const pool = database.pool({ pipeline: true });
    await pool.query(
      'CREATE TABLE output (id serial PRIMARY KEY, row text NOT NULL)',
    );
    const ran: string[] = [];
    const insert = async (
      transaction: PostgresDatabaseTransaction,
      row: string,
    ) => {
      ran.push(row);
      await transaction.queryable.query(
        'INSERT INTO output (row) VALUES ($1)',
        [row],
      );
    };
    return {
      store: new CheckpointStore(
        new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
          schema: 'public',
        }),
      ),
      write: (row: string) => (transaction: PostgresDatabaseTransaction) =>
        insert(transaction, row),
      failingWrite:
        (row: string, error: Error) =>
        async (transaction: PostgresDatabaseTransaction) => {
          await insert(transaction, row);
          throw error;
        },
      clear:
        (during: () => Promise<void>) =>
        async (transaction: PostgresDatabaseTransaction) => {
          await during();
          await transaction.queryable.query('DELETE FROM output', []);
        },
      waiting: async () =>
        (
          await pool.query(
            "SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          )
        ).rows.length,
      outputs: async () =>
        (await pool.query('SELECT row FROM output ORDER BY id')).rows.map(
          ({ row }: { row: unknown }) => String(row),
        ),
      states: async () =>
        Number(
          (
            await pool.query<{ rows: unknown }>(
              'SELECT count(*) AS rows FROM public.zukhruf_checkpoint_states',
            )
          ).rows[0]?.rows,
        ),
      ran: () => ran,
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
};

checkpointStoreWriteContract(outputSubject);

checkpointStoreResetLockContract(outputSubject);

const inbox = { stream: 'messages', partition: 'inbox' };

test('a live owner whose commit waits for the lock of a reset is fenced when the reset commits, and its write does not run', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'public',
      }),
    ),
  );
  const owner = await group.claim(inbox, position);
  await owner.commit(1);
  const ran: string[] = [];
  let ended = false;
  let waited = false;
  let commit: Promise<unknown> = Promise.resolve();

  await group.reset(inbox, {
    write: async () => {
      commit = Promise.allSettled([
        owner.commit(2, {
          write: async () => {
            ran.push('zombie row');
          },
        }),
      ]).then(([outcome]): unknown => {
        ended = true;
        return outcome.status === 'rejected' ? outcome.reason : undefined;
      });
      while (!waited && !ended)
        waited =
          (
            await pool.query(
              "SELECT 1 FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
          ).rows.length > 0;
    },
  });

  assert.ok((await commit) instanceof CheckpointFencedError);
  assert.equal(waited, true);
  assert.deepEqual(ran, []);
  assert.deepEqual(await Array.fromAsync(group.list()), []);
});

test('a signal that aborts while the write of a reset runs rejects the reset with its reason, and the live owner still commits', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'public',
      }),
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
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'public',
        migrate: false,
      }),
    ),
  );

  await assert.rejects(group.claim(inbox, position), (error) => {
    assert.ok(error instanceof SchemaDriftError);
    assert.deepEqual(error.objects, [
      { name: 'public.zukhruf_checkpoints', kind: 'table', drift: 'missing' },
      {
        name: 'public.zukhruf_checkpoint_states',
        kind: 'table',
        drift: 'missing',
      },
    ]);
    return true;
  });
  assert.deepEqual(
    (
      await pool.query(
        "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'",
      )
    ).rows,
    [],
  );
});

test('the first claim over the tables that an earlier version made with no ledger row makes them fit, and the store keeps checkpoints in them', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  // The DDL of the earlier open: the same shape, and no ledger row.
  await pool.query(
    `CREATE TABLE IF NOT EXISTS public.zukhruf_checkpoints (id bytea PRIMARY KEY, consumer_group text NOT NULL, stream text NOT NULL, partition text NOT NULL, group_id bytea NOT NULL, stream_id bytea NOT NULL, epoch bigint NOT NULL, checkpoint_id bigint, version integer, position text);
     CREATE TABLE IF NOT EXISTS public.zukhruf_checkpoint_states (id bytea NOT NULL, state_id bytea NOT NULL, key_id bytea NOT NULL, key text NOT NULL, version integer NOT NULL, value text NOT NULL, PRIMARY KEY (id, state_id, key_id))`,
  );
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'public',
      }),
    ),
  );

  await (await group.claim(inbox, position)).commit(1);

  assert.deepEqual((await group.claim(inbox, position)).checkpoint, {
    position: 1,
    checkpointId: 1,
  });
});

test('a store over a database of another schema makes its tables and the ledger in that schema, and keeps checkpoints there', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  await pool.query('CREATE SCHEMA copy');

  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'copy',
      }),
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
      await pool.query(
        "SELECT schemaname || '.' || tablename AS name FROM pg_catalog.pg_tables WHERE schemaname IN ('public', 'copy') ORDER BY name",
      )
    ).rows.map(({ name }: { name: unknown }) => String(name)),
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
  const driver: PostgresQueryable = {
    query: () => never(),
    transaction: () => never(),
  };
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(new PostgresDatabase(driver, { schema: 'public' })),
  );

  await assert.rejects(
    group.claim(inbox, position, { signal: controller.signal }),
    (error) => error === reason,
  );
});

test('a stored position that is not JSON makes the claim reject with CorruptCheckpointError', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'public',
      }),
    ),
  );
  await (await group.claim(inbox, position)).commit(1);
  // No operation of the package writes a broken row: a fault of the disk or a
  // hand edit does. The test writes it as such a fault would.
  await pool.query(
    'UPDATE public.zukhruf_checkpoints SET position = $1 WHERE partition = $2',
    ['{not json', 'inbox'],
  );

  await assert.rejects(group.claim(inbox, position), (error) => {
    assert.ok(error instanceof CorruptCheckpointError);
    assert.deepEqual(error.key, { consumerGroup: 'copy', ...inbox });
    return true;
  });
});

// A host's commit over NodePostgresQueryable, in a process: `KEYS` values of
// `SIZE` characters in one map state. The values share one string, so the
// state itself takes one value of the heap. On 2026-12-10 the commit in
// batches needed 12 to 16 MB of heap, whatever the number of values, and the
// commit of all values in one statement more than 24 MB from 12 values of
// 1 MiB on.
const largeCommit = `
  const { default: pg } = await import(process.env.PG);
  const { NodePostgresQueryable } = await import(process.env.SQL);
  const { CheckpointStore, ConsumerGroup } = await import(process.env.ENTRY);
  const { PostgresDatabase } = await import(process.env.DATABASE);
  const pool = new pg.Pool({ connectionString: process.env.CONNECTION, pipeline: true });
  const format = { version: 1, encode: (value) => value, decode: (version, json) => json };
  try {
    const group = new ConsumerGroup('copy', new CheckpointStore(new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), { schema: 'public' })));
    const context = await group.claim({ stream: 'messages', partition: 'inbox' }, format);
    const body = 'x'.repeat(Number(process.env.SIZE));
    const seen = context.state('seen', format);
    for (let key = 0; key < Number(process.env.KEYS); key++) seen.set(String(key), body);
    await context.commit(1);
  } finally {
    await pool.end();
  }
`;

test('a commit of a map state larger than the heap commits in a heap of 24 MB, and every value reads back', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  const keys = 24;
  const size = 1024 * 1024;

  await inSmallHeap(largeCommit, 24, {
    DATABASE: '@zukhruf/database/postgres',
    PG: import.meta.resolve('pg'),
    SQL: '@zukhruf/sql/pg',
    CONNECTION: database.connectionString,
    KEYS: String(keys),
    SIZE: String(size),
  });

  const reader = await new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'public',
      }),
    ),
  ).claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
  const body = 'x'.repeat(size);
  const read = new Set<string>();
  for await (const [key, value] of reader.state('seen', text).entries()) {
    assert.equal(value, body, `the value of ${key} is not the one committed`);
    read.add(key);
  }
  assert.deepEqual(
    read,
    new Set(Array.from({ length: keys }, (_, key) => String(key))),
  );
});

// A host's scan over NodePostgresQueryable, in a process: it reads every value
// of the map state and writes how many it read.
const largeScan = `
  const { default: pg } = await import(process.env.PG);
  const { NodePostgresQueryable } = await import(process.env.SQL);
  const { CheckpointStore, ConsumerGroup } = await import(process.env.ENTRY);
  const { PostgresDatabase } = await import(process.env.DATABASE);
  const pool = new pg.Pool({ connectionString: process.env.CONNECTION, pipeline: true });
  const format = { version: 1, encode: (value) => value, decode: (version, json) => json };
  try {
    const group = new ConsumerGroup('copy', new CheckpointStore(new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), { schema: 'public' })));
    const context = await group.claim({ stream: 'messages', partition: 'inbox' }, format);
    let read = 0;
    for await (const [, value] of context.state('seen', format).entries())
      if (value.length === Number(process.env.SIZE)) read++;
    if (read !== Number(process.env.KEYS)) throw new Error('read ' + read);
  } finally {
    await pool.end();
  }
`;

test('a scan of a map state larger than the heap reads every value in a heap of 48 MB', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  // A page with no bound of bytes holds all 64 MiB at once. Node keeps a
  // string that it decodes from a buffer of about 1 MB or more outside the
  // heap, so the values are smaller than that.
  const keys = 1024;
  const size = 64 * 1024;
  const writer = await new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'public',
      }),
    ),
  ).claim(inbox, position);
  const body = 'x'.repeat(size);
  for (let key = 0; key < keys; key++)
    writer.state('seen', text).set(String(key), body);
  await writer.commit(1);

  await inSmallHeap(largeScan, 48, {
    DATABASE: '@zukhruf/database/postgres',
    PG: import.meta.resolve('pg'),
    SQL: '@zukhruf/sql/pg',
    CONNECTION: database.connectionString,
    KEYS: String(keys),
    SIZE: String(size),
  });
});

// Each page of a scan is a round trip, in sequence. A page holds 20,000 rows,
// and ends early after the row that brings its key and value text to 4 MiB.
// The values of 1 MiB are JSON strings of 1 MiB and 2 bytes, so four of them
// fill a page.
void test.each(
  [
    { values: 40_001, size: 8, pages: [20_000, 20_000, 1] },
    { values: 9, size: 1024 * 1024, pages: [4, 4, 1] },
  ],
  ({ values, size, pages }) =>
    test(`a scan of ${values} values of ${size} characters reads them in pages of ${pages.join(', ')} rows`, async () => {
      await using database = await new Postgres({
        environment: process.env,
      }).database();
      const read: number[] = [];
      let recording = false;
      const inner = new NodePostgresQueryable(
        database.pool({ pipeline: true }),
        globalThis,
      );
      const recorded: PostgresQueryable = {
        query: async (sql, parameters, options) => {
          const rows = await inner.query(sql, parameters, options);
          if (recording) read.push(rows.length);
          return rows;
        },
        transaction: (work, options) => inner.transaction(work, options),
      };
      const group = new ConsumerGroup(
        'copy',
        new CheckpointStore(
          new PostgresDatabase(recorded, { schema: 'public' }),
        ),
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
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'public',
      }),
    ),
  );
  const first = await group.claim(inbox, position);
  first.state('seen', text).set('kept', 'committed');
  await first.commit(1);
  const context = await group.claim(inbox, position);
  // 2500 values take three batches of at most 1000 rows. The key set last is
  // in the last batch, and its version is out of the range of the integer
  // column, so the table refuses that batch only.
  for (let key = 0; key < 2500; key++)
    context.state('seen', text).set(String(key), 'new');
  context.state('seen', { ...text, version: 2 ** 31 }).set('last', 'refused');

  await assert.rejects(context.commit(2), /out of range for type integer/);

  const reader = await group.claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 1, checkpointId: 1 });
  assert.deepEqual(
    await Array.fromAsync(reader.state('seen', text).entries()),
    [['kept', 'committed']],
  );
});

// A queryable over `inner` that observes the commits of a store: a query of
// a transaction that the store sends while no other query of it waits for
// its reply starts a round trip. `roundTrips` holds the round trips of each
// transaction in order, and `rowsInFlight` the most rows that the unanswered
// queries held at once, an array parameter of a query being its rows.
function observed(inner: PostgresQueryable) {
  const roundTrips: number[] = [];
  let rowsInFlight = 0;
  const queryable: PostgresQueryable = {
    query: inner.query.bind(inner),
    transaction: (work, options) =>
      inner.transaction(async (transaction) => {
        let trips = 0;
        let waiting = 0;
        let rows = 0;
        const counted: PostgresQueryable = {
          query: async (sql, parameters, queryOptions) => {
            if (waiting === 0) trips += 1;
            const held = Math.max(
              0,
              ...parameters.map((parameter) =>
                Array.isArray(parameter) ? parameter.length : 0,
              ),
            );
            waiting += 1;
            rows += held;
            rowsInFlight = Math.max(rowsInFlight, rows);
            try {
              return await transaction.query(sql, parameters, queryOptions);
            } finally {
              waiting -= 1;
              rows -= held;
            }
          },
          transaction: (nested) => nested(counted),
        };
        try {
          return await work(counted);
        } finally {
          roundTrips.push(trips);
        }
      }, options),
  };
  return { queryable, roundTrips, rowsInFlight: () => rowsInFlight };
}

test('a commit that sets, deletes and clears in three map states waits for two replies: the fence, then the position and every change at once', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  const store = observed(new NodePostgresQueryable(pool, globalThis));
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(store.queryable, { schema: 'public' }),
    ),
  );
  const first = await group.claim(inbox, position);
  first.state('sent', text).set('kept', 'sent');
  first.state('sent', text).set('gone', 'sent');
  first.state('drafts', text).set('stale', 'draft');
  await first.commit(1);
  const context = await group.claim(inbox, position);
  for (const key of ['a', 'b', 'c']) context.state('seen', text).set(key, key);
  context.state('sent', text).delete('gone');
  context.state('drafts', text).clear();
  context.state('drafts', text).set('fresh', 'draft');

  await context.commit(2);

  assert.equal(store.roundTrips.at(-1), 2);
  const reader = await group.claim(inbox, position);
  assert.deepEqual(reader.checkpoint, { position: 2, checkpointId: 2 });
  const entries = async (state: string) =>
    new Map(await Array.fromAsync(reader.state(state, text).entries()));
  assert.deepEqual(
    {
      seen: await entries('seen'),
      sent: await entries('sent'),
      drafts: await entries('drafts'),
    },
    {
      seen: new Map([
        ['a', 'a'],
        ['b', 'b'],
        ['c', 'c'],
      ]),
      sent: new Map([['kept', 'sent']]),
      drafts: new Map([['fresh', 'draft']]),
    },
  );
});

test('a commit of 2500 values in two map states waits once for each batch of 1000 rows, and never has more than one batch unanswered', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  const store = observed(new NodePostgresQueryable(pool, globalThis));
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(store.queryable, { schema: 'public' }),
    ),
  );
  const context = await group.claim(inbox, position);
  for (let key = 0; key < 1500; key++)
    context.state('seen', text).set(String(key), 'seen');
  for (let key = 0; key < 1000; key++)
    context.state('sent', text).set(String(key), 'sent');

  await context.commit(1);

  assert.deepEqual(
    { roundTrips: store.roundTrips.at(-1), rowsInFlight: store.rowsInFlight() },
    { roundTrips: 4, rowsInFlight: 1000 },
  );
  const reader = await group.claim(inbox, position);
  assert.equal(
    (await Array.fromAsync(reader.state('seen', text).entries())).length,
    1500,
  );
  assert.equal(
    (await Array.fromAsync(reader.state('sent', text).entries())).length,
    1000,
  );
});

test('a commit whose position the table refuses rejects with that error, not with the abort of the statements sent after it, and writes no map state', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool({ pipeline: true });
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(
      new PostgresDatabase(new NodePostgresQueryable(pool, globalThis), {
        schema: 'public',
      }),
    ),
  );
  // The version of the position is out of the range of the integer column,
  // so the table refuses the position, and the state written after it aborts.
  const context = await group.claim(inbox, { ...position, version: 2 ** 31 });
  context.state('seen', text).set('row', 'refused');

  await assert.rejects(context.commit(1), /out of range for type integer/);

  const reader = await group.claim(inbox, position);
  assert.equal(reader.checkpoint, undefined);
  assert.deepEqual(
    await Array.fromAsync(reader.state('seen', text).entries()),
    [],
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
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const depths: number[] = [];
  let recording = false;
  const inner = new NodePostgresQueryable(
    database.pool({ pipeline: true }),
    globalThis,
  );
  const recorded: PostgresQueryable = {
    query: async (sql, parameters, options) => {
      if (recording) depths.push(String(new Error().stack).split('\n').length);
      return inner.query(sql, parameters, options);
    },
    transaction: (work, options) => inner.transaction(work, options),
  };
  const group = new ConsumerGroup(
    'copy',
    new CheckpointStore(new PostgresDatabase(recorded, { schema: 'public' })),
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
