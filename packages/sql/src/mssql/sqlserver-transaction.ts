import type mssql from 'mssql';

import { Lock, untilAborted } from '@zukhruf/async';

import {
  SqlServerConnectionClosedError,
  SqlServerError,
  mapDriverError,
} from '../sqlserver/sqlserver-error.ts';
import type {
  SqlServerIsolationLevel,
  SqlServerParameters,
  SqlServerQueryable,
  SqlServerRow,
} from '../sqlserver/sqlserver-queryable.ts';
import type { MssqlModule } from './mssql-module.ts';
import { send, stream } from './sqlserver-statement.ts';

/** mssql's level of each isolation level, read from the module that the data source loaded. */
function isolationLevels({
  ISOLATION_LEVEL,
}: MssqlModule): Readonly<
  Record<SqlServerIsolationLevel, mssql.IIsolationLevel>
> {
  return {
    'read uncommitted': ISOLATION_LEVEL.READ_UNCOMMITTED,
    'read committed': ISOLATION_LEVEL.READ_COMMITTED,
    'repeatable read': ISOLATION_LEVEL.REPEATABLE_READ,
    snapshot: ISOLATION_LEVEL.SNAPSHOT,
    serializable: ISOLATION_LEVEL.SERIALIZABLE,
  };
}

/**
 * Open: the transaction runs. Rolled back by the server: XACT_ABORT rolled it
 * back, and the statement that doomed it has not failed yet. Doomed: that
 * statement failed, and every later call rejects with its error.
 */
type Phase =
  | { readonly name: 'open' }
  | { readonly name: 'rolled back by the server' }
  | { readonly name: 'doomed'; readonly by: unknown };

const OPEN: Phase = { name: 'open' };
const ROLLED_BACK_BY_SERVER: Phase = { name: 'rolled back by the server' };

/**
 * Idle: a call takes its place in the line. Streaming: a stream of the
 * transaction is open, and its reader has not left its loop.
 */
type Reader = { readonly name: 'idle' } | { readonly name: 'streaming' };

const IDLE: Reader = { name: 'idle' };
const STREAMING: Reader = { name: 'streaming' };

/**
 * The error that dooms a transaction that the server rolled back under a
 * stream: the first failure of the statement, or, when the statement was
 * cancelled, a TypeError that says so. Under XACT_ABORT ON the attention of a
 * cancel rolls the transaction back too.
 */
function doom(driver: MssqlModule, failures: readonly unknown[]): unknown {
  const failure = failures.find(
    (error) =>
      !(error instanceof driver.RequestError && error.code === 'ECANCEL'),
  );
  if (failure !== undefined) return mapDriverError(failure);
  return new TypeError(
    'The server rolled the transaction back: a reader that leaves a stream of a transaction before its end, or an abort, cancels the statement, and under XACT_ABORT ON the cancel rolls back the transaction.',
  );
}

/**
 * One mssql Transaction, shared by a `transaction()` call and each inner call
 * that joins it. Its requests, its commit and its rollback run one at a time,
 * in call order: mssql rejects a second request while one runs (EREQINPROG,
 * mssql/lib/base/transaction.js:72-73).
 */
export class OpenTransaction {
  readonly #driver: MssqlModule;
  readonly #transaction: mssql.Transaction;
  readonly #line = new Lock();
  #phase: Phase = OPEN;
  #reader: Reader = IDLE;

