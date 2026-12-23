import type {
  SqlServerDatabase,
  SqlServerDatabaseTransaction,
} from '@zukhruf/database/sqlserver';
import { quoteIdentifier } from '@zukhruf/sql/sqlserver';

import { batches } from '../batches.ts';
import type {
  CheckpointKey,
  StateChanges,
  StoredCheckpoint,
  StoredValue,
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
 * The SQL of SQL Server (ADR 0019), in the schema of the database. A row is
 * keyed by the SHA-256 of its names, `binary(32)`, because an index key
 * holds 900 bytes.
 */
export class SqlServerCheckpointDriver implements CheckpointDriver<'sqlserver'> {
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
      name: '@zukhruf/checkpoint/sqlserver',
      statements: [
        `CREATE TABLE ${this.#checkpoints} (id binary(32) NOT NULL PRIMARY KEY, consumer_group nvarchar(max) NOT NULL, stream nvarchar(max) NOT NULL, partition nvarchar(max) NOT NULL, group_id binary(32) NOT NULL, stream_id binary(32) NOT NULL, epoch bigint NOT NULL, checkpoint_id bigint NULL, version int NULL, position nvarchar(max) NULL)`,
        `CREATE TABLE ${this.#states} (id binary(32) NOT NULL, state_id binary(32) NOT NULL, key_id binary(32) NOT NULL, [key] nvarchar(max) NOT NULL, version int NOT NULL, value nvarchar(max) NOT NULL, PRIMARY KEY (id, state_id, key_id))`,
      ],
    };
  }

  async provision(
    database: SqlServerDatabase,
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
    database: SqlServerDatabase,
    work: (transaction: SqlServerDatabaseTransaction) => Promise<void>,
  ): Promise<void> {
    await database.transaction(work);
  }

  async claim(
    database: SqlServerDatabase,
    key: CheckpointKey,
    signal: AbortSignal | undefined,
  ): Promise<Row | undefined> {
    // One request holds the whole transaction. XACT_ABORT makes the server roll
    // it back when an error or a cancel ends the request (ADR 0023).
    const [row] = await database.queryable.query(
      `SET XACT_ABORT ON;
       BEGIN TRANSACTION;
       ${lockStream('Shared')}
       MERGE ${this.#checkpoints} WITH (HOLDLOCK) AS c
       USING (SELECT @id AS id) AS s ON c.id = s.id
       WHEN MATCHED THEN UPDATE SET epoch = c.epoch + 1
       WHEN NOT MATCHED THEN INSERT (id, consumer_group, stream, partition, group_id, stream_id, epoch)
         VALUES (@id, @consumerGroup, @stream, @partition, @groupId, @streamId, 1)
       OUTPUT inserted.epoch;
       COMMIT TRANSACTION;`,
      {
        id: checkpointId(key),
        consumerGroup: key.consumerGroup,
        stream: key.stream,
        partition: key.partition,
        groupId: groupId(key.consumerGroup),
        streamId: streamId(key.consumerGroup, key.stream),
        streamLock: streamLock(key.consumerGroup, key.stream),
      },
      queryOptions(signal),
    );
    return row;
  }

  async read(
    database: SqlServerDatabase,
    key: CheckpointKey,
    signal: AbortSignal | undefined,
  ): Promise<Row | undefined> {
    const [row] = await database.queryable.query(
      `SELECT checkpoint_id, version, position FROM ${this.#checkpoints}
       WHERE id = @id AND checkpoint_id IS NOT NULL`,
      { id: checkpointId(key) },
      queryOptions(signal),
    );
    return row;
  }

  async get(
    database: SqlServerDatabase,
    key: CheckpointKey,
    state: string,
    keys: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<readonly Row[]> {
    return await database.queryable.query(
      `SELECT [key], version, value FROM ${this.#states}
       WHERE id = @id AND state_id = @stateId AND key_id IN (SELECT CONVERT(binary(32), value, 2) FROM OPENJSON(@keys))`,
      {
        id: checkpointId(key),
        stateId: digest(state),
        keys: JSON.stringify(keys.map(hex)),
      },
      queryOptions(signal),
    );
  }

  /** A page of the values in the order of their key hashes (ADR 0017). */
  async scan(
    database: SqlServerDatabase,
    key: CheckpointKey,
    state: string,
    signal: AbortSignal | undefined,
  ): Promise<Page<'sqlserver'>> {
    const page = async (after: Buffer): Promise<Page<'sqlserver'>> => {
      // The server sums the text of the rows in key order, and keeps each
      // row that the rows before it leave under PAGE_BYTES.
      const rows = await database.queryable.query(
        `SELECT key_id, [key], version, value FROM (
           SELECT TOP (${PAGE_ROWS}) key_id, [key], version, value,
             SUM(DATALENGTH([key]) + DATALENGTH(value)) OVER (ORDER BY key_id ROWS UNBOUNDED PRECEDING) AS bytes
           FROM ${this.#states}
           WHERE id = @id AND state_id = @stateId AND key_id > @after
           ORDER BY key_id
         ) page
         WHERE bytes - DATALENGTH([key]) - DATALENGTH(value) < ${PAGE_BYTES}
         ORDER BY key_id`,
        { id: checkpointId(key), stateId: digest(state), after },
        queryOptions(signal),
      );
      const bytes = rows.reduce(
        (sum, row) =>
          sum + utf16(text(key, row, 'key')) + utf16(text(key, row, 'value')),
        0,
      );
      return {
        rows,
        next: lastPage(rows, bytes)
          ? undefined
          : () => page(cursor(key, rows, 'key_id')),
      };
    };
    return await page(Buffer.alloc(32));
  }

  async fence(
    transaction: SqlServerDatabaseTransaction,
    key: CheckpointKey,
    signal: AbortSignal | undefined,
  ): Promise<Row | undefined> {
    const [row] = await transaction.queryable.query(
      `SELECT epoch FROM ${this.#checkpoints} WITH (UPDLOCK, HOLDLOCK) WHERE id = @id`,
      { id: checkpointId(key) },
      queryOptions(signal),
    );
    return row;
  }

  async write(
    transaction: SqlServerDatabaseTransaction,
    write: Write<'sqlserver'>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await write(transaction);
    signal?.throwIfAborted();
  }

  /** Batches with OPENJSON, one request at a time (ADR 0015). */
  async save(
    transaction: SqlServerDatabaseTransaction,
    key: CheckpointKey,
    checkpoint: StoredCheckpoint,
    changes: StateChanges,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const { queryable } = transaction;
    const id = checkpointId(key);
    for (const state of changes.cleared)
      await queryable.query(
        `DELETE FROM ${this.#states} WHERE id = @id AND state_id = @stateId`,
        { id, stateId: digest(state) },
        queryOptions(signal),
      );
    for (const [state, keys] of changes.deleted)
      for (const batch of batches(keys, hex, (keyHash) => keyHash.length))
        await queryable.query(
          `DELETE FROM ${this.#states}
           WHERE id = @id AND state_id = @stateId AND key_id IN (SELECT CONVERT(binary(32), value, 2) FROM OPENJSON(@keys))`,
          { id, stateId: digest(state), keys: JSON.stringify(batch) },
          queryOptions(signal),
        );
    for (const [state, values] of changes.set)
      for (const batch of batches(values, stateRow, stateRowBytes))
        await queryable.query(
          `MERGE ${this.#states} WITH (HOLDLOCK) AS s
           USING (SELECT CONVERT(binary(32), key_id, 2) AS key_id, [key], version, value
                  FROM OPENJSON(@rows) WITH (key_id char(64), [key] nvarchar(max), version int, value nvarchar(max))) AS r
           ON s.id = @id AND s.state_id = @stateId AND s.key_id = r.key_id
           WHEN MATCHED THEN UPDATE SET version = r.version, value = r.value
           WHEN NOT MATCHED THEN INSERT (id, state_id, key_id, [key], version, value)
             VALUES (@id, @stateId, r.key_id, r.[key], r.version, r.value);`,
          { id, stateId: digest(state), rows: JSON.stringify(batch) },
          queryOptions(signal),
        );
    await queryable.query(
      `UPDATE ${this.#checkpoints} SET checkpoint_id = @checkpointId, version = @version, position = @position WHERE id = @id`,
      {
        id,
        checkpointId: checkpoint.checkpointId,
        version: checkpoint.version,
        position: JSON.stringify(checkpoint.json),
      },
      queryOptions(signal),
    );
  }

  /** A page of the checkpoints in the order of their id hashes (ADR 0017). */
  async list(
    database: SqlServerDatabase,
    consumerGroup: string,
    stream: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Page<'sqlserver'>> {
    const group = { consumerGroup, stream: stream ?? '', partition: '' };
    const page = async (after: Buffer): Promise<Page<'sqlserver'>> => {
      const rows = await database.queryable.query(
        `SELECT id, stream, partition, checkpoint_id, epoch FROM (
           SELECT TOP (${PAGE_ROWS}) id, stream, partition, checkpoint_id, epoch,
             SUM(DATALENGTH(stream) + DATALENGTH(partition)) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING) AS bytes
           FROM ${this.#checkpoints}
           WHERE group_id = @groupId AND (@streamId IS NULL OR stream_id = @streamId) AND checkpoint_id IS NOT NULL AND id > @after
           ORDER BY id
         ) page
         WHERE bytes - DATALENGTH(stream) - DATALENGTH(partition) < ${PAGE_BYTES}
         ORDER BY id`,
        {
          groupId: groupId(consumerGroup),
          streamId:
            stream === undefined ? null : streamId(consumerGroup, stream),
          after,
        },
        queryOptions(signal),
      );
      const bytes = rows.reduce(
        (sum, row) =>
          sum +
          utf16(text(group, row, 'stream')) +
          utf16(text(group, row, 'partition')),
        0,
      );
      return {
        rows,
        next: lastPage(rows, bytes)
          ? undefined
          : () => page(cursor(group, rows, 'id')),
      };
    };
    return await page(Buffer.alloc(32));
  }

  async reset(
    transaction: SqlServerDatabaseTransaction,
    consumerGroup: string,
    target: { readonly stream: string; readonly partition?: string },
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await transaction.queryable.query(
      `${lockStream('Exclusive')}
       UPDATE ${this.#checkpoints} SET epoch = epoch + 1, checkpoint_id = NULL, version = NULL, position = NULL
       WHERE stream_id = @streamId AND (@id IS NULL OR id = @id);
       DELETE s FROM ${this.#states} AS s JOIN ${this.#checkpoints} AS c ON c.id = s.id
       WHERE c.stream_id = @streamId AND (@id IS NULL OR c.id = @id);`,
      {
        streamId: streamId(consumerGroup, target.stream),
        id: resetId(consumerGroup, target),
        streamLock: streamLock(consumerGroup, target.stream),
      },
      queryOptions(signal),
    );
  }
}

/** The name of the application lock of a stream of a consumer group. */
function streamLock(consumerGroup: string, stream: string): string {
  return `@zukhruf/checkpoint ${streamId(consumerGroup, stream).toHex()}`;
}

/**
 * Takes the lock that `@streamLock` names, and holds it to the end of the
 * transaction. sp_getapplock reports a lock that it did not grant only as a
 * negative result code: a timeout, a cancel or a deadlock.
 */
function lockStream(mode: 'Shared' | 'Exclusive'): string {
  return `DECLARE @locked int;
       EXEC @locked = sys.sp_getapplock @Resource = @streamLock, @LockMode = '${mode}', @LockOwner = 'Transaction';
       IF @locked < 0 THROW 51000, N'The lock of a stream of @zukhruf/checkpoint was not granted.', 1;`;
}

/** DATALENGTH counts the UTF-16 bytes of an nvarchar: two for each code unit. */
function utf16(value: string): number {
  return 2 * value.length;
}

/** The key hash of a name as hex text, for OPENJSON. */
function hex(name: string): string {
  return digest(name).toHex();
}

/** A map state value as one row of OPENJSON's rows: its names are the columns. */
type StateRow = {
  readonly key_id: string;
  readonly key: string;
  readonly version: number;
  readonly value: string;
};

function stateRow([name, stored]: readonly [string, StoredValue]): StateRow {
  return {
    key_id: hex(name),
    key: JSON.stringify(name),
    version: stored.version,
    value: JSON.stringify(stored.json),
  };
}

function stateRowBytes(written: StateRow): number {
  return Buffer.byteLength(written.key) + Buffer.byteLength(written.value);
}
