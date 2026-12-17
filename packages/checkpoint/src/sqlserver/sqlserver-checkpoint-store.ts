import { hash } from 'node:crypto';

import { FencingToken } from '@zukhruf/fencing';
import { SqlServerDeclaration } from '@zukhruf/schema-drift/sqlserver';
import {
  type SqlServerQueryable,
  quoteIdentifier,
} from '@zukhruf/sql/sqlserver';

import { batches } from '../batches.ts';
import type { CheckpointStore } from '../checkpoint-store.ts';
import type {
  CheckpointKey,
  CheckpointSummary,
  Json,
  StateChanges,
  StoredCheckpoint,
  StoredValue,
} from '../checkpoint.ts';
import { CheckpointFencedError, CorruptCheckpointError } from '../errors.ts';
import { PAGE_BYTES, PAGE_ROWS } from '../pages.ts';

/** The write of a commit: it runs in the commit's transaction. */
export type SqlServerWrite = (transaction: SqlServerQueryable) => Promise<void>;

/**
 * Keeps checkpoints in two tables of a SQL Server schema (ADR 0011). A key of
 * SQL Server's index holds at most 900 bytes, so each row is keyed by the
 * SHA-256 of its names, as elt's checkpoint store keyed its copies.
 */
export class SqlServerCheckpointStore implements CheckpointStore<SqlServerWrite> {
  readonly #queryable: SqlServerQueryable;
  readonly #checkpoints: string;
  readonly #states: string;

  private constructor(queryable: SqlServerQueryable, schema: string) {
    this.#queryable = queryable;
    this.#checkpoints = `${quoteIdentifier(schema)}.zukhruf_checkpoints`;
    this.#states = `${quoteIdentifier(schema)}.zukhruf_checkpoint_states`;
  }

  /**
   * The two tables of the store in a schema, with the ledger of schema-drift
   * in the same schema. The host applies it before the first store opens
   * (ADR 0014).
   */
  static declaration(schema = 'dbo'): SqlServerDeclaration {
    return new SqlServerDeclaration(
      [
        `CREATE TABLE ${quoteIdentifier(schema)}.zukhruf_checkpoints (id binary(32) NOT NULL PRIMARY KEY, consumer_group nvarchar(max) NOT NULL, stream nvarchar(max) NOT NULL, partition nvarchar(max) NOT NULL, group_id binary(32) NOT NULL, stream_id binary(32) NOT NULL, epoch bigint NOT NULL, checkpoint_id bigint NULL, version int NULL, position nvarchar(max) NULL)`,
        `CREATE TABLE ${quoteIdentifier(schema)}.zukhruf_checkpoint_states (id binary(32) NOT NULL, state_id binary(32) NOT NULL, key_id binary(32) NOT NULL, [key] nvarchar(max) NOT NULL, version int NOT NULL, value nvarchar(max) NOT NULL, PRIMARY KEY (id, state_id, key_id))`,
      ],
      { name: '@zukhruf/checkpoint/sqlserver', ledgerSchema: schema },
    );
  }

  /**
   * Checks the tables of the schema and gives the store. Throws
   * SchemaDriftError when a table is missing or stale, and runs no DDL.
   */
  static async open(options: {
    readonly queryable: SqlServerQueryable;
    readonly schema?: string;
    readonly signal?: AbortSignal;
  }): Promise<SqlServerCheckpointStore> {
    const { queryable } = options;
    const schema = options.schema ?? 'dbo';
    await SqlServerCheckpointStore.declaration(schema).check(
      queryable,
      signalOf(options),
    );
    return new SqlServerCheckpointStore(queryable, schema);
  }

