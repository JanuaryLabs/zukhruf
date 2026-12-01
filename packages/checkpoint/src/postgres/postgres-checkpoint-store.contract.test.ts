import assert from 'node:assert/strict';
import { test } from 'node:test';

import type pg from 'pg';

import { SchemaDriftError } from '@zukhruf/schema-drift';
import { Postgres } from '@zukhruf/testing/postgres';

import { ConsumerGroup, CorruptCheckpointError } from '../index.ts';
import { PostgresCheckpointStore, type PostgresSession } from '../postgres.ts';
import { checkpointStoreWriteContract } from '../testing/contract/checkpoint-store-write.ts';
import { checkpointStoreContract } from '../testing/contract/checkpoint-store.ts';
import { position, text } from '../testing/formats.ts';

// The session a host writes over node-postgres: queries on the pool, and a
// transaction on one client of it.
const session = (pool: pg.Pool): PostgresSession => ({
  query: async (sql, parameters) =>
    (await pool.query(sql, [...parameters])).rows,
  transaction: async (work) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inner: PostgresSession = {
        query: async (sql, parameters) =>
          (await client.query(sql, [...parameters])).rows,
        transaction: async (nested) => nested(inner),
      };
      await work(inner);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },
});

checkpointStoreContract({
  name: 'PostgresCheckpointStore',
  open: async () => {
    const database = await new Postgres({
      environment: process.env,
    }).database();
    await PostgresCheckpointStore.declaration().apply(
      session(database.pool()),
      { rows: 'keep' },
    );
    return {
      store: await PostgresCheckpointStore.open({
        session: session(database.pool()),
      }),
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

checkpointStoreWriteContract({
  name: 'PostgresCheckpointStore',
  open: async () => {
    const database = await new Postgres({
      environment: process.env,
    }).database();
    const pool = database.pool();
    await pool.query(
      'CREATE TABLE output (id serial PRIMARY KEY, row text NOT NULL)',
    );
    await PostgresCheckpointStore.declaration().apply(session(pool), {
      rows: 'keep',
    });
    const ran: string[] = [];
    const insert = async (transaction: PostgresSession, row: string) => {
      ran.push(row);
      await transaction.query('INSERT INTO output (row) VALUES ($1)', [row]);
    };
    return {
      store: await PostgresCheckpointStore.open({ session: session(pool) }),
      write: (row) => (transaction) => insert(transaction, row),
      failingWrite: (row, error) => async (transaction) => {
        await insert(transaction, row);
        throw error;
      },
      outputs: async () =>
        (await pool.query('SELECT row FROM output ORDER BY id')).rows.map(
          ({ row }: { row: unknown }) => String(row),
        ),
      ran: () => ran,
      [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
    };
  },
});

const inbox = { stream: 'messages', partition: 'inbox' };

test('open on a database with no tables throws SchemaDriftError that names both tables as missing, and makes no table', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();

  await assert.rejects(
    PostgresCheckpointStore.open({ session: session(pool) }),
    (error) => {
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
    },
  );
  assert.deepEqual(
    (
      await pool.query(
        "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = 'public'",
      )
    ).rows,
    [],
  );
});

test('open on the tables that the earlier version made throws SchemaDriftError that names both as stale, and gives a store after the host applies with rows keep', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();
  // The DDL of the earlier open: the same shape, and no ledger row.
  await pool.query(
    `CREATE TABLE IF NOT EXISTS public.zukhruf_checkpoints (id bytea PRIMARY KEY, consumer_group text NOT NULL, stream text NOT NULL, partition text NOT NULL, group_id bytea NOT NULL, stream_id bytea NOT NULL, epoch bigint NOT NULL, checkpoint_id bigint, version integer, position text);
     CREATE TABLE IF NOT EXISTS public.zukhruf_checkpoint_states (id bytea NOT NULL, state_id bytea NOT NULL, key_id bytea NOT NULL, key text NOT NULL, version integer NOT NULL, value text NOT NULL, PRIMARY KEY (id, state_id, key_id))`,
  );

  await assert.rejects(
    PostgresCheckpointStore.open({ session: session(pool) }),
    (error) => {
      assert.ok(error instanceof SchemaDriftError);
      assert.deepEqual(error.objects, [
        { name: 'public.zukhruf_checkpoints', kind: 'table', drift: 'stale' },
        {
          name: 'public.zukhruf_checkpoint_states',
          kind: 'table',
          drift: 'stale',
        },
      ]);
      return true;
    },
  );
  await PostgresCheckpointStore.declaration().apply(session(pool), {
    rows: 'keep',
  });
  const group = new ConsumerGroup(
    'copy',
    await PostgresCheckpointStore.open({ session: session(pool) }),
  );
  await (await group.claim(inbox, position)).commit(1);
  assert.deepEqual((await group.claim(inbox, position)).checkpoint, {
    position: 1,
    checkpointId: 1,
  });
});

test('the declaration of a schema makes the tables in that schema, and open with that schema keeps checkpoints there', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();
  await pool.query('CREATE SCHEMA copy');
  await PostgresCheckpointStore.declaration('copy').apply(session(pool), {
    rows: 'keep',
  });

  const group = new ConsumerGroup(
    'copy',
    await PostgresCheckpointStore.open({
      session: session(pool),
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

test('open gives its signal to the queries of its check, so a driver that honors the signal stops it', async () => {
  const reason = new Error('the host stops');
  // A driver that honors the signal of a query, over a database it never reaches.
  const driver: PostgresSession = {
    query: async (_sql, _parameters, options) => {
      options?.signal?.throwIfAborted();
      throw new Error('no signal reached the query');
    },
    transaction: async (work) => work(driver),
  };

  await assert.rejects(
    PostgresCheckpointStore.open({
      session: driver,
      signal: AbortSignal.abort(reason),
    }),
    (error) => error === reason,
  );
});

test('a stored position that is not JSON makes the claim reject with CorruptCheckpointError', async () => {
  await using database = await new Postgres({
    environment: process.env,
  }).database();
  const pool = database.pool();
  await PostgresCheckpointStore.declaration().apply(session(pool), {
    rows: 'keep',
  });
  const group = new ConsumerGroup(
    'copy',
    await PostgresCheckpointStore.open({ session: session(pool) }),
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
