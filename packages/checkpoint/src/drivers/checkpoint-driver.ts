import type {
  CheckpointKey,
  StateChanges,
  StoredCheckpoint,
} from '../checkpoint.ts';
import type { Engine, Engines, Transactions, Write } from '../engines.ts';
import type { Row } from '../rows.ts';

/**
 * What a step of an engine gives: on SQLite the value itself, at once, as
 * node:sqlite does; on Postgres and SQL Server the promise of it (ADR 0020).
 */
export type Outcome<E extends Engine, T> = E extends 'sqlite' ? T : Promise<T>;

/** The signal of a verb, as the options of a query. */
export function queryOptions(signal: AbortSignal | undefined): {
  readonly signal?: AbortSignal;
} {
  return signal === undefined ? {} : { signal };
}

/** The rows of one page, and the read of the page after it, if any. */
export type Page<E extends Engine> = {
  readonly rows: readonly Row[];
  readonly next: (() => Outcome<E, Page<E>>) | undefined;
};

/**
 * The SQL of one engine for each verb of the store (ADR 0019), and how its
 * steps follow one another. Each verb runs on the database that it gets: the
 * store's database, or the transaction of a commit or a reset. Rows keep the
 * column names that the store decodes: `epoch`, `checkpoint_id`, `version`,
 * `position`, `key`, `value`, `stream` and `partition`.
 */
export interface CheckpointDriver<E extends Engine> {
  /** Makes the two tables fit, with rows 'keep' (ADR 0021). */
  provision(
    database: Engines[E],
    signal: AbortSignal | undefined,
  ): Outcome<E, void>;
  /** Runs `next` on the outcome of a step, as the engine's next step. */
  chain<T, R>(
    value: Outcome<E, T>,
    next: (value: T) => Outcome<E, R>,
  ): Outcome<E, R>;
  /** The outcome of the step as a promise, for the verbs of the store. */
  promised<T>(step: () => Outcome<E, T>): Promise<T>;
  /** Runs work in a transaction of the database, which locks for writes. */
  transaction(
    database: Engines[E],
    work: (transaction: Transactions[E]) => Outcome<E, void>,
  ): Outcome<E, void>;
  /**
   * Raises the epoch of the key in one atomic write; the row has `epoch`. It
   * waits for a reset of the stream that is open (ADR 0023).
   */
  claim(
    database: Engines[E],
    key: CheckpointKey,
    signal: AbortSignal | undefined,
  ): Outcome<E, Row | undefined>;
  /** The checkpoint of the key, if it has one. */
  read(
    database: Engines[E],
    key: CheckpointKey,
    signal: AbortSignal | undefined,
  ): Outcome<E, Row | undefined>;
  /** The rows of the keys that the map state has. */
  get(
    database: Engines[E],
    key: CheckpointKey,
    state: string,
    keys: readonly string[],
    signal: AbortSignal | undefined,
  ): Outcome<E, readonly Row[]>;
  /** The first page of the values of a map state, in the key order of the engine. */
  scan(
    database: Engines[E],
    key: CheckpointKey,
    state: string,
    signal: AbortSignal | undefined,
  ): Outcome<E, Page<E>>;
  /** Locks the checkpoint row in the transaction, and reads its `epoch`. */
  fence(
    transaction: Transactions[E],
    key: CheckpointKey,
    signal: AbortSignal | undefined,
  ): Outcome<E, Row | undefined>;
  /**
   * Runs the host's write of a commit or a reset in the transaction. On
   * Postgres and SQL Server, a signal that aborts meanwhile rolls it back.
   */
  write(
    transaction: Transactions[E],
    write: Write<E>,
    signal: AbortSignal | undefined,
  ): Outcome<E, void>;
  /** Writes the changes and the checkpoint in the transaction (ADR 0015). */
  save(
    transaction: Transactions[E],
    key: CheckpointKey,
    checkpoint: StoredCheckpoint,
    changes: StateChanges,
    signal: AbortSignal | undefined,
  ): Outcome<E, void>;
  /** The first page of the checkpoints of a group, or of one of its streams. */
  list(
    database: Engines[E],
    consumerGroup: string,
    stream: string | undefined,
    signal: AbortSignal | undefined,
  ): Outcome<E, Page<E>>;
  /**
   * In the transaction, as its first step: keeps claims of the stream out to
   * the end of the transaction (ADR 0023); raises the epoch of each key it
   * removes, which locks its row, and removes its checkpoint and map states.
   */
  reset(
    transaction: Transactions[E],
    consumerGroup: string,
    target: { readonly stream: string; readonly partition?: string },
    signal: AbortSignal | undefined,
  ): Outcome<E, void>;
}
