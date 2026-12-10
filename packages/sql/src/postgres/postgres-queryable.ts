/**
 * A positional value of a query, written `$1`, `$2` and on in the SQL text:
 * a scalar that postgres.js serializes (its `Serializable`) and that pg
 * writes, or a one-dimensional array of them, which each driver sends as a
 * Postgres array literal; cast it in the SQL, as `$1::float8[]`. An object is
 * a type error: stringify JSON first.
 */
export type PostgresParameter = PostgresScalar | readonly PostgresScalar[];
type PostgresScalar =
  string | number | bigint | boolean | Date | Uint8Array | null;
export type PostgresRow = Readonly<Record<string, unknown>>;

export type PostgresIsolationLevel =
  'read committed' | 'repeatable read' | 'serializable';

/** The port that a store calls: each adapter and the transaction that it gives implement it (ADR 0002, ADR 0012). */
export interface PostgresQueryable {
  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]>;
  transaction(
    work: (transaction: PostgresQueryable) => Promise<void>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<void>;
}
