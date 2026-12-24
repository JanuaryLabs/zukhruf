import type {
  SqliteDatabase,
  SqliteDatabaseTransaction,
} from '@zukhruf/database/sqlite';

import type {
  CheckpointKey,
  StateChanges,
  StoredCheckpoint,
} from '../checkpoint.ts';
import type { Write } from '../engines.ts';
import type { Row } from '../rows.ts';
import {
  type CheckpointDriver,
  type Page,
  queryOptions,
} from './checkpoint-driver.ts';

// A read takes its rows a page at a time with all(), so no statement of the
// host's database stays open while the caller holds a row (#6514).
const PAGE = 1000;

/** The two tables, which the database provisions with rows 'keep' (ADR 0021). */
const declaration = {
  name: '@zukhruf/checkpoint/sqlite',
  statements: [
    `CREATE TABLE zukhruf_checkpoints (consumer_group TEXT NOT NULL, stream TEXT NOT NULL, partition TEXT NOT NULL, epoch INTEGER NOT NULL, checkpoint_id INTEGER, version INTEGER, position TEXT, PRIMARY KEY (consumer_group, stream, partition)) STRICT`,
    `CREATE TABLE zukhruf_checkpoint_states (consumer_group TEXT NOT NULL, stream TEXT NOT NULL, partition TEXT NOT NULL, state TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (consumer_group, stream, partition, state, key)) STRICT, WITHOUT ROWID`,
  ],
};

/**
 * The SQL of SQLite (ADR 0019). node:sqlite is synchronous, so each verb runs
 * to its end before it returns, and a commit or a reset, its write included,
 * runs in one synchronous transaction that no other code on the connection can
 * enter (ADRs 0020 and 0023). A row is keyed by its names as text: SQLite has
 * no limit of an index key.
 */
export class SqliteCheckpointDriver implements CheckpointDriver<'sqlite'> {
  provision(database: SqliteDatabase, signal: AbortSignal | undefined): void {
    database.provision(declaration, { rows: 'keep', ...queryOptions(signal) });
  }

  chain<T, R>(value: T, next: (value: T) => R): R {
    return next(value);
  }

  /** Runs the step at once: an async function runs to its first await. */
  async promised<T>(step: () => T): Promise<T> {
    return step();
  }

  /**
   * The BEGIN IMMEDIATE of the database takes the write lock before the fence
   * reads the epoch.
   */
  transaction(
    database: SqliteDatabase,
    work: (transaction: SqliteDatabaseTransaction) => void,
  ): void {
    database.transaction(work);
  }

  claim(database: SqliteDatabase, key: CheckpointKey): Row | undefined {
    return database.connection
      .prepare(
        `INSERT INTO zukhruf_checkpoints (consumer_group, stream, partition, epoch) VALUES (?, ?, ?, 1)
         ON CONFLICT DO UPDATE SET epoch = epoch + 1 RETURNING epoch`,
      )
      .get(key.consumerGroup, key.stream, key.partition);
  }

  read(database: SqliteDatabase, key: CheckpointKey): Row | undefined {
    return database.connection
      .prepare(
        `SELECT checkpoint_id, version, position FROM zukhruf_checkpoints
         WHERE consumer_group = ? AND stream = ? AND partition = ? AND checkpoint_id IS NOT NULL`,
      )
      .get(key.consumerGroup, key.stream, key.partition);
  }

  get(
    database: SqliteDatabase,
    key: CheckpointKey,
    state: string,
    keys: readonly string[],
  ): readonly Row[] {
    const select = database.connection.prepare(
      `SELECT key, version, value FROM zukhruf_checkpoint_states
       WHERE consumer_group = ? AND stream = ? AND partition = ? AND state = ? AND key = ?`,
    );
    return keys.flatMap((name) => {
      const row = select.get(
        key.consumerGroup,
        key.stream,
        key.partition,
        state,
        JSON.stringify(name),
      );
      return row === undefined ? [] : [row];
    });
  }

  scan(
    database: SqliteDatabase,
    key: CheckpointKey,
    state: string,
  ): Page<'sqlite'> {
    const where = [key.consumerGroup, key.stream, key.partition, state];
    const select = (after: string) =>
      database.connection.prepare(
        `SELECT key, version, value FROM zukhruf_checkpoint_states
         WHERE consumer_group = ? AND stream = ? AND partition = ? AND state = ? ${after}
         ORDER BY key LIMIT ${PAGE}`,
      );
    const next = select('AND key > ?');
    const page = (rows: readonly Row[]): Page<'sqlite'> => ({
      rows,
      next:
        rows.length < PAGE
          ? undefined
          : () => page(next.all(...where, String(rows.at(-1)?.['key']))),
    });
    return page(select('').all(...where));
  }

