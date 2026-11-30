import type { DatabaseSync } from 'node:sqlite';

import type { Journal } from './journal.ts';
import { SQLITE_BUSY, sqliteResultCode } from './result-code.ts';

// Keeps the -wal file small after a large commit, as Rails 8 does: 64 MiB.
const sizeLimit = 64 * 1024 * 1024;

/** A page size that SQLite accepts: a power of two from 512 to 65536. */
export type PageSize = 512 | 1024 | 2048 | 4096 | 8192 | 16384 | 32768 | 65536;

/**
 * When SQLite syncs the -wal file to the disk: `'normal'` before each WAL
 * checkpoint, `'full'` at each commit (ADR 0007).
 */
export type Synchronous = 'normal' | 'full';

/** The options of a write-ahead log. */
export interface WriteAheadLogOptions {
  readonly pageSize?: PageSize;
  readonly synchronous?: Synchronous;
}

/** The default journal of an owner: readers and the owner do not wait for each other. */
export class WriteAheadLog implements Journal {
  readonly #pageSize: PageSize | undefined;
  readonly #synchronous: Synchronous;

  constructor(options: WriteAheadLogOptions = {}) {
    this.#pageSize = options.pageSize;
    this.#synchronous = options.synchronous ?? 'normal';
  }

  apply(database: DatabaseSync): void {
    // SQLite takes the page size of a file only before its first write, and
    // never in a write-ahead log. The WAL step writes the header of a new
    // file, so the page size comes first. An existing file keeps its own.
    if (this.#pageSize !== undefined)
      database.exec(`PRAGMA page_size = ${this.#pageSize}`);
    const journal = switchToWriteAheadLog(database);
    if (journal !== 'wal')
      throw new Error(
        `SQLite kept the journal ${JSON.stringify(journal)} of ${JSON.stringify(database.location())}, not a write-ahead log.`,
      );
    database.exec(`PRAGMA journal_size_limit = ${sizeLimit}`);
    database.exec(`PRAGMA synchronous = ${this.#synchronous.toUpperCase()}`);
  }
}

// The WAL step reads the header of a file in the rollback journal, and then
// takes the write lock to change it. While another connection holds that
// lock, as a second owner does in its own WAL step, SQLite gives SQLITE_BUSY
// at once and does not call the busy handler: a connection that holds a read
// lock and waits for the write lock can deadlock (sqlite3_busy_handler). But
// once it holds the write lock, it does wait for readers, with the handler.
// So the WAL step itself never waits: it runs with no busy handler, and on
// SQLITE_BUSY, BEGIN EXCLUSIVE waits for every lock it lacked, from no lock.
// The step then tries again (ADR 0009).
//
// The busy handler bounds the sleeps of one statement by its busy timeout,
// and the tries of the step are several statements. So the step splits the
// connection's timeout into waits, half of what is left each, and needs no
// clock: a BEGIN EXCLUSIVE that fails has slept its whole wait, and one that
// succeeds has slept at most its wait. The sleeps of the step add up to at
// most the timeout, and to all of it while another connection keeps its lock
// (#6460).
function switchToWriteAheadLog(database: DatabaseSync): unknown {
  // The statement sets its own row shape: the caller's returnArrays and
  // readBigInts apply to the connection, and must not change this read.
  const statement = database.prepare('PRAGMA journal_mode = WAL');
  statement.setReturnArrays(false);
  const timeout = busyTimeout(database);
  let left = timeout;
  database.exec('PRAGMA busy_timeout = 0');
  try {
    for (;;) {
      try {
        return statement.get()?.journal_mode;
      } catch (error) {
        if (sqliteResultCode(error)?.code !== SQLITE_BUSY || left === 0)
          throw error;
        const wait = Math.ceil(left / 2);
        left -= wait;
        waitForLocks(database, wait);
      }
    }
  } finally {
    database.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}

function waitForLocks(database: DatabaseSync, wait: number): void {
  database.exec(`PRAGMA busy_timeout = ${wait}`);
  try {
    database.exec('BEGIN EXCLUSIVE');
    database.exec('ROLLBACK');
  } catch (error) {
    if (sqliteResultCode(error)?.code !== SQLITE_BUSY) throw error;
  } finally {
    database.exec('PRAGMA busy_timeout = 0');
  }
}

function busyTimeout(database: DatabaseSync): number {
  const statement = database.prepare('PRAGMA busy_timeout');
  statement.setReturnArrays(false);
  statement.setReadBigInts(false);
  return Number(statement.get()?.timeout);
}
