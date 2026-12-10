import type { PostgresQueryable } from '@zukhruf/sql/postgres';

import type { Metadata } from '../passage.ts';
import { identifier } from '../sql/identifier.ts';
import {
  type PostgresPassageStore,
  contractOf,
} from './postgres-passage-store.ts';

/** The `tsvector` column that a match searches, and the passages it indexes. */
export interface TsvectorIndex<M extends Metadata> {
  readonly queryable: Pick<PostgresQueryable, 'query'>;
  readonly passages: string;
  readonly metadata: (columns: Metadata) => M;
  /** The column as one SQL identifier. */
  readonly column: string;
  /** The name of the column, as `pg_stats.attname` holds it. */
  readonly columnName: string;
  readonly configuration: string;
}

const bridge: {
  indexOf: <M extends Metadata>(
    index: PostgresKeywordIndex<M>,
  ) => TsvectorIndex<M>;
} = {
  indexOf: () => {
    throw new Error('retrieval: the PostgresKeywordIndex class has not loaded');
  },
};

/** The `tsvector` column of a keyword index, so a match states neither the store nor the column again. Not exported from the package. */
export function indexOf<M extends Metadata>(
  index: PostgresKeywordIndex<M>,
): TsvectorIndex<M> {
  return bridge.indexOf(index);
}

/**
 * The keyword index of a passage contract in Postgres: a `tsvector` column
 * of the passages, `to_tsvector(configuration, text)`, with a GIN index, that
 * elt writes (ADR 0004). A match, such as `DropMostFrequent`, searches it, so
 * two matches over the same index read the same column.
 */
export class PostgresKeywordIndex<M extends Metadata = Metadata> {
  readonly #index: TsvectorIndex<M>;

  static {
    bridge.indexOf = (index) => index.#index;
  }

  constructor(options: {
    /** The store of the passages, whose queryable and schema the search uses. */
    readonly store: PostgresPassageStore<M>;
    /** The `tsvector` column of the passages. */
    readonly column: string;
    /** The text search configuration that made the column, 'english' when absent. */
    readonly configuration?: string;
  }) {
    const { queryable, passages, metadata } = contractOf(options.store);
    this.#index = {
      queryable,
      passages,
      metadata,
      column: identifier(options.column),
      columnName: options.column,
      configuration: options.configuration ?? 'english',
    };
  }
}
