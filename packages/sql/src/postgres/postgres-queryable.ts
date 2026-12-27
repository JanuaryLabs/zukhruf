/**
 * A positional value of a query, written `$1`, `$2` and on in the SQL text:
 * a scalar that postgres.js serializes (its `Serializable`) and that pg
 * writes, or a one-dimensional array of them, which each driver sends as a
 * Postgres array literal; cast it in the SQL, as `$1::float8[]`. An object is
 * a type error: stringify JSON first.
 */
export type PostgresParameter = PostgresScalar | readonly PostgresScalar[];
export type PostgresScalar =
  string | number | bigint | boolean | Date | Uint8Array | null;
export type PostgresRow = Readonly<Record<string, unknown>>;

export type PostgresIsolationLevel =
  'read committed' | 'repeatable read' | 'serializable';

/**
 * The port that a store calls: each adapter and the transaction that it gives
 * implement it (ADR 0002, ADR 0012). While an inner transaction of a
 * transaction runs, a statement or a second inner transaction beside it
 * rejects with a TypeError. A call on the transaction of an inner one that
 * ended rejects with PostgresTransactionAlreadyClosedError (ADR 0024).
 */
export interface PostgresQueryable {
  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]>;
  transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T>;
}

/** A pool: runs a statement on any of its connections, and lends one connection to one caller (ADR 0019). */
export interface PostgresDataSource extends PostgresQueryable {
  /**
   * Waits for a connection of the pool and gives it to the caller alone. An
   * abort while it waits rejects with the reason; a connection that comes
   * later goes back to the pool.
   */
  reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<PostgresConnection>;
}

/**
 * One connection of a pool, for its borrower alone: its session keeps its
 * settings, TEMP tables and session locks between calls (ADR 0019). A call
 * after `release()` or `destroy()` rejects with PostgresConnectionClosedError,
 * and a second `transaction()` while one runs with a TypeError (ADR 0023).
 */
export interface PostgresConnection extends PostgresQueryable, AsyncDisposable {
  /**
   * Aborts, with a PostgresConnectionClosedError, when the server or the
   * network ends the connection while it is lent; not at `release()` or
   * `destroy()`.
   */
  readonly ended: AbortSignal;
  /**
   * Gives the connection back to its pool as it is: call it only when the
   * session holds nothing. A connection with a statement running or a
   * transaction open is destroyed instead. Once; later calls do nothing.
   */
  release(): void;
  /**
   * Ends the connection, also while a statement runs: the server then drops
   * its locks and settings, and a running call rejects with
   * PostgresConnectionClosedError. Once; after `release()`, nothing.
   */
  destroy(): void;
  /** `release()` */
  [Symbol.asyncDispose](): Promise<void>;
}
