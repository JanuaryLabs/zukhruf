import { hash } from 'node:crypto';

import { FencingToken } from '@zukhruf/fencing';
import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import type {
  PostgresParameter,
  PostgresQueryable,
} from '@zukhruf/sql/postgres';

import { batches } from '../batches.ts';
import type { CheckpointStore } from '../checkpoint-store.ts';
import type {
  CheckpointKey,
  CheckpointSummary,
  Json,
  SignalOption,
  StateChanges,
  StoredCheckpoint,
  StoredValue,
} from '../checkpoint.ts';
import { CheckpointFencedError, CorruptCheckpointError } from '../errors.ts';

/** The write of a commit: it runs in the commit's transaction. */
export type PostgresWrite = (transaction: PostgresQueryable) => Promise<void>;

const PAGE = 1000;

/**
 * Keeps checkpoints in two tables of a Postgres schema (ADR 0011). A
 * destination in the same database commits its output with the checkpoint,
 * in the `write` of the commit. An entry of a Postgres index holds at most
 * about 2700 bytes, so each row is keyed by the SHA-256 of its names, as the
 * SQL Server store keys its rows, and the names are kept in columns that no
 * index holds.
 */
export class PostgresCheckpointStore implements CheckpointStore<PostgresWrite> {
  readonly #queryable: PostgresQueryable;
  readonly #checkpoints: string;
  readonly #states: string;

  private constructor(queryable: PostgresQueryable, schema: string) {
    this.#queryable = queryable;
    this.#checkpoints = `${identifier(schema)}.zukhruf_checkpoints`;
    this.#states = `${identifier(schema)}.zukhruf_checkpoint_states`;
  }

  /**
   * The two tables of the store in a schema, with the ledger of schema-drift
   * in the same schema. The host applies it before the first store opens
   * (ADR 0014).
   */
  static declaration(schema = 'public'): PostgresDeclaration {
    return new PostgresDeclaration(
      [
        `CREATE TABLE ${identifier(schema)}.zukhruf_checkpoints (id bytea PRIMARY KEY, consumer_group text NOT NULL, stream text NOT NULL, partition text NOT NULL, group_id bytea NOT NULL, stream_id bytea NOT NULL, epoch bigint NOT NULL, checkpoint_id bigint, version integer, position text)`,
        `CREATE TABLE ${identifier(schema)}.zukhruf_checkpoint_states (id bytea NOT NULL, state_id bytea NOT NULL, key_id bytea NOT NULL, key text NOT NULL, version integer NOT NULL, value text NOT NULL, PRIMARY KEY (id, state_id, key_id))`,
      ],
      { name: '@zukhruf/checkpoint/postgres', ledgerSchema: schema },
    );
  }

  /**
   * Checks the tables of the schema and gives the store. Throws
   * SchemaDriftError when a table is missing or stale, and runs no DDL.
   */
  static async open(options: {
    readonly queryable: PostgresQueryable;
    readonly schema?: string;
    readonly signal?: AbortSignal;
  }): Promise<PostgresCheckpointStore> {
    const { queryable } = options;
    const schema = options.schema ?? 'public';
    await PostgresCheckpointStore.declaration(schema).check(
      queryable,
      signalOf(options),
    );
    return new PostgresCheckpointStore(queryable, schema);
  }