  fence(
    transaction: SqliteDatabaseTransaction,
    key: CheckpointKey,
  ): Row | undefined {
    return transaction.connection
      .prepare(
        `SELECT epoch FROM zukhruf_checkpoints WHERE consumer_group = ? AND stream = ? AND partition = ?`,
      )
      .get(key.consumerGroup, key.stream, key.partition);
  }

  /**
   * The write returns undefined: the awaited part of an async write would run
   * after the transaction, so a write that gives anything else is refused, and
   * the commit or the reset rolls back.
   */
  write(transaction: SqliteDatabaseTransaction, write: Write<'sqlite'>): void {
    // The type says undefined; a host whose types are looser can give more.
    const run: (transaction: SqliteDatabaseTransaction) => unknown = write;
    const written = run(transaction);
    if (written !== undefined)
      throw new TypeError(
        'The write of a SQLite commit or reset runs synchronously in its transaction, as node:sqlite does: it must return undefined, not a promise.',
      );
  }

  /** One statement for each row: node:sqlite runs each in the process (ADR 0015, point 4). */
  save(
    transaction: SqliteDatabaseTransaction,
    key: CheckpointKey,
    checkpoint: StoredCheckpoint,
    changes: StateChanges,
  ): void {
    const { connection } = transaction;
    const where = [key.consumerGroup, key.stream, key.partition] as const;
    const clear = connection.prepare(
      `DELETE FROM zukhruf_checkpoint_states WHERE consumer_group = ? AND stream = ? AND partition = ? AND state = ?`,
    );
    for (const state of changes.cleared) clear.run(...where, state);
    const remove = connection.prepare(
      `DELETE FROM zukhruf_checkpoint_states WHERE consumer_group = ? AND stream = ? AND partition = ? AND state = ? AND key = ?`,
    );
    for (const [state, keys] of changes.deleted)
      for (const removed of keys)
        remove.run(...where, state, JSON.stringify(removed));
    const put = connection.prepare(
      `INSERT INTO zukhruf_checkpoint_states (consumer_group, stream, partition, state, key, version, value) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET version = excluded.version, value = excluded.value`,
    );
    for (const [state, values] of changes.set)
      for (const [name, entry] of values)
        put.run(
          ...where,
          state,
          JSON.stringify(name),
          entry.version,
          JSON.stringify(entry.json),
        );
    connection
      .prepare(
        `UPDATE zukhruf_checkpoints SET checkpoint_id = ?, version = ?, position = ?
         WHERE consumer_group = ? AND stream = ? AND partition = ?`,
      )
      .run(
        checkpoint.checkpointId,
        checkpoint.version,
        JSON.stringify(checkpoint.json),
        ...where,
      );
  }

  list(
    database: SqliteDatabase,
    consumerGroup: string,
    stream: string | undefined,
  ): Page<'sqlite'> {
    const where = [consumerGroup, stream ?? null, stream ?? null];
    const select = (after: string) =>
      database.connection.prepare(
        `SELECT stream, partition, checkpoint_id, epoch FROM zukhruf_checkpoints
         WHERE consumer_group = ? AND (? IS NULL OR stream = ?) AND checkpoint_id IS NOT NULL ${after}
         ORDER BY stream, partition LIMIT ${PAGE}`,
      );
    const next = select('AND (stream, partition) > (?, ?)');
    const page = (rows: readonly Row[]): Page<'sqlite'> => {
      const last = rows.at(-1);
      return {
        rows,
        next:
          rows.length < PAGE
            ? undefined
            : () =>
                page(
                  next.all(
                    ...where,
                    String(last?.['stream']),
                    String(last?.['partition']),
                  ),
                ),
      };
    };
    return page(select('').all(...where));
  }

  reset(
    transaction: SqliteDatabaseTransaction,
    consumerGroup: string,
    target: { readonly stream: string; readonly partition?: string },
  ): void {
    const { connection } = transaction;
    const partition = target.partition ?? null;
    connection
      .prepare(
        `UPDATE zukhruf_checkpoints SET epoch = epoch + 1, checkpoint_id = NULL, version = NULL, position = NULL
         WHERE consumer_group = ? AND stream = ? AND (? IS NULL OR partition = ?)`,
      )
      .run(consumerGroup, target.stream, partition, partition);
    connection
      .prepare(
        `DELETE FROM zukhruf_checkpoint_states
         WHERE consumer_group = ? AND stream = ? AND (? IS NULL OR partition = ?)`,
      )
      .run(consumerGroup, target.stream, partition, partition);
  }
}
