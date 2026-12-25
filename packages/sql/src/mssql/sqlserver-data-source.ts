import type mssql from 'mssql';

import { Future, untilAborted } from '@zukhruf/async';

import type {
  SqlServerConnection,
  SqlServerDataSource,
  SqlServerIsolationLevel,
  SqlServerParameters,
  SqlServerRow,
} from '../sqlserver/sqlserver-queryable.ts';
import {
  connectFailure,
  doomOnFatalError,
  keepLoginRefusal,
} from './mssql-error.ts';
import type { MssqlModule } from './mssql-module.ts';
import { endTlsWithConnection } from './mssql-tls.ts';
import { reserve } from './sqlserver-connection.ts';
import { send, stream } from './sqlserver-statement.ts';
import { type MssqlTransaction, transact } from './sqlserver-transaction.ts';

/**
 * mssql's config without the keys that the package forces (ADR 0013). The
 * nested keys go too: mssql reads `options.requestTimeout` before the
 * top-level `requestTimeout` (mssql/lib/tedious/connection-pool.js:43).
 * `beforeConnect` is the package's: it reads the server's number of a refused
 * login, keeps a connection that got a fatal error out of the pool, and ends
 * the TLS socket with its connection.
 */
export type SqlServerDataSourceOptions = Omit<
  mssql.config,
  'requestTimeout' | 'validateConnection' | 'options' | 'pool' | 'beforeConnect'
> & {
  readonly options?: Omit<
    mssql.IOptions,
    'requestTimeout' | 'abortTransactionOnError'
  >;
  readonly pool?: SqlServerPoolOptions;
};

/**
 * An ADO.NET connection string, and the settings of the pool, which a string
 * cannot hold in full: mssql's parser reads no idle time (ADR 0015).
 */
export interface SqlServerConnectionStringOptions {
  readonly connectionString: string;
  readonly pool?: SqlServerPoolOptions;
}

/**
 * The settings of mssql's pool without the one that the package forces: the
 * caller's signal ends a wait for a connection (ADR 0008).
 */
export type SqlServerPoolOptions = Omit<
  mssql.PoolOpts<mssql.Connection>,
  'acquireTimeoutMillis'
>;

/** mssql's config of a connection string, with the pool settings over those of the string. */
function fromConnectionString(
  driver: MssqlModule,
  { connectionString, pool }: SqlServerConnectionStringOptions,
): mssql.config {
  const config = driver.ConnectionPool.parseConnectionString(connectionString);
  return { ...config, pool: { ...config.pool, ...pool } };
}

/** The module that a data source loaded at its first call, the pool it built with it, and the config of the pool. */
interface Loaded {
  readonly driver: MssqlModule;
  readonly pool: mssql.ConnectionPool;
  readonly config: mssql.config;
}

/**
 * Unused: no call came yet, so the data source loaded no mssql and built no
 * pool. Used: the first call started the load, and every call waits for it.
 */
type Phase =
  | { readonly name: 'unused' }
  | { readonly name: 'used'; readonly loaded: Future<Loaded> };

const UNUSED: Phase = { name: 'unused' };

/** One mssql ConnectionPool with the settings that the stores need (ADR 0013). */
export class MssqlDataSource implements SqlServerDataSource, AsyncDisposable {
  readonly #connection:
    SqlServerDataSourceOptions | SqlServerConnectionStringOptions;
  #phase: Phase = UNUSED;

  /**
   * Takes mssql's config, or an ADO.NET connection string with the settings of
   * the pool. mssql's own parser reads the string as its `ConnectionPool`
   * reads one (mssql/lib/base/connection-pool.js:59-61, :138-402); the pool
   * settings win over its `Max Pool Size` and `Min Pool Size`, and the
   * settings that the package forces win over both (ADR 0015). Does not load
   * mssql and does not log in: the first call loads mssql, builds the pool
   * and connects (ADR 0018), so a string that mssql's parser refuses rejects
   * that call.
   */
  constructor(
    connection: SqlServerDataSourceOptions | SqlServerConnectionStringOptions,
  ) {
    this.#connection = connection;
  }

  async query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]> {
    const signal = options?.signal;
    const { driver, pool } = await untilAborted(this.#connect(), signal);
    return untilAborted(
      send(driver, pool.request(), sql, parameters, signal),
      signal,
    );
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
    const { driver, pool } = await untilAborted(this.#connect(), signal);
    yield* stream(driver, pool.request(), sql, parameters, signal).rows;
  }

  /** Commits when the work resolves and gives the work's value; rolls back when it throws, and rejects with its error. */
  async transaction<T>(
    work: (transaction: MssqlTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T> {
    const signal = options?.signal;
    const { driver, pool } = await untilAborted(this.#connect(), signal);
    return transact(driver, pool, work, signal, options?.isolationLevel);
  }

  /**
   * Takes one connection of the pool for the caller alone (ADR 0019). An
   * abort while it waits rejects with the reason, and withdraws the wait.
   */
  async reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<SqlServerConnection> {
    const signal = options?.signal;
    const { driver, pool, config } = await untilAborted(
      this.#connect(),
      signal,
    );
    return reserve(driver, pool, config, signal);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#phase.name === 'unused') return;
    const [loaded] = await Promise.allSettled([this.#phase.loaded.wait()]);
    // A load that failed built no pool; the call that started it got its error.
    if (loaded.status === 'rejected') return;
    const { pool } = loaded.value;
    // mssql refuses to close a pool while it connects (ECONNECTING,
    // mssql/lib/base/connection-pool.js:645-648), so a dispose joins that
    // connect first, whatever its outcome.
    if (pool.connecting) await Promise.allSettled([pool.connect()]);
    await pool.close();
  }

  /**
   * mssql shares one connect among the callers that ask while it runs, answers
   * at once when the pool is connected, and connects again after a connect
   * that failed (mssql/lib/base/connection-pool.js:530-549).
   */
  async #connect(): Promise<Loaded> {
    if (this.#phase.name === 'unused')
      this.#phase = { name: 'used', loaded: Future.run(() => this.#load()) };
    const loaded = await this.#phase.loaded.wait();
    try {
      await loaded.pool.connect();
    } catch (error) {
      throw connectFailure(loaded.driver, error);
    }
    return loaded;
  }

  /** Loads mssql and builds the pool, once, at the first call (ADR 0018). */
  async #load(): Promise<Loaded> {
    const { default: driver } = await import('mssql');
    const config =
      'connectionString' in this.#connection
        ? fromConnectionString(driver, this.#connection)
        : this.#connection;
    const forced: mssql.config = {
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
        endTlsWithConnection(connection);
      },
    };
    const pool = new driver.ConnectionPool(forced);
    // mssql emits 'error' where it also rejects the call that failed with the
    // same error (mssql/lib/base/connection-pool.js:418-421,
    // lib/tedious/connection-pool.js:108-114); with no listener the process ends.
    pool.on('error', () => {});
    return { driver, pool, config: forced };
  }
}
