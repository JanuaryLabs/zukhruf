import { addAbortListener } from 'node:events';
import { promisify } from 'node:util';

import type mssql from 'mssql';

import { Lock, untilAborted } from '@zukhruf/async';

import { joinedSignal } from '../postgres/inner-transaction.ts';
import {
  SqlServerConnectionClosedError,
  mapDriverError,
} from '../sqlserver/sqlserver-error.ts';
import type {
  SqlServerIsolationLevel,
  SqlServerParameters,
  SqlServerQueryable,
  SqlServerRow,
} from '../sqlserver/sqlserver-queryable.ts';
import type { MssqlModule } from './mssql-module.ts';
import { batch, send, stream } from './sqlserver-statement.ts';
import {
  type SqlServerTransaction,
  transact,
} from './sqlserver-transaction.ts';

/**
 * One connection of a data source's pool, for its borrower alone (ADR 0019):
 * a SET option, a #temp table that `batch` made, and EXECUTE AS stay until
 * `release()`. `query` runs in sp_executesql, as on the data source; `stream`,
 * `batch` and `transaction` run on this connection. Its calls run one at a
 * time, in call order. A call after `release()` or `destroy()` rejects with
 * SqlServerConnectionClosedError; a call while a stream of it is open or a
 * transaction of it runs is a TypeError.
 */
