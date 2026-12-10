import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';

import type { Metadata } from '../passage.ts';
import {
  type SqlServerPassageStore,
  contractOf,
} from './sqlserver-passage-store.ts';

/** The passage vectors and the passages that a vector search of SQL Server reads. */
export type PassageVectorsRelation<M extends Metadata> = {
  readonly queryable: Pick<SqlServerQueryable, 'query'>;
  /** The passages, qualified by the schema of the store when it has one. */
  readonly passages: string;
  /** Reads the metadata of a passage from the other columns of its row. */
  readonly metadata: (columns: Metadata) => M;
  /** The passage vectors, qualified as the passages are. */
  readonly vectors: string;
};

const bridge: {
  relationOf: <M extends Metadata>(
    vectors: SqlServerPassageVectors<M>,
  ) => PassageVectorsRelation<M>;
} = {
  relationOf: () => {
    throw new Error(
      'retrieval: the SqlServerPassageVectors class has not loaded',
    );
  },
};

/** The relation of passage vectors, so a vector search states neither the store nor the name again. Not exported from the package. */
export function relationOf<M extends Metadata>(
  vectors: SqlServerPassageVectors<M>,
): PassageVectorsRelation<M> {
  return bridge.relationOf(vectors);
}

/**
 * The passage vectors of a passage contract in SQL Server: a relation of
 * `id, vector, model`, in the schema of its store, that elt writes beside the
 * passages. A vector search, such as `ExactSearch`, reads them, so two
 * searches over the same passage vectors read the same relation.
 */
export class SqlServerPassageVectors<M extends Metadata = Metadata> {
  readonly #relation: PassageVectorsRelation<M>;

  static {
    bridge.relationOf = (vectors) => vectors.#relation;
  }

  constructor(options: {
    /** The store of the passages, whose queryable and schema the search uses. */
    readonly store: SqlServerPassageStore<M>;
    /** The passage vectors, in the schema of the store. */
    readonly table: string;
  }) {
    const contract = contractOf(options.store);
    this.#relation = {
      queryable: contract.queryable,
      passages: contract.passages,
      metadata: contract.metadata,
      vectors: contract.relation(options.table),
    };
  }
}