  async claim(
    key: CheckpointKey,
    options?: { readonly signal?: AbortSignal },
  ): Promise<FencingToken> {
    const [row] = await this.#queryable.query(
      `MERGE ${this.#checkpoints} WITH (HOLDLOCK) AS c
       USING (SELECT @id AS id) AS s ON c.id = s.id
       WHEN MATCHED THEN UPDATE SET epoch = c.epoch + 1
       WHEN NOT MATCHED THEN INSERT (id, consumer_group, stream, partition, group_id, stream_id, epoch)
         VALUES (@id, @consumerGroup, @stream, @partition, @groupId, @streamId, 1)
       OUTPUT inserted.epoch;`,
      {
        id: checkpointId(key),
        consumerGroup: key.consumerGroup,
        stream: key.stream,
        partition: key.partition,
        groupId: groupId(key.consumerGroup),
        streamId: streamId(key.consumerGroup, key.stream),
      },
      signalOf(options),
    );
    return new FencingToken(integer(key, row, 'epoch'));
  }

  async read(
    key: CheckpointKey,
    options?: { readonly signal?: AbortSignal },
  ): Promise<StoredCheckpoint | undefined> {
    const [row] = await this.#queryable.query(
      `SELECT checkpoint_id, version, position FROM ${this.#checkpoints}
       WHERE id = @id AND checkpoint_id IS NOT NULL`,
      { id: checkpointId(key) },
      signalOf(options),
    );
    if (row === undefined) return undefined;
    return {
      checkpointId: Number(integer(key, row, 'checkpoint_id')),
      version: Number(integer(key, row, 'version')),
      json: json(key, row, 'position'),
    };
  }

  async get(
    key: CheckpointKey,
    state: string,
    keys: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, StoredValue>> {
    const rows = await this.#queryable.query(
      `SELECT [key], version, value FROM ${this.#states}
       WHERE id = @id AND state_id = @stateId AND key_id IN (SELECT CONVERT(binary(32), value, 2) FROM OPENJSON(@keys))`,
      { id: checkpointId(key), stateId: digest(state), keys: hashes(keys) },
      signalOf(options),
    );
    return new Map(rows.map((row) => [named(key, row), value(key, row)]));
  }

  /** The values of one map state in the order of their key hashes, page by page. */
  async *scan(
    key: CheckpointKey,
    state: string,
    options?: { readonly signal?: AbortSignal },
  ): AsyncIterable<readonly [string, StoredValue]> {
    let after: Buffer = Buffer.alloc(32);
    for (;;) {
      // The server sums the text of the rows in key order, and keeps each
      // row that the rows before it leave under PAGE_BYTES.
      const rows = await this.#queryable.query(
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
        signalOf(options),
      );
      // DATALENGTH counts the UTF-16 bytes of an nvarchar: two for each
      // code unit of a JavaScript string.
      let bytes = 0;
      for (const row of rows) {
        bytes +=
          2 * (text(key, row, 'key').length + text(key, row, 'value').length);
        yield [named(key, row), value(key, row)];
      }
      // A page that PAGE_BYTES did not end and that holds fewer rows than
      // PAGE_ROWS is the last.
      if (rows.length < PAGE_ROWS && bytes < PAGE_BYTES) return;
      const last = rows.at(-1)?.['key_id'];
      // A scan that stopped here would read the keys after it as gone.
      if (!Buffer.isBuffer(last))
        throw new CorruptCheckpointError(key, 'key_id is not bytes');
      after = last;
    }
  }

  async commit(
    key: CheckpointKey,
    epoch: FencingToken,
    checkpoint: StoredCheckpoint,
    changes: StateChanges,
    options?: {
      readonly signal?: AbortSignal;
      readonly write?: SqlServerWrite;
    },
  ): Promise<void> {
    const id = checkpointId(key);
    const signal = signalOf(options);
    await this.#queryable.transaction(async (transaction) => {
      const [row] = await transaction.query(
        `SELECT epoch FROM ${this.#checkpoints} WITH (UPDLOCK, HOLDLOCK) WHERE id = @id`,
        { id },
        signal,
      );
      if (row === undefined || integer(key, row, 'epoch') !== epoch.value)
        throw new CheckpointFencedError(key, epoch);
      await options?.write?.(transaction);
      for (const state of changes.cleared)
        await transaction.query(
          `DELETE FROM ${this.#states} WHERE id = @id AND state_id = @stateId`,
          { id, stateId: digest(state) },
          signal,
        );
      for (const [state, keys] of changes.deleted)
        for (const batch of batches(keys, hex, (keyHash) => keyHash.length))
          await transaction.query(
            `DELETE FROM ${this.#states}
             WHERE id = @id AND state_id = @stateId AND key_id IN (SELECT CONVERT(binary(32), value, 2) FROM OPENJSON(@keys))`,
            { id, stateId: digest(state), keys: JSON.stringify(batch) },
            signal,
          );
      for (const [state, values] of changes.set)
        for (const batch of batches(values, stateRow, stateRowBytes))
          await transaction.query(
            `MERGE ${this.#states} WITH (HOLDLOCK) AS s
             USING (SELECT CONVERT(binary(32), key_id, 2) AS key_id, [key], version, value
                    FROM OPENJSON(@rows) WITH (key_id char(64), [key] nvarchar(max), version int, value nvarchar(max))) AS r
             ON s.id = @id AND s.state_id = @stateId AND s.key_id = r.key_id
             WHEN MATCHED THEN UPDATE SET version = r.version, value = r.value
             WHEN NOT MATCHED THEN INSERT (id, state_id, key_id, [key], version, value)
               VALUES (@id, @stateId, r.key_id, r.[key], r.version, r.value);`,
            { id, stateId: digest(state), rows: JSON.stringify(batch) },
            signal,
          );
      await transaction.query(
        `UPDATE ${this.#checkpoints} SET checkpoint_id = @checkpointId, version = @version, position = @position WHERE id = @id`,
        {
          id,
          checkpointId: checkpoint.checkpointId,
          version: checkpoint.version,
          position: JSON.stringify(checkpoint.json),
        },
        signal,
      );
    });
  }

  async *list(
    consumerGroup: string,
    options?: { readonly signal?: AbortSignal; readonly stream?: string },
  ): AsyncIterable<CheckpointSummary> {
    const rows = await this.#queryable.query(
      `SELECT stream, partition, checkpoint_id, epoch FROM ${this.#checkpoints}
       WHERE group_id = @groupId AND (@streamId IS NULL OR stream_id = @streamId) AND checkpoint_id IS NOT NULL`,
      {
        groupId: groupId(consumerGroup),
        streamId:
          options?.stream === undefined
            ? null
            : streamId(consumerGroup, options.stream),
      },
      signalOf(options),
    );
    for (const row of rows) {
      const key = {
        consumerGroup,
        stream: String(row['stream']),
        partition: String(row['partition']),
      };
      yield {
        stream: key.stream,
        partition: key.partition,
        checkpointId: Number(integer(key, row, 'checkpoint_id')),
        epoch: new FencingToken(integer(key, row, 'epoch')),
      };
    }
  }

  async reset(
    consumerGroup: string,
    target: { readonly stream: string; readonly partition?: string },
    options?: { readonly signal?: AbortSignal },
  ): Promise<void> {
    const parameters = {
      streamId: streamId(consumerGroup, target.stream),
      id:
        target.partition === undefined
          ? null
          : checkpointId({
              consumerGroup,
              ...target,
              partition: target.partition,
            }),
    };
    await this.#queryable.transaction(async (transaction) => {
      await transaction.query(
        `UPDATE ${this.#checkpoints} SET epoch = epoch + 1, checkpoint_id = NULL, version = NULL, position = NULL
         WHERE stream_id = @streamId AND (@id IS NULL OR id = @id);
         DELETE s FROM ${this.#states} AS s JOIN ${this.#checkpoints} AS c ON c.id = s.id
         WHERE c.stream_id = @streamId AND (@id IS NULL OR c.id = @id);`,
        parameters,
        signalOf(options),
      );
    });
  }
}

