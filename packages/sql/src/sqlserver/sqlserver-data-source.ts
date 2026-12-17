import mssql from 'mssql';

import { untilAborted } from '@zukhruf/async';

import {
  connectFailure,
  doomOnFatalError,
  keepLoginRefusal,
} from './sqlserver-error.ts';
import type {
  SqlServerConnectionStringOptions,
  SqlServerDataSourceOptions,
  SqlServerIsolationLevel,
  SqlServerParameters,
  SqlServerQueryable,
  SqlServerRow,
} from './sqlserver-queryable.ts';
import { send, stream } from './sqlserver-statement.ts';
import {
  OpenTransaction,
  SqlServerTransaction,
} from './sqlserver-transaction.ts';

/** mssql's config of a connection string, with the pool settings over those of the string. */
function fromConnectionString({
  connectionString,
  pool,
}: SqlServerConnectionStringOptions): mssql.config {
  const config = mssql.ConnectionPool.parseConnectionString(connectionString);
  return { ...config, pool: { ...config.pool, ...pool } };
}

/** One mssql ConnectionPool with the settings that the stores need (ADR 0013). */
export class SqlServerDataSource
  implements SqlServerQueryable, AsyncDisposable
{
  readonly #pool: mssql.ConnectionPool;

  /**
   * Takes mssql's config, or an ADO.NET connection string with the settings of
   * the pool. mssql's own parser reads the string as its `ConnectionPool`
   * reads one (mssql/lib/base/connection-pool.js:59-61, :138-402); the pool
   * settings win over its `Max Pool Size` and `Min Pool Size`, and the
   * settings that the package forces win over both (ADR 0015). Does not log
   * in: the first call connects.
   */
  constructor(
    connection: SqlServerDataSourceOptions | SqlServerConnectionStringOptions,
  ) {
    const config =
      'connectionString' in connection
        ? fromConnectionString(connection)
        : connection;
    this.#pool = new mssql.ConnectionPool({
      ...config,
      requestTimeout: 0,
      validateConnection: 'socket',
      options: { ...config.options, abortTransactionOnError: true },
      // tarn turns a missing acquireTimeoutMillis into 30000
      // (tarn/dist/Pool.js:72); the largest delay of setTimeout lets the
      // caller's signal end a wait first.
      pool: { ...config.pool, acquireTimeoutMillis: 2_147_483_647 },
      beforeConnect: (connection) => {
        keepLoginRefusal(connection);
        doomOnFatalError(connection);
      },
    });
    // mssql emits 'error' where it also rejects the call that failed with the
    // same error (mssql/lib/base/connection-pool.js:418-421,
    // lib/tedious/connection-pool.js:108-114); with no listener the process ends.
    this.#pool.on('error', () => {});
  }

  async query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]> {
    const signal = options?.signal;
    const pool = await untilAborted(this.#connect(), signal);
    return untilAborted(send(pool.request(), sql, parameters, signal), signal);
  }

  /**
   * Gives the rows of the first result set of one statement as the server
   * sends them, on a connection that it borrows until the statement ends
   * (ADR 0015).
   */
  async *stream(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<SqlServerRow, void, undefined> {
    const signal = options?.signal;
    const pool = await untilAborted(this.#connect(), signal);
    yield* stream(pool.request(), sql, parameters, signal).rows;
  }

  /** Commits when the work resolves and gives the work's value; rolls back when it throws, and rejects with its error. */
  async transaction<T>(
    work: (transaction: SqlServerTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T> {
    const signal = options?.signal;
    const pool = await untilAborted(this.#connect(), signal);
    const open = new OpenTransaction(pool);
    await open.begin(options?.isolationLevel, signal);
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

  async [Symbol.asyncDispose](): Promise<void> {
    // mssql refuses to close a pool while it connects (ECONNECTING,
    // mssql/lib/base/connection-pool.js:645-648), so a dispose joins that
    // connect first, whatever its outcome.
    if (this.#pool.connecting) await Promise.allSettled([this.#pool.connect()]);
    await this.#pool.close();
  }

  /**
   * mssql shares one connect among the callers that ask while it runs, answers
   * at once when the pool is connected, and connects again after a connect
   * that failed (mssql/lib/base/connection-pool.js:530-549).
   */
  async #connect(): Promise<mssql.ConnectionPool> {
    try {
      return await this.#pool.connect();
    } catch (error) {
      throw connectFailure(error);
    }
  }
}
