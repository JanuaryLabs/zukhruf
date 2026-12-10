import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';

import type { Metadata } from '../passage.ts';
import {
  type SqlServerPassageStore,
  contractOf,
} from './sqlserver-passage-store.ts';

/** The full-text indexed table that a match searches, and the passages it indexes. */
export interface FullTextIndex<M extends Metadata> {
  readonly queryable: Pick<SqlServerQueryable, 'query'>;
  readonly passages: string;
  readonly metadata: (columns: Metadata) => M;
  /** The table of the full-text index, qualified as the passages are. */
  readonly table: string;
}

const bridge: {
  indexOf: <M extends Metadata>(
    index: SqlServerKeywordIndex<M>,
  ) => FullTextIndex<M>;
} = {
  indexOf: () => {
    throw new Error(
      'retrieval: the SqlServerKeywordIndex class has not loaded',
    );
  },
};

/** The full-text indexed table of a keyword index, so a match states neither the store nor the table again. Not exported from the package. */
export function indexOf<M extends Metadata>(
  index: SqlServerKeywordIndex<M>,
): FullTextIndex<M> {
  return bridge.indexOf(index);
}

/**
 * The keyword index of a passage contract in SQL Server: a full-text index
 * on the `[text]` column of a base table, in the schema of its store, whose
 * full-text key is the passage id, that elt writes (ADR 0004). A match, such
 * as `FreeText`, searches it, so two matches over the same index read the
 * same table.
 */
export class SqlServerKeywordIndex<M extends Metadata = Metadata> {
  readonly #index: FullTextIndex<M>;

  static {
    bridge.indexOf = (index) => index.#index;
  }

  constructor(options: {
    /** The store of the passages, whose queryable and schema the search uses. */
    readonly store: SqlServerPassageStore<M>;
    /** The base table, in the schema of the store, that holds the full-text index on `[text]` with the passage id as its key. */
    readonly table: string;
  }) {
    const contract = contractOf(options.store);
    this.#index = {
      queryable: contract.queryable,
      passages: contract.passages,
      metadata: contract.metadata,
      table: contract.relation(options.table),
    };
  }
}
