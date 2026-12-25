import { FencingToken } from '@zukhruf/fencing';

import type {
  CheckpointKey,
  CheckpointSummary,
  StateChanges,
  StoredCheckpoint,
  StoredValue,
} from './checkpoint.ts';
import type {
  CheckpointDriver,
  Outcome,
  Page,
} from './drivers/checkpoint-driver.ts';
import { PostgresCheckpointDriver } from './drivers/postgres-checkpoint-driver.ts';
import { SqliteCheckpointDriver } from './drivers/sqlite-checkpoint-driver.ts';
import { SqlServerCheckpointDriver } from './drivers/sqlserver-checkpoint-driver.ts';
import type { Engine, Engines, Write } from './engines.ts';
import { CheckpointFencedError } from './errors.ts';
import { type Row, integer, json, named, value } from './rows.ts';

type Options = { readonly signal?: AbortSignal };

/**
 * The driver of each engine, keyed by its name, so that the driver of a
 * database's engine has the type of that engine (TypeScript #47109).
 */
const drivers: {
  readonly [E in Engine]: (database: Engines[E]) => CheckpointDriver<E>;
} = {
  sqlite: () => new SqliteCheckpointDriver(),
  postgres: (database) => new PostgresCheckpointDriver(database.schema),
  sqlserver: (database) => new SqlServerCheckpointDriver(database.schema),
};

/**
 * The verbs of a store, which only `ConsumerGroup`, `PartitionContext` and
 * `MapState` call (ADR 0018). Each fact of the concept is here once: the
 * provision before the first statement, the fence, the order of a commit and
 * of a reset, the loop of the pages of a read, and the decoding of a row. The
 * driver of the database's engine runs the SQL (ADR 0019).
 */
export class Checkpoints<E extends Engine> {
  readonly #database: Engines[E];
  readonly #driver: CheckpointDriver<E>;

  constructor(database: Engines[E] & { readonly engine: E }) {
    this.#database = database;
    this.#driver = drivers[database.engine](database);
  }

  /**
   * Raises the epoch of the key in one atomic write, and gives it with the
   * checkpoint of the key, if it has one. A read of its own before the write
   * would miss a commit of the older owner that comes between the two.
   */
  async claim(
    key: CheckpointKey,
    options?: Options,
  ): Promise<{
    readonly epoch: FencingToken;
    readonly stored: StoredCheckpoint | undefined;
  }> {
    const signal = options?.signal;
    const row = await this.#run(signal, () =>
      this.#driver.claim(this.#database, key, signal),
    );
    const epoch = new FencingToken(integer(key, row, 'epoch'));
    if (row === undefined || row['checkpoint_id'] === null)
      return { epoch, stored: undefined };
    return {
      epoch,
      stored: {
        checkpointId: Number(integer(key, row, 'checkpoint_id')),
        version: Number(integer(key, row, 'version')),
        json: json(key, row, 'position'),
      },
    };
  }

  async get(
    key: CheckpointKey,
    state: string,
    keys: readonly string[],
    options?: Options,
  ): Promise<ReadonlyMap<string, StoredValue>> {
    const signal = options?.signal;
    const rows = await this.#run(signal, () =>
      this.#driver.get(this.#database, key, state, keys, signal),
    );
    return new Map(rows.map((row) => [named(key, row), value(key, row)]));
  }

  /** The values of one map state, a page at a time. */
  async *scan(
    key: CheckpointKey,
    state: string,
    options?: Options,
  ): AsyncIterable<readonly [string, StoredValue]> {
    const signal = options?.signal;
    for await (const row of this.#pages(signal, () =>
      this.#driver.scan(this.#database, key, state, signal),
    ))
      yield [named(key, row), value(key, row)];
  }

  /**
   * In one transaction: checks that the stored epoch is `epoch`, else throws
   * `CheckpointFencedError` and writes nothing; runs `write`; writes the
   * checkpoint and the changes (ADRs 0007 and 0020). On SQLite the whole
   * transaction ends before the call returns.
   */
  async commit(
    key: CheckpointKey,
    epoch: FencingToken,
    checkpoint: StoredCheckpoint,
    changes: StateChanges,
    options?: Options & { readonly write?: Write<E> },
  ): Promise<void> {
    const signal = options?.signal;
    const write = options?.write;
    const driver = this.#driver;
    await this.#run(signal, () =>
      driver.transaction(this.#database, (transaction) =>
        driver.chain(driver.fence(transaction, key, signal), (row) => {
          if (row === undefined || integer(key, row, 'epoch') !== epoch.value)
            throw new CheckpointFencedError(key, epoch);
          const save = () =>
            driver.save(transaction, key, checkpoint, changes, signal);
          return write === undefined
            ? save()
            : driver.chain(driver.write(transaction, write, signal), save);
        }),
      ),
    );
  }

  /** The partitions of the group that have a checkpoint, a page at a time. */
  async *list(
    consumerGroup: string,
    options?: Options & { readonly stream?: string },
  ): AsyncIterable<CheckpointSummary> {
    const signal = options?.signal;
    for await (const row of this.#pages(signal, () =>
      this.#driver.list(this.#database, consumerGroup, options?.stream, signal),
    )) {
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

  /**
   * In one transaction: raises the epoch of each key of one partition, or of
   * each partition of a stream, and removes its checkpoint and map states;
   * then runs `write`, also when there was no key (ADR 0023). On SQLite the
   * whole transaction ends before the call returns.
   */
  async reset(
    consumerGroup: string,
    target: { readonly stream: string; readonly partition?: string },
    options?: Options & { readonly write?: Write<E> },
  ): Promise<void> {
    const signal = options?.signal;
    const write = options?.write;
    const driver = this.#driver;
    await this.#run(signal, () =>
      driver.transaction(this.#database, (transaction) => {
        const removed = driver.reset(
          transaction,
          consumerGroup,
          target,
          signal,
        );
        return write === undefined
          ? removed
          : driver.chain(removed, () =>
              driver.write(transaction, write, signal),
            );
      }),
    );
  }

  /**
   * Provisions the two tables (ADR 0021), then runs the verb. Nothing awaits
   * between the steps on SQLite, so the verb runs before the call returns.
   */
  #run<T>(
    signal: AbortSignal | undefined,
    verb: () => Outcome<E, T>,
  ): Promise<T> {
    const driver = this.#driver;
    return driver.promised(() => {
      signal?.throwIfAborted();
      return driver.chain(driver.provision(this.#database, signal), verb);
    });
  }

  /** The rows of each page; no statement stays open between two rows. */
  async *#pages(
    signal: AbortSignal | undefined,
    first: () => Outcome<E, Page<E>>,
  ): AsyncIterable<Row> {
    let page = await this.#run(signal, first);
    for (;;) {
      yield* page.rows;
      if (page.next === undefined) return;
      page = await this.#driver.promised(page.next);
    }
  }
}
