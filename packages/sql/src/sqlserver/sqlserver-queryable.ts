import type mssql from 'mssql';

import type { SqlServerTransaction } from './sqlserver-transaction.ts';

/**
 * mssql's config without the keys that the package forces (ADR 0013). The
 * nested keys go too: mssql reads `options.requestTimeout` before the
 * top-level `requestTimeout` (mssql/lib/tedious/connection-pool.js:43).
 * `beforeConnect` is the package's: it reads the server's number of a refused
 * login.
 */
export type SqlServerDataSourceOptions = Omit<
  mssql.config,
  'requestTimeout' | 'validateConnection' | 'options' | 'pool' | 'beforeConnect'
> & {
  readonly options?: Omit<
    mssql.IOptions,
    'requestTimeout' | 'abortTransactionOnError'
  >;
  readonly pool?: Omit<
    mssql.PoolOpts<mssql.Connection>,
    'acquireTimeoutMillis'
  >;
};

export type SqlServerParameter =
  string | number | boolean | Date | Buffer | null;
export type SqlServerParameters = Readonly<Record<string, SqlServerParameter>>;
export type SqlServerRow = Readonly<Record<string, unknown>>;

export type SqlServerIsolationLevel =
  | 'read uncommitted'
  | 'read committed'
  | 'repeatable read'
  | 'snapshot'
  | 'serializable';

/** The port that a store calls: a data source and a transaction each implement it (ADR 0002). */
export interface SqlServerQueryable {
  query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]>;
  transaction(
    work: (transaction: SqlServerTransaction) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<void>;
}
