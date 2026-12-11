import type mssql from 'mssql';

/**
 * mssql's config without the keys that the package forces (ADR 0013). The
 * nested keys go too: mssql reads `options.requestTimeout` before the
 * top-level `requestTimeout` (mssql/lib/tedious/connection-pool.js:43).
 * `beforeConnect` is the package's: it reads the server's number of a refused
 * login, and keeps a connection that got a fatal error out of the pool.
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
type SqlServerPoolOptions = Omit<
  mssql.PoolOpts<mssql.Connection>,
  'acquireTimeoutMillis'
>;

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
  transaction(
    work: (transaction: SqlServerQueryable) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<void>;
}
