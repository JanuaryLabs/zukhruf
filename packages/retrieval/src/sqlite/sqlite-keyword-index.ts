import type { DatabaseSync } from 'node:sqlite';

import type { Metadata } from '../passage.ts';
import { identifier } from '../sql/identifier.ts';
import { type SqlitePassageStore, contractOf } from './sqlite-passage-store.ts';

/** The FTS5 index that a match searches, and the passages it indexes. */
export interface Fts5Index<M extends Metadata> {
  readonly database: DatabaseSync;
  readonly passages: string;
  /** The FTS5 table as one SQL identifier. */
  readonly index: string;
  readonly metadata: (columns: Metadata) => M;
}

const bridge: {
  indexOf: <M extends Metadata>(index: SqliteKeywordIndex<M>) => Fts5Index<M>;
} = {
  indexOf: () => {
    throw new Error('retrieval: the SqliteKeywordIndex class has not loaded');
  },
};

/** The FTS5 index of a keyword index, so a match states neither the store nor the table again. Not exported from the package. */
export function indexOf<M extends Metadata>(
  index: SqliteKeywordIndex<M>,
): Fts5Index<M> {
  return bridge.indexOf(index);
}

/**
 * The keyword index of a passage contract in SQLite: an FTS5 table, in the
 * database of its store, with the passages as its external content, that elt
 * writes (ADR 0004). A match, such as `CommonTermsMatch`, searches it, so two
 * matches over the same index read the same table.
 */
export class SqliteKeywordIndex<M extends Metadata = Metadata> {
  readonly #index: Fts5Index<M>;

  static {
    bridge.indexOf = (index) => index.#index;
  }

  constructor(options: {
    /** The store of the passages, whose connection the search runs on. */
    readonly store: SqlitePassageStore<M>;
    /** The FTS5 table over the passages, in the database of the store. */
    readonly table: string;
  }) {
    const { database, passages, metadata } = contractOf(options.store);
    this.#index = {
      database,
      passages,
      metadata,
      index: identifier(options.table),
    };
  }
}