  async claim(
    key: CheckpointKey,
    options?: SignalOption,
  ): Promise<FencingToken> {
    const [row] = await this.#queryable.query(
      `INSERT INTO ${this.#checkpoints} AS c (id, consumer_group, stream, partition, group_id, stream_id, epoch) VALUES ($1, $2, $3, $4, $5, $6, 1)
       ON CONFLICT (id) DO UPDATE SET epoch = c.epoch + 1 RETURNING epoch`,
      [
        checkpointId(key),
        key.consumerGroup,
        key.stream,
        key.partition,
        groupId(key.consumerGroup),
        streamId(key.consumerGroup, key.stream),
      ],
      signalOf(options),
    );
    return new FencingToken(integer(key, row, 'epoch'));
  }

  async read(
    key: CheckpointKey,
    options?: SignalOption,
  ): Promise<StoredCheckpoint | undefined> {
    const [row] = await this.#queryable.query(
      `SELECT checkpoint_id, version, position FROM ${this.#checkpoints}
       WHERE id = $1 AND checkpoint_id IS NOT NULL`,
      [checkpointId(key)],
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
    options?: SignalOption,
  ): Promise<ReadonlyMap<string, StoredValue>> {
    const rows = await this.#queryable.query(
      `SELECT key, version, value FROM ${this.#states}
       WHERE id = $1 AND state_id = $2 AND key_id IN (SELECT pg_catalog.decode(h, 'hex') FROM pg_catalog.json_array_elements_text($3::json) AS h)`,
      [checkpointId(key), digest(state), hexes(keys.map(digest))],
      signalOf(options),
    );
    return new Map(rows.map((row) => [named(key, row), value(key, row)]));
  }

  scan(
    key: CheckpointKey,
    state: string,
    options?: SignalOption,
  ): AsyncIterable<readonly [string, StoredValue]> {
    return this.#pages(key, state, null, options);
  }

  /** The values of one map state in the order of their key hashes, page by page. */
  async *#pages(
    key: CheckpointKey,
    state: string,
    after: Buffer | null,
    options?: SignalOption,
  ): AsyncIterable<readonly [string, StoredValue]> {
    const rows = await this.#queryable.query(
      `SELECT key_id, key, version, value FROM ${this.#states}
       WHERE id = $1 AND state_id = $2 AND ($3::bytea IS NULL OR key_id > $3)
       ORDER BY key_id LIMIT ${PAGE}`,
      [checkpointId(key), digest(state), after],
      signalOf(options),
    );
    for (const row of rows) yield [named(key, row), value(key, row)];
    const last = rows.at(-1)?.['key_id'];
    if (rows.length === PAGE && Buffer.isBuffer(last))
      yield* this.#pages(key, state, last, options);
  }

  async commit(
    key: CheckpointKey,
    epoch: FencingToken,
    checkpoint: StoredCheckpoint,
    changes: StateChanges,
    options?: SignalOption & { readonly write?: PostgresWrite },
  ): Promise<void> {
    const id = checkpointId(key);
    await this.#queryable.transaction(async (transaction) => {
      const [row] = await transaction.query(
        `SELECT epoch FROM ${this.#checkpoints} WHERE id = $1 FOR UPDATE`,
        [id],
        signalOf(options),
      );
      if (row === undefined || integer(key, row, 'epoch') !== epoch.value)
        throw new CheckpointFencedError(key, epoch);
      await options?.write?.(transaction);
      // No statement below needs the reply of another, so each goes out
      // without a wait for the one before. The commit waits once for each
      // batch of key changes, before it encodes the next (ADR 0016). The
      // transaction answers in the order sent, so the first error is that of
      // the first statement that failed, not the abort of those after it.
      const send = (sql: string, parameters: PostgresParameter[]) =>
        transaction.query(sql, parameters, signalOf(options));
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
            `DELETE FROM ${this.#states} WHERE id = $1 AND state_id IN (SELECT pg_catalog.decode(h, 'hex') FROM pg_catalog.json_array_elements_text($2::json) AS h)`,
            [id, hexes([...changes.cleared].map(digest))],
          ),
        );
      for (const batch of batches(keyChanges(changes), (row) => row, bytesOf)) {
        const deleted = batch.filter((row) => row.kind === 'deleted');
        const set = batch.filter((row) => row.kind === 'set');
        if (deleted.length > 0)
          pending.push(
            send(
              `DELETE FROM ${this.#states} AS s USING ROWS FROM (pg_catalog.json_array_elements_text($2::json), pg_catalog.json_array_elements_text($3::json)) AS t(state_id, key_id)
               WHERE s.id = $1 AND s.state_id = pg_catalog.decode(t.state_id, 'hex') AND s.key_id = pg_catalog.decode(t.key_id, 'hex')`,
              [
                id,
                hexes(deleted.map((row) => row.stateId)),
                hexes(deleted.map((row) => row.keyId)),
              ],
            ),
          );
        if (set.length > 0)
          pending.push(
            send(
              `INSERT INTO ${this.#states} (id, state_id, key_id, key, version, value)
               SELECT $1, pg_catalog.decode(s, 'hex'), pg_catalog.decode(i, 'hex'), k, v::integer, j
               FROM ROWS FROM (pg_catalog.json_array_elements_text($2::json), pg_catalog.json_array_elements_text($3::json), pg_catalog.json_array_elements_text($4::json), pg_catalog.json_array_elements_text($5::json), pg_catalog.json_array_elements_text($6::json)) AS t(s, i, k, v, j)
               ON CONFLICT (id, state_id, key_id) DO UPDATE SET version = excluded.version, value = excluded.value`,
              [
                id,
                hexes(set.map((row) => row.stateId)),
                hexes(set.map((row) => row.keyId)),
                JSON.stringify(set.map((row) => row.key)),
                JSON.stringify(set.map((row) => row.version)),
                JSON.stringify(set.map((row) => row.value)),
              ],
            ),
          );
        await Promise.all(pending);
        pending = [];
      }
      await Promise.all(pending);
    });
  }

  async *list(
    consumerGroup: string,
    options?: SignalOption & { readonly stream?: string },
  ): AsyncIterable<CheckpointSummary> {
    const rows = await this.#queryable.query(
      `SELECT stream, partition, checkpoint_id, epoch FROM ${this.#checkpoints}
       WHERE group_id = $1 AND ($2::bytea IS NULL OR stream_id = $2) AND checkpoint_id IS NOT NULL
       ORDER BY stream, partition`,
      [
        groupId(consumerGroup),
        options?.stream === undefined
          ? null
          : streamId(consumerGroup, options.stream),
      ],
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
    options?: SignalOption,
  ): Promise<void> {
    const parameters = [
      streamId(consumerGroup, target.stream),
      target.partition === undefined
        ? null
        : checkpointId({
            consumerGroup,
            ...target,
            partition: target.partition,
          }),
    ];
    await this.#queryable.transaction(async (transaction) => {
      await transaction.query(
        `UPDATE ${this.#checkpoints} SET epoch = epoch + 1, checkpoint_id = NULL, version = NULL, position = NULL
         WHERE stream_id = $1 AND ($2::bytea IS NULL OR id = $2)`,
        parameters,
        signalOf(options),
      );
      await transaction.query(
        `DELETE FROM ${this.#states} AS s USING ${this.#checkpoints} AS c
         WHERE c.id = s.id AND c.stream_id = $1 AND ($2::bytea IS NULL OR c.id = $2)`,
        parameters,
        signalOf(options),
      );
    });
  }
}

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Hashes as a JSON array of hex text: the port takes no array, so the SQL
 * decodes each element back to bytea.
 */
function hexes(hashes: readonly Buffer[]): string {
  return JSON.stringify(hashes.map((value) => value.toHex()));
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
function bytesOf(row: KeyChange): number {
  return row.kind === 'deleted'
    ? row.keyId.length
    : Buffer.byteLength(row.key) + Buffer.byteLength(row.value);
}

/**
 * The hash of the JSON text of a value. UTF-8 replaces a lone surrogate, so
 * the hash of the raw text would give a name with one the hash of the name
 * with U+FFFD in its place; JSON escapes the surrogate. The key column keeps
 * JSON text too, because Postgres text refuses a NUL byte.
 */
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

/** The signal of a call, without its other options, for the host's query. */
function signalOf(options?: SignalOption): SignalOption {
  return options?.signal === undefined ? {} : { signal: options.signal };
}

function named(key: CheckpointKey, row: Record<string, unknown>): string {
  const name = json(key, row, 'key');
  if (typeof name === 'string') return name;
  throw new CorruptCheckpointError(key, 'key is not a JSON string');
}