  constructor(driver: MssqlModule, pool: mssql.ConnectionPool) {
    this.#driver = driver;
    this.#transaction = new driver.Transaction(pool);
    // mssql emits rollback(true) when XACT_ABORT rolled the transaction back
    // on the server, while the statement that doomed it still runs (mssql
    // README, Transaction events; lib/tedious/transaction.js:15-29).
    this.#transaction.on('rollback', (aborted: boolean) => {
      if (aborted) this.#phase = ROLLED_BACK_BY_SERVER;
    });
  }

  /**
   * Begins the transaction. An abort rejects at once, also while mssql waits
   * for a connection; the begin then lands later, and is rolled back.
   */
  async begin(
    level: SqlServerIsolationLevel | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const begun = this.#transaction
      .begin(
        level === undefined ? undefined : isolationLevels(this.#driver)[level],
      )
      .catch((error: unknown) => {
        throw mapDriverError(error);
      });
    try {
      await untilAborted(begun, signal);
    } catch (error) {
      if (error === signal?.reason)
        // The caller already has the abort, so a failure of the late begin
        // or of its rollback reaches nobody; mssql gives the connection back
        // either way. Any other error propagates.
        begun
          .then(() => this.rollback())
          .catch((failure: unknown) => {
            if (
              failure instanceof SqlServerError ||
              failure instanceof SqlServerConnectionClosedError ||
              failure instanceof this.#driver.MSSQLError
            )
              return;
            throw failure;
          });
      throw error;
    }
  }

  query(
    sql: string,
    parameters: SqlServerParameters,
    signal: AbortSignal | undefined,
  ): Promise<readonly SqlServerRow[]> {
    if (this.#reader === STREAMING) return Promise.reject(this.#busy());
    // The line holds until mssql ends the request, also after an abort
    // rejected the caller, so the next call never meets EREQINPROG.
    return untilAborted(
      this.#line.run(
        async () => {
          if (this.#phase.name === 'doomed') throw this.#phase.by;
          try {
            return await send(
              this.#driver,
              this.#transaction.request(),
              sql,
              parameters,
              signal,
            );
          } catch (error) {
            if (this.#phase.name === 'rolled back by the server')
              this.#phase = { name: 'doomed', by: error };
            throw error;
          }
        },
        { signal },
      ),
      signal,
    );
  }

  /**
   * Streams one statement in the line. The line holds until mssql ends the
   * request, also after a reader left early or an abort, so the next call
   * never meets EREQINPROG. In stream mode mssql emits a failure when the
   * server sends it, before the server's rollback of the transaction comes
   * (mssql/lib/tedious/request.js:521-527), so the end of the request, not the
   * failure, decides whether the transaction is doomed.
   */
  async *stream(
    sql: string,
    parameters: SqlServerParameters,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<SqlServerRow, void, undefined> {
    if (this.#reader === STREAMING) throw this.#busy();
    using held = new DisposableStack();
    held.use(await this.#line.acquire({ signal }));
    if (this.#phase.name === 'doomed') throw this.#phase.by;
    const statement = stream(
      this.#driver,
      this.#transaction.request(),
      sql,
      parameters,
      signal,
    );
    const line = held.move();
    void statement.ended.then((failures) => {
      if (this.#phase.name === 'rolled back by the server')
        this.#phase = { name: 'doomed', by: doom(this.#driver, failures) };
      line.dispose();
    });
    this.#reader = STREAMING;
    try {
      yield* statement.rows;
    } finally {
      this.#reader = IDLE;
    }
  }

  /**
   * A call while a stream of the transaction is open would wait in the line
   * for the stream, whose reader waits for the call: it never ends. SqlClient
   * refuses such a call too ("There is already an open DataReader associated
   * with this Connection which must be closed first").
   */
  #busy(): TypeError {
    return new TypeError(
      'A transaction runs one statement at a time, and a stream of it is open: leave the loop of the stream before the next call of the transaction.',
    );
  }

  /** Commits after the calls in the line. A transaction that the server rolled back rejects with the error that doomed it. */
  commit(): Promise<void> {
    return this.#line.run(
      async () => {
        if (this.#phase.name === 'doomed') throw this.#phase.by;
        try {
          await this.#transaction.commit();
        } catch (error) {
          throw mapDriverError(error);
        }
      },
      { signal: undefined },
    );
  }

  /**
   * Rolls back after the calls in the line, unless the server already did:
   * no second rollback after XACT_ABORT. When the server ended the session,
   * it ended the transaction with it.
   */
  rollback(): Promise<void> {
    return this.#line.run(
      async () => {
        if (this.#phase.name !== 'open') return;
        try {
          await this.#transaction.rollback();
        } catch (error) {
          const failure = mapDriverError(error);
          if (failure instanceof SqlServerConnectionClosedError) return;
          throw failure;
        }
      },
      { signal: undefined },
    );
  }
}

/**
 * Begins a transaction on a connection that `parent` gives, runs the work,
 * and commits when it resolves and gives the work's value; rolls back when it
 * throws, and rejects with its error. `parent` is the data source's pool, or
 * the pin of a reserved connection.
 */
export async function transact<T>(
  driver: MssqlModule,
  parent: mssql.ConnectionPool,
  work: (transaction: SqlServerTransaction) => Promise<T>,
  signal: AbortSignal | undefined,
  level: SqlServerIsolationLevel | undefined,
): Promise<T> {
  const open = new OpenTransaction(driver, parent);
  await open.begin(level, signal);
  let value: T;
  try {
    value = await untilAborted(
      work(new SqlServerTransaction(open, signal)),
      signal,
    );
  } catch (error) {
    await open.rollback();
    throw error;
  }
  await open.commit();
  return value;
}

/** The work's view of an open transaction. A host never makes one: `transaction()` gives it. */
export class SqlServerTransaction implements SqlServerQueryable {
  readonly #open: OpenTransaction;
  readonly #signal: AbortSignal | undefined;

  constructor(open: OpenTransaction, signal: AbortSignal | undefined) {
    this.#open = open;
    this.#signal = signal;
  }

  query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]> {
    return this.#open.query(sql, parameters, this.#joined(options?.signal));
  }

  /**
   * Gives the rows of the first result set of one statement as the server
   * sends them, on the session of this transaction (ADR 0015). Until the
   * reader leaves the loop, another call of the transaction is a TypeError.
   */
  stream(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<SqlServerRow, void, undefined> {
    return this.#open.stream(sql, parameters, this.#joined(options?.signal));
  }

  /**
   * Joins this transaction: no savepoint (ADR 0013). The inner work takes the
   * outer signal and its own. A running transaction cannot change its
   * isolation level, so an inner `isolationLevel` is a TypeError.
   */
  async transaction<T>(
    work: (transaction: SqlServerTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T> {
    if (options?.isolationLevel !== undefined)
      throw new TypeError(
        `A transaction that runs cannot change its isolation level, and an inner transaction joins the outer one; it got '${options.isolationLevel}'.`,
      );
    const signal = this.#joined(options?.signal);
    return untilAborted(
      work(new SqlServerTransaction(this.#open, signal)),
      signal,
    );
  }

  #joined(signal: AbortSignal | undefined): AbortSignal | undefined {
    if (signal === undefined) return this.#signal;
    if (this.#signal === undefined) return signal;
    return AbortSignal.any([this.#signal, signal]);
  }
}
