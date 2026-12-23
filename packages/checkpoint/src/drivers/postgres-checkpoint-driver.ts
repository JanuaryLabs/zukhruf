import type {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import { type PostgresParameter, quoteIdentifier } from '@zukhruf/sql/postgres';

import { batches } from '../batches.ts';
import type {
  CheckpointKey,
  StateChanges,
  StoredCheckpoint,
} from '../checkpoint.ts';
import type { Write } from '../engines.ts';
import { PAGE_BYTES, PAGE_ROWS, cursor, lastPage } from '../pages.ts';
import { type Row, text } from '../rows.ts';
import {
  type CheckpointDriver,
  type Page,
  queryOptions,
} from './checkpoint-driver.ts';
import {
  checkpointId,
  digest,
  groupId,
  resetId,
  streamId,
} from './key-hashes.ts';

/**
 * The SQL of Postgres (ADR 0019), in the schema of the database. A row is
 * keyed by the SHA-256 of its names, `bytea`, because an index entry holds
 * about 2700 bytes.
 */
export class PostgresCheckpointDriver implements CheckpointDriver<'postgres'> {
  readonly #declaration: {
    readonly name: string;
    readonly statements: readonly string[];
  };
  readonly #checkpoints: string;
  readonly #states: string;

  constructor(schema: string) {
    this.#checkpoints = `${quoteIdentifier(schema)}.zukhruf_checkpoints`;
    this.#states = `${quoteIdentifier(schema)}.zukhruf_checkpoint_states`;
    this.#declaration = {
      name: '@zukhruf/checkpoint/postgres',
      statements: [
        `CREATE TABLE ${this.#checkpoints} (id bytea PRIMARY KEY, consumer_group text NOT NULL, stream text NOT NULL, partition text NOT NULL, group_id bytea NOT NULL, stream_id bytea NOT NULL, epoch bigint NOT NULL, checkpoint_id bigint, version integer, position text)`,
        `CREATE TABLE ${this.#states} (id bytea NOT NULL, state_id bytea NOT NULL, key_id bytea NOT NULL, key text NOT NULL, version integer NOT NULL, value text NOT NULL, PRIMARY KEY (id, state_id, key_id))`,
      ],
    };
  }

  async provision(
    database: PostgresDatabase,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await database.provision(this.#declaration, {
      rows: 'keep',
      ...queryOptions(signal),
    });
  }

  async chain<T, R>(
    value: Promise<T>,
    next: (value: T) => Promise<R>,
  ): Promise<R> {
    return await next(await value);
  }

  async promised<T>(step: () => Promise<T>): Promise<T> {
    return await step();
  }

  async transaction(
    database: PostgresDatabase,
    work: (transaction: PostgresDatabaseTransaction) => Promise<void>,
  ): Promise<void> {
    await database.transaction(work);
  }

  async claim(
    database: PostgresDatabase,
    key: CheckpointKey,
    signal: AbortSignal | undefined,
  ): Promise<Row | undefined> {
    // The insert gets its one row from the CTE, so it runs only after the
    // server granted the lock of the stream. ON CONFLICT reads the newest
    // committed row, also when the statement waited (ADR 0023).
    const [row] = await database.queryable.query(
      `WITH locked AS MATERIALIZED (SELECT pg_catalog.pg_advisory_xact_lock_shared($7))
       INSERT INTO ${this.#checkpoints} AS c (id, consumer_group, stream, partition, group_id, stream_id, epoch)
       SELECT $1, $2, $3, $4, $5, $6, 1 FROM locked
       ON CONFLICT (id) DO UPDATE SET epoch = c.epoch + 1 RETURNING epoch`,
      [
        checkpointId(key),
        key.consumerGroup,
        key.stream,
        key.partition,
        groupId(key.consumerGroup),
        streamId(key.consumerGroup, key.stream),
        streamLock(key.consumerGroup, key.stream),
      ],
      queryOptions(signal),
    );
    return row;
  }

  async read(
    database: PostgresDatabase,
    key: CheckpointKey,
    signal: AbortSignal | undefined,
  ): Promise<Row | undefined> {
    const [row] = await database.queryable.query(
      `SELECT checkpoint_id, version, position FROM ${this.#checkpoints}
       WHERE id = $1 AND checkpoint_id IS NOT NULL`,
      [checkpointId(key)],
      queryOptions(signal),
    );
    return row;
  }

  async get(
    database: PostgresDatabase,
    key: CheckpointKey,
    state: string,
    keys: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<readonly Row[]> {
    return await database.queryable.query(
      `SELECT key, version, value FROM ${this.#states}
       WHERE id = $1 AND state_id = $2 AND key_id = ANY($3::bytea[])`,
      [checkpointId(key), digest(state), keys.map(digest)],
      queryOptions(signal),
    );
  }

  /** A page of the values in the order of their key hashes (ADR 0017). */
  async scan(
    database: PostgresDatabase,
    key: CheckpointKey,
    state: string,
    signal: AbortSignal | undefined,
  ): Promise<Page<'postgres'>> {
    const page = async (after: Buffer): Promise<Page<'postgres'>> => {
      // The server sums the text of the rows in key order, and keeps each
      // row that the rows before it leave under PAGE_BYTES.
      const rows = await database.queryable.query(
        `SELECT key_id, key, version, value FROM (
           SELECT key_id, key, version, value,
             sum(octet_length(key) + octet_length(value)) OVER (ORDER BY key_id ROWS UNBOUNDED PRECEDING) AS bytes
           FROM ${this.#states}
           WHERE id = $1 AND state_id = $2 AND key_id > $3
           ORDER BY key_id LIMIT ${PAGE_ROWS}
         ) page
         WHERE bytes - octet_length(key) - octet_length(value) < ${PAGE_BYTES}
         ORDER BY key_id`,
        [checkpointId(key), digest(state), after],
        queryOptions(signal),
      );
      // octet_length counts the UTF-8 bytes of the text.
      const bytes = rows.reduce(
        (sum, row) =>
          sum +
          Buffer.byteLength(text(key, row, 'key')) +
          Buffer.byteLength(text(key, row, 'value')),
        0,
      );
      return {
        rows,
        next: lastPage(rows, bytes)
          ? undefined
          : () => page(cursor(key, rows, 'key_id')),
      };
    };
    // The empty bytea sorts before every key hash.
    return await page(Buffer.alloc(0));
  }

  async fence(
    transaction: PostgresDatabaseTransaction,
    key: CheckpointKey,
    signal: AbortSignal | undefined,
  ): Promise<Row | undefined> {
    const [row] = await transaction.queryable.query(
      `SELECT epoch FROM ${this.#checkpoints} WHERE id = $1 FOR UPDATE`,
      [checkpointId(key)],
      queryOptions(signal),
    );
    return row;
  }

  async write(
    transaction: PostgresDatabaseTransaction,
    write: Write<'postgres'>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await write(transaction);
    signal?.throwIfAborted();
  }

  async save(
    transaction: PostgresDatabaseTransaction,
    key: CheckpointKey,
    checkpoint: StoredCheckpoint,
    changes: StateChanges,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const id = checkpointId(key);
    // No statement below needs the reply of another, so each goes out
    // without a wait for the one before. The commit waits once for each
    // batch of key changes, before it encodes the next (ADR 0016). The
    // transaction answers in the order sent, so the first error is that of
    // the first statement that failed, not the abort of those after it.
    const send = (sql: string, parameters: PostgresParameter[]) =>
      transaction.queryable.query(sql, parameters, queryOptions(signal));
    let pending = [
      send(
        `UPDATE ${this.#checkpoints} SET checkpoint_id = $2, version = $3, position = $4 WHERE id = $1`,
        [
          id,
          checkpoint.checkpointId,
          checkpoint.version,
          JSON.stringify(checkpoint.json),
        ],
      ),
    ];
    if (changes.cleared.size > 0)
      pending.push(
        send(
          `DELETE FROM ${this.#states} WHERE id = $1 AND state_id = ANY($2::bytea[])`,
          [id, [...changes.cleared].map(digest)],
        ),
      );
    for (const batch of batches(
      keyChanges(changes),
      (row) => row,
      changeBytes,
    )) {
      const deleted = batch.filter((row) => row.kind === 'deleted');
      const set = batch.filter((row) => row.kind === 'set');
      if (deleted.length > 0)
        pending.push(
          send(
            `DELETE FROM ${this.#states} AS s USING unnest($2::bytea[], $3::bytea[]) AS t(state_id, key_id)
             WHERE s.id = $1 AND s.state_id = t.state_id AND s.key_id = t.key_id`,
            [
              id,
              deleted.map((row) => row.stateId),
              deleted.map((row) => row.keyId),
            ],
          ),
        );
      if (set.length > 0)
        pending.push(
          send(
            `INSERT INTO ${this.#states} (id, state_id, key_id, key, version, value)
             SELECT $1, s, i, k, v, j FROM unnest($2::bytea[], $3::bytea[], $4::text[], $5::integer[], $6::text[]) AS t(s, i, k, v, j)
             ON CONFLICT (id, state_id, key_id) DO UPDATE SET version = excluded.version, value = excluded.value`,
            [
              id,
              set.map((row) => row.stateId),
              set.map((row) => row.keyId),
              set.map((row) => row.key),
              set.map((row) => row.version),
              set.map((row) => row.value),
            ],
          ),
        );
      await Promise.all(pending);
      pending = [];
    }
    await Promise.all(pending);
  }

  /** A page of the checkpoints in the order of their id hashes (ADR 0017). */
  async list(
    database: PostgresDatabase,
    consumerGroup: string,
    stream: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Page<'postgres'>> {
    const group = { consumerGroup, stream: stream ?? '', partition: '' };
    const page = async (after: Buffer): Promise<Page<'postgres'>> => {
      const rows = await database.queryable.query(
        `SELECT id, stream, partition, checkpoint_id, epoch FROM (
           SELECT id, stream, partition, checkpoint_id, epoch,
             sum(octet_length(stream) + octet_length(partition)) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING) AS bytes
           FROM ${this.#checkpoints}
           WHERE group_id = $1 AND ($2::bytea IS NULL OR stream_id = $2) AND checkpoint_id IS NOT NULL AND id > $3
           ORDER BY id LIMIT ${PAGE_ROWS}
         ) page
         WHERE bytes - octet_length(stream) - octet_length(partition) < ${PAGE_BYTES}
         ORDER BY id`,
        [
          groupId(consumerGroup),
          stream === undefined ? null : streamId(consumerGroup, stream),
          after,
        ],
        queryOptions(signal),
      );
      const bytes = rows.reduce(
        (sum, row) =>
          sum +
          Buffer.byteLength(text(group, row, 'stream')) +
          Buffer.byteLength(text(group, row, 'partition')),
        0,
      );
      return {
        rows,
        next: lastPage(rows, bytes)
          ? undefined
          : () => page(cursor(group, rows, 'id')),
      };
    };
    return await page(Buffer.alloc(0));
  }

  async reset(
    transaction: PostgresDatabaseTransaction,
    consumerGroup: string,
    target: { readonly stream: string; readonly partition?: string },
    signal: AbortSignal | undefined,
  ): Promise<void> {
    // A statement of its own: the UPDATE then sees each partition that a claim
    // added before the server granted the lock (ADR 0023).
    await transaction.queryable.query(
      'SELECT pg_catalog.pg_advisory_xact_lock($1)',
      [streamLock(consumerGroup, target.stream)],
      queryOptions(signal),
    );
    const parameters = [
      streamId(consumerGroup, target.stream),
      resetId(consumerGroup, target),
    ];
    await transaction.queryable.query(
      `UPDATE ${this.#checkpoints} SET epoch = epoch + 1, checkpoint_id = NULL, version = NULL, position = NULL
       WHERE stream_id = $1 AND ($2::bytea IS NULL OR id = $2)`,
      parameters,
      queryOptions(signal),
    );
    await transaction.queryable.query(
      `DELETE FROM ${this.#states} AS s USING ${this.#checkpoints} AS c
       WHERE c.id = s.id AND c.stream_id = $1 AND ($2::bytea IS NULL OR c.id = $2)`,
      parameters,
      queryOptions(signal),
    );
  }
}

/**
 * The key of the advisory lock of a stream of a consumer group: the first 64
 * bits of its id. Two streams with the same bits only wait for each other.
 */
function streamLock(consumerGroup: string, stream: string): bigint {
  return streamId(consumerGroup, stream).readBigInt64BE();
}

/** A key that a commit deletes from a map state, or sets in it, as one row of a batch. */
type KeyChange =
  | {
      readonly kind: 'deleted';
      readonly stateId: Buffer;
      readonly keyId: Buffer;
    }
  | {
      readonly kind: 'set';
      readonly stateId: Buffer;
      readonly keyId: Buffer;
      readonly key: string;
      readonly version: number;
      readonly value: string;
    };

/**
 * The deleted keys, then the set values, of each map state of a commit, one
 * at a time, so that a batch encodes only its own rows (ADR 0015).
 */
function* keyChanges(changes: StateChanges): Generator<KeyChange> {
  for (const [state, keys] of changes.deleted) {
    const stateId = digest(state);
    for (const name of keys)
      yield { kind: 'deleted', stateId, keyId: digest(name) };
  }
  for (const [state, values] of changes.set) {
    const stateId = digest(state);
    for (const [name, stored] of values)
      yield {
        kind: 'set',
        stateId,
        keyId: digest(name),
        key: JSON.stringify(name),
        version: stored.version,
        value: JSON.stringify(stored.json),
      };
  }
}

/** The bytes of a row for the bound of a batch: its key hash, or its key and value text. */
function changeBytes(row: KeyChange): number {
  return row.kind === 'deleted'
    ? row.keyId.length
    : Buffer.byteLength(row.key) + Buffer.byteLength(row.value);
}
