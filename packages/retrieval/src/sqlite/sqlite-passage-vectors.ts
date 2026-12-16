import type { DatabaseSync } from 'node:sqlite';

import { quoteIdentifier } from '@zukhruf/sql/sqlite';

import type { Metadata } from '../passage.ts';
import { type SqlitePassageStore, contractOf } from './sqlite-passage-store.ts';

/** The passage vectors and the passages that a vector search of SQLite reads. */
export type PassageVectorsRelation<M extends Metadata> = {
  readonly database: DatabaseSync;
  /** The passages as one SQLite identifier. */
  readonly passages: string;
  /** Reads the metadata of a passage from the other columns of its row. */
  readonly metadata: (columns: Metadata) => M;
  /** The passage vectors as one SQLite identifier. */
  readonly vectors: string;
};

const bridge: {
  relationOf: <M extends Metadata>(
    vectors: SqlitePassageVectors<M>,
  ) => PassageVectorsRelation<M>;
} = {
  relationOf: () => {
    throw new Error('retrieval: the SqlitePassageVectors class has not loaded');
  },
};

/** The relation of passage vectors, so a vector search states neither the store nor the name again. Not exported from the package. */
export function relationOf<M extends Metadata>(
  vectors: SqlitePassageVectors<M>,
): PassageVectorsRelation<M> {
  return bridge.relationOf(vectors);
}

/**
 * The passage vectors of a passage contract in SQLite: a table or view of
 * `id, vector, model`, in the database of its store, that elt writes beside
 * the passages. A vector search, such as `SqliteExactSearch`, reads them, so
 * two searches over the same passage vectors read the same table.
 */
export class SqlitePassageVectors<M extends Metadata = Metadata> {
  readonly #relation: PassageVectorsRelation<M>;

  static {
    bridge.relationOf = (vectors) => vectors.#relation;
  }

  constructor(options: {
    /** The store of the passages, whose connection the search runs on. */
    readonly store: SqlitePassageStore<M>;
    /** The passage vectors, in the database of the store. */
    readonly table: string;
  }) {
    const contract = contractOf(options.store);
    this.#relation = {
      database: contract.database,
      passages: contract.passages,
      metadata: contract.metadata,
      vectors: quoteIdentifier(options.table),
    };
  }
}
