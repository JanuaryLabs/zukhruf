import { readdirSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { quoteIdentifier } from '@zukhruf/sql/sqlite';

import type { Metadata } from '../passage.ts';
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

// The native libraries are at the package root, so this file finds them from
// src/ in the tests and from dist/ in the package (sqlite-open ADR 0006). A
// copy of sqlite-open's PersistentWriteAheadLog.apply
// (docs/copied-from-sqlite-open.md).
const lib = new URL('../../lib/', import.meta.url);
const suffixes: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'dylib',
  linux: 'so',
  win32: 'dll',
};

/**
 * Adds the SQL function `retrieval_bm25` to the connection. Each load keeps
 * one more handle of the library on the connection, so only the constructor
 * of a keyword index and `withScoring` load it.
 */
function loadScoring(database: DatabaseSync): void {
  const platform = `${process.platform}-${process.arch}`;
  const library = new URL(
    `${platform}/retrieval_bm25.${String(suffixes[process.platform])}`,
    lib,
  );
  try {
    database.loadExtension(fileURLToPath(library), 'sqlite3_retrievalbm_init');
  } catch (cause) {
    if (!Error.isError(cause) || !('code' in cause)) throw cause;
    // node:sqlite gives ERR_INVALID_STATE for a closed connection too.
    if (cause.code === 'ERR_INVALID_STATE' && database.isOpen)
      throw new TypeError(
        'SqliteKeywordIndex loads the native library of @zukhruf/retrieval into the connection of its store, and the connection does not allow extensions. Open it with allowExtension: true.',
        { cause },
      );
    if (cause.code !== 'ERR_LOAD_SQLITE_EXTENSION') throw cause;
    let platforms: string[];
    try {
      platforms = readdirSync(lib);
    } catch (error) {
      if (
        !Error.isError(error) ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
      platforms = [];
    }
    if (platforms.includes(platform)) throw cause;
    throw new Error(
      `@zukhruf/retrieval has no native library for ${platform}. ${platforms.length === 0 ? 'It has none.' : `It has one for ${platforms.join(', ')}.`}`,
      { cause },
    );
  }
}

/**
 * Runs a statement that calls `retrieval_bm25`. A host that closes the
 * connection of a keyword index and opens it again gets a new SQLite
 * connection on the same `DatabaseSync`, without the function: the statement
 * then fails with "no such function", and this loads the library into the
 * connection and runs it once more. Not exported from the package.
 */
export function withScoring<T>(database: DatabaseSync, run: () => T): T {
  try {
    return run();
  } catch (cause) {
    if (
      !Error.isError(cause) ||
      !('code' in cause) ||
      cause.code !== 'ERR_SQLITE_ERROR' ||
      cause.message !== 'no such function: retrieval_bm25'
    )
      throw cause;
    loadScoring(database);
    return run();
  }
}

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
 * matches over the same index read the same table. The constructor loads the
 * native library of the package into the connection of the store, so the SQL
 * function `retrieval_bm25` exists, and a retriever loads it again when the
 * host has closed and opened that connection since. It throws a `TypeError`
 * when the open connection does not allow extensions, and an `Error` that
 * names the platform when the package has no native library for it.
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
    loadScoring(database);
    this.#index = {
      database,
      passages,
      metadata,
      index: quoteIdentifier(options.table),
    };
  }
}
