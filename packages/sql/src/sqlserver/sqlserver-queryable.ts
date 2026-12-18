/**
 * A named value of a query, written `@name` in the SQL text. Each takes the
 * type that mssql gives its JavaScript type (ADR 0009): a `bigint` outside
 * the int range binds as an exact BIGINT (mssql/lib/shared.js:72-77), where a
 * `number` above 2^53 has already lost its last digits.
 */
export type SqlServerParameter =
  string | number | bigint | boolean | Date | Buffer | null;
export type SqlServerParameters = Readonly<Record<string, SqlServerParameter>>;
export type SqlServerRow = Readonly<Record<string, unknown>>;

export type SqlServerIsolationLevel =
  | 'read uncommitted'
  | 'read committed'
  | 'repeatable read'
  | 'snapshot'
  | 'serializable';

/**
 * The port that a store calls: a data source and a transaction each implement
 * it (ADR 0002). The work of a transaction gets the port too, not the
 * package's class, so a host can write its own adapter (checkpoint ADR 0011).
 */
export interface SqlServerQueryable {
  query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]>;
  transaction<T>(
    work: (transaction: SqlServerQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>;
}

/**
 * The work's view of a transaction of a connection (ADR 0019): its calls run
 * on the session of the transaction, and an inner `transaction` joins it, with
 * no savepoint (ADR 0013).
 */
export interface SqlServerTransaction extends SqlServerQueryable {
  /**
   * Gives the rows of the first result set of one statement as the server
   * sends them (ADR 0015). Until the reader leaves the loop, another call of
   * the transaction is a TypeError.
   */
  stream(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<SqlServerRow, void, undefined>;
  /** A running transaction cannot change its isolation level, so an inner `isolationLevel` is a TypeError. */
  transaction<T>(
    work: (transaction: SqlServerTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>;
}

/** A pool: runs a statement on any of its connections, and lends one connection to one caller (ADR 0019). */
export interface SqlServerDataSource extends SqlServerQueryable {
  /**
   * Waits for a connection of the pool and gives it to the caller alone. An
   * abort while it waits rejects with the reason, and withdraws the wait.
   */
  reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<SqlServerConnection>;
}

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
   * Resets the session (sp_reset_connection, which applies the login
   * settings, XACT_ABORT ON, again), then gives the connection back. A
   * connection with a call running or a transaction open, or whose session
   * the server cannot reset (EXECUTE AS … WITH NO REVERT), is destroyed
   * instead. Once; later calls do nothing.
   */
  release(): Promise<void>;
  /** Closes the connection; the pool drops it. Once; after `release()`, nothing. */
  destroy(): void;
  /** `release()` */
  [Symbol.asyncDispose](): Promise<void>;
}