export interface SqlServerConnection
  extends SqlServerQueryable, AsyncDisposable {
  /** Gives the rows of the first result set of one statement as the server sends them (ADR 0015). */
  stream(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<SqlServerRow, void, undefined>;
  /** Commits when the work resolves and gives the work's value; rolls back when it throws, and rejects with its error. */
  transaction<T>(
    work: (transaction: SqlServerTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>;
  /** Sends one ad hoc batch (no parameters, not sp_executesql), and gives the rows of each result set. */
  batch(
    sql: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly (readonly SqlServerRow[])[]>;
  /**
   * Aborts, with a SqlServerConnectionClosedError, when the server or the
   * network ends the session while it is lent; not at `release()` or
   * `destroy()`.
   */
  readonly ended: AbortSignal;
  /**
   * Resets the session (sp_reset_connection, as tedious's `reset` sends it,
   * which applies the package's login settings, XACT_ABORT ON, again), then
   * gives the connection back. A connection with a call running or a
   * transaction open, or whose session the server cannot reset (EXECUTE AS …
   * WITH NO REVERT), is destroyed instead: mssql's pool would lend it again.
   * Once; later calls do nothing.
   */
  release(): Promise<void>;
  /** Closes the connection; the pool's socket check drops it. Once; after `release()`, nothing. */
  destroy(): void;
  /** `release()` */
  [Symbol.asyncDispose](): Promise<void>;
}

/** mssql's pool of tedious connections (tarn). */
type Slots = mssql.ConnectionPool['pool'];

/** The failure of an acquire whose call an abort already rejected. */
function lateAcquireFailed(): void {}

/**
 * Takes one connection of mssql's pool. An abort while it waits withdraws the
 * wait (tarn's `PendingOperation.abort`) and rejects with the reason; a
 * connection that tarn granted before the withdrawal goes back.
 */
export async function reserve(
  driver: MssqlModule,
  pool: mssql.ConnectionPool,
  config: mssql.config,
  signal: AbortSignal | undefined,
): Promise<SqlServerConnection> {
  signal?.throwIfAborted();
  const slots = pool.pool;
  const acquiring = slots.acquire();
  using _withdraw =
    signal === undefined
      ? undefined
      : addAbortListener(signal, () => acquiring.abort());
  let connection: mssql.Connection;
  try {
    connection = await untilAborted(acquiring.promise, signal);
  } catch (error) {
    if (error === signal?.reason) {
      acquiring.promise.then((late) => slots.release(late), lateAcquireFailed);
      throw error;
    }
    throw mapDriverError(error);
  }
  return new ReservedConnection(
    driver,
    slots,
    connection,
    pinned(driver, config, connection),
  );
}

/**
 * mssql's parent contract over one tedious connection. A Request and a
 * Transaction take a connection from their parent with `acquire(requester,
 * callback)` and give it back with `release(connection)`
 * (mssql/lib/tedious/request.js:554-563, lib/tedious/transaction.js:332,
 * :393), and read its `config` and `connected` (lib/base/request.js:270,
 * :349; lib/base/transaction.js:57-63, :183). mssql's own Transaction is such
 * a parent (lib/base/transaction.js:72-104). @types/mssql types the parent of
 * a Request and of a Transaction as a ConnectionPool, so the pin is one: it
 * never connects, its `connected` is true, and every acquire gets the one
 * connection, which a release keeps. This leans on an mssql internal
 * contract; the tests of `reserve` run on it (ADR 0019).
 */
function pinned(
  driver: MssqlModule,
  config: mssql.config,
  connection: mssql.Connection,
): mssql.ConnectionPool {
  class Pinned extends driver.ConnectionPool {
    override readonly connected = true;

    acquire(
      _requester: unknown,
      callback: (
        error: null,
        connection: mssql.Connection,
        config: mssql.config,
      ) => void,
    ): this {
      process.nextTick(callback, null, connection, config);
      return this;
    }

    release(): this {
      return this;
    }
  }
  return new Pinned(config);
}

/**
 * Idle: a call takes its place in the line. Streaming: a stream of the
 * connection is open, and its reader has not left its loop. Transacting: a
 * transaction of the connection runs.
 */
type Reader =
  | { readonly name: 'idle' }
  | { readonly name: 'streaming' }
  | { readonly name: 'transacting' };

const IDLE: Reader = { name: 'idle' };
const STREAMING: Reader = { name: 'streaming' };
const TRANSACTING: Reader = { name: 'transacting' };

/**
 * A connection that `reserve` took from mssql's pool.
 *
 * Copy ledger: the line and the reader of the calls are copied from
 * `OpenTransaction` of ./sqlserver-transaction.ts. Changed: no doomed phase
 * (no transaction to doom), a transaction of the connection holds the line,
 * and a call while it runs is a TypeError, as SqlClient refuses a command
 * without the transaction of its connection. Mirror each fix of the line in
 * both classes until a third consumer extracts it.
 */
class ReservedConnection implements SqlServerConnection {
  readonly #driver: MssqlModule;
  readonly #slots: Slots;
  readonly #connection: mssql.Connection;
  readonly #pinned: mssql.ConnectionPool;
  readonly #line = new Lock();
  readonly #ended = new AbortController();
  readonly #returned = new AbortController();
  /** Aborts when the server or the network ends the session, or the borrower gives it up. */
  readonly #lent: AbortSignal;
  #reader: Reader = IDLE;
  /** The calls that wait in the line or hold it. */
  #running = 0;

  constructor(
    driver: MssqlModule,
    slots: Slots,
    connection: mssql.Connection,
    pinned: mssql.ConnectionPool,
  ) {
    this.#driver = driver;
    this.#slots = slots;
    this.#connection = connection;
    this.#pinned = pinned;
    this.#lent = AbortSignal.any([this.#ended.signal, this.#returned.signal]);
    connection.on('end', this.#closed);
  }

  get ended(): AbortSignal {
    return this.#ended.signal;
  }

  readonly #closed = (): void => {
    this.#ended.abort(
      new SqlServerConnectionClosedError(
        'The server or the network ended the session.',
        undefined,
      ),
    );
  };

  query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]> {
    const signal = options?.signal;
    return this.#call(signal, () =>
      send(this.#driver, this.#pinned.request(), sql, parameters, signal),
    );
  }

  batch(
    sql: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly (readonly SqlServerRow[])[]> {
    const signal = options?.signal;
    return this.#call(signal, () => batch(this.#pinned.request(), sql, signal));
  }

  transaction<T>(
    work: (transaction: SqlServerTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T> {
    const signal = options?.signal;
    return this.#call(signal, async () => {
      this.#reader = TRANSACTING;
      try {
        return await transact(
          this.#driver,
          this.#pinned,
          work,
          signal,
          options?.isolationLevel,
        );
      } finally {
        this.#reader = IDLE;
      }
    });
  }

  /**
   * Streams one statement in the line, which holds until mssql ends the
   * request, also after a reader left early or an abort.
   */
  async *stream(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<SqlServerRow, void, undefined> {
    const signal = joinedSignal(options?.signal, this.#lent);
    this.#refuse();
    using held = new DisposableStack();
    this.#running += 1;
    held.defer(() => {
      this.#running -= 1;
    });
    held.use(await this.#line.acquire({ signal }));
    const statement = stream(
      this.#driver,
      this.#pinned.request(),
      sql,
      parameters,
      signal,
    );
    const line = held.move();
    void statement.ended.then(() => line.dispose());
    this.#reader = STREAMING;
    try {
      yield* statement.rows;
    } finally {
      this.#reader = IDLE;
    }
  }

  /**
   * Runs `work` in the line. The line holds until mssql ends the request, also
   * after an abort rejected the caller, so the next call never meets a
   * connection that runs a request.
   */
  async #call<T>(
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    this.#refuse();
    this.#running += 1;
    const running = this.#line.run(work, { signal });
    const end = () => {
      this.#running -= 1;
    };
    running.then(end, end);
    return untilAborted(running, joinedSignal(signal, this.#lent));
  }

  /** A call after the connection ended, or while a stream of it is open or a transaction of it runs, would never reach the server. */
  #refuse(): void {
    this.#lent.throwIfAborted();
    if (this.#reader === STREAMING)
      throw new TypeError(
        'A connection runs one statement at a time, and a stream of it is open: leave the loop of the stream before the next call of the connection.',
      );
    if (this.#reader === TRANSACTING)
      throw new TypeError(
        'A transaction of the connection runs: run the call on the transaction that its work gets.',
      );
  }

  async release(): Promise<void> {
    if (this.#returned.signal.aborted) return;
    if (this.#running > 0) {
      this.destroy();
      return;
    }
    this.#returned.abort(
      new SqlServerConnectionClosedError(
        'The borrower released the connection.',
        undefined,
      ),
    );
    try {
      await promisify((done: (error?: Error | null) => void) =>
        this.#connection.reset(done),
      )();
    } catch {
      // A session that the server cannot reset is in a state that nobody
      // knows, whatever the failure: after EXECUTE AS … WITH NO REVERT the
      // reset fails with 596 and the connection stays logged in, and mssql's
      // socket check would lend it again (ADR 0019).
      this.#discard();
      return;
    }
    this.#connection.off('end', this.#closed);
    this.#slots.release(this.#connection);
  }

  destroy(): void {
    if (this.#returned.signal.aborted) return;
    this.#returned.abort(
      new SqlServerConnectionClosedError(
        'The borrower destroyed the connection.',
        undefined,
      ),
    );
    this.#discard();
  }

  /** Closes the connection and gives it back: the socket check of mssql's pool destroys a closed connection at the next acquire (mssql/lib/tedious/connection-pool.js:131-134). */
  #discard(): void {
    this.#connection.off('end', this.#closed);
    this.#connection.close();
    this.#slots.release(this.#connection);
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.release();
  }
}