/** The key hashes of `names` as a JSON array of hex text, for OPENJSON. */
function hashes(names: readonly string[]): string {
  return JSON.stringify(names.map(hex));
}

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

function sha256OfJson(value: unknown): Buffer {
  return hash('sha256', JSON.stringify(value), 'buffer');
}

function digest(name: string): Buffer {
  return sha256OfJson(name);
}

function checkpointId(key: CheckpointKey): Buffer {
  return sha256OfJson([key.consumerGroup, key.stream, key.partition]);
}

function groupId(consumerGroup: string): Buffer {
  return sha256OfJson([consumerGroup]);
}

function streamId(consumerGroup: string, stream: string): Buffer {
  return sha256OfJson([consumerGroup, stream]);
}

function signalOf(options?: { readonly signal?: AbortSignal }): {
  readonly signal?: AbortSignal;
} {
  return options?.signal === undefined ? {} : { signal: options.signal };
}

function integer(
  key: CheckpointKey,
  row: Record<string, unknown> | undefined,
  column: string,
): bigint {
  const cell = row?.[column];
  if (typeof cell === 'number' && Number.isInteger(cell)) return BigInt(cell);
  if (typeof cell === 'bigint') return cell;
  if (typeof cell === 'string' && /^-?\d+$/.test(cell)) return BigInt(cell);
  throw new CorruptCheckpointError(key, `${column} is not an integer`);
}

function text(
  key: CheckpointKey,
  row: Record<string, unknown>,
  column: string,
): string {
  const cell = row[column];
  if (typeof cell === 'string') return cell;
  throw new CorruptCheckpointError(key, `${column} is not text`);
}

function json(
  key: CheckpointKey,
  row: Record<string, unknown>,
  column: string,
): Json {
  const source = text(key, row, column);
  try {
    return toJson(JSON.parse(source));
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new CorruptCheckpointError(key, `${column} is not JSON`);
    throw error;
  }
}

function named(key: CheckpointKey, row: Record<string, unknown>): string {
  const name = json(key, row, 'key');
  if (typeof name === 'string') return name;
  throw new CorruptCheckpointError(key, 'key is not a JSON string');
}

function value(key: CheckpointKey, row: Record<string, unknown>): StoredValue {
  return {
    version: Number(integer(key, row, 'version')),
    json: json(key, row, 'value'),
  };
}

/** JSON.parse gives only JSON values; this gives them their type. */
function toJson(parsed: unknown): Json {
  if (
    parsed === null ||
    typeof parsed === 'boolean' ||
    typeof parsed === 'number' ||
    typeof parsed === 'string'
  )
    return parsed;
  if (Array.isArray(parsed)) return parsed.map(toJson);
  if (typeof parsed === 'object')
    return Object.fromEntries(
      Object.entries(parsed).map(([name, item]) => [name, toJson(item)]),
    );
  throw new TypeError(`JSON.parse gave ${typeof parsed}`);
}
