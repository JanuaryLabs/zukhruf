import type { DatabaseSync } from 'node:sqlite';

import {
  DeniedError,
  MissingError,
  SQLITE_BUSY,
  SQLITE_READONLY,
  UnchangedJournal,
  open,
  sqliteResultCode,
} from '@zukhruf/sqlite-open';

/**
 * How often a handle that is about to get the lock tries to get past the reads
 * of the file, first without a pause and then again with a pause of 1 ms in
 * each try. A `check` or a try that is refused reads for a few system calls
 * only, so a pause at the first of them would make a busy lock slow. Processes
 * that read without a pause can refuse many tries in a row, so the count is
 * high (ADR 0022).
 */
const TRIES_AGAINST_READS = 100;

/** Garbage collection closes a connection that nobody references, and a lock that it holds goes with it. */
const held = new Set<DatabaseSync>();

/**
 * A lock on a file that the kernel holds: an exclusive SQLite transaction on
 * the file. The kernel frees it when the holder's process dies, however it
 * dies, so a crash never leaves the file locked.
 *
 * On Unix the lock is a POSIX record lock, which the kernel ties to the
 * process and the file. Closing any other descriptor of the file in this
 * process drops the lock without a word, so open the file only through
 * `FileLock`. A network file system does not share the lock reliably between
 * machines: check the directory with `assertLocalDirectory` first.
 */
export class FileLock implements Disposable {
  readonly #path: string;
  readonly #database: DatabaseSync;

  private constructor(path: string, database: DatabaseSync) {
    this.#path = path;
    this.#database = database;
  }

  /** Opens the file, and creates it empty when it is absent. Takes no lock. */
  static open(path: string): FileLock {
    // No busy timeout: with one, a `tryLock` would wait for a holder and block
    // the event loop, so a caller tries again instead. The open does not set
    // the journal: that statement needs the lock of the file, so each `tryLock`
    // sets it.
    return new FileLock(
      path,
      open(path, { journal: new UnchangedJournal(), timeout: 0 }),
    );
  }

  /**
   * Whether a handle holds the lock on the file at `path` now. It reads
   * the file once, read-only, and never creates it. A `tryLock` at that moment
   * waits for the read to end. The answer can be stale as soon as it returns:
   * a `tryLock` that is about to succeed can still read as unlocked.
   */
  static check(path: string): 'locked' | 'unlocked' | 'missing' {
    let database: DatabaseSync;
    try {
      database = open(path, { readOnly: true, timeout: 0 });
    } catch (error) {
      if (error instanceof MissingError) return 'missing';
      // A file that exists but cannot be opened is a fault, not a missing
      // file: it surfaces as the UnavailableError of the open.
      throw error;
    }
    try {
      database.prepare('SELECT count(*) FROM sqlite_schema').get();
      return 'unlocked';
    } catch (error) {
      if (sqliteResultCode(error)?.code === SQLITE_BUSY) return 'locked';
      throw error;
    } finally {
      database.close();
    }
  }

  /**
   * Takes the lock, or returns `false` at once when another handle holds it or
   * is about to. Of the handles that try a free lock at one instant, one gets
   * it. That one waits for the reads of the file that are open, for about
   * 100 ms at most, and the wait blocks the event loop. When a read stays open
   * for longer, it returns `false` too, and nobody holds the lock. Throws the
   * `DeniedError` of `@zukhruf/sqlite-open` when the process cannot write the
   * file, as such a file takes no lock that excludes others.
   */
  tryLock(): boolean {
    if (this.#database.isTransaction) {
      throw new Error(
        `This handle holds the file lock ${JSON.stringify(this.#path)} already.`,
      );
    }
    try {
      this.#database.exec('PRAGMA busy_timeout = 0');
      // A journal on disk would outlive a holder that dies. The statement is
      // busy too while another handle holds the lock, so each try runs it.
      this.#database.exec('PRAGMA journal_mode = MEMORY');
      // The reserved lock elects one of the handles that try at one instant:
      // SQLite gives it to one handle, and the reads of the others do not
      // refuse it. `BEGIN EXCLUSIVE` alone gives it back when it meets such a
      // read, so all of them can be refused (ADR 0022).
      this.#database.exec('BEGIN IMMEDIATE');
      let taken: boolean;
      try {
        // `BEGIN EXCLUSIVE` needs a connection with no transaction. The
        // exclusive locking mode keeps the reserved lock over the rollback.
        this.#database.exec('PRAGMA locking_mode = EXCLUSIVE');
        this.#database.exec('ROLLBACK');
        taken = this.#beginsPastReads();
      } finally {
        this.#database.exec('PRAGMA locking_mode = NORMAL');
      }
      // A `BEGIN EXCLUSIVE` that is refused in the normal mode gives back each
      // lock that the exclusive mode kept.
      if (!taken) this.#database.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      if (sqliteResultCode(error)?.code === SQLITE_BUSY) return false;
      throw error;
    }
    this.#refuseReadOnly();
    held.add(this.#database);
    return true;
  }

  /**
   * Goes on from the reserved lock to the exclusive one, and returns whether it
   * got it. Only the elected handle gets here, so it waits for reads and never
   * for a holder. A read that starts refuses the pending lock for a moment.
   * Once a try has that lock, the exclusive locking mode keeps it for the next
   * try: no other read starts, and each `check` answers locked.
   */
  #beginsPastReads(): boolean {
    for (const pause of [0, 1]) {
      this.#database.exec(`PRAGMA busy_timeout = ${pause}`);
      for (let tries = 0; tries < TRIES_AGAINST_READS; tries++) {
        try {
          this.#database.exec('BEGIN EXCLUSIVE');
          return true;
        } catch (error) {
          if (sqliteResultCode(error)?.code !== SQLITE_BUSY) throw error;
        }
      }
    }
    return false;
  }

  /**
   * SQLite opens a file that the process cannot write read-only, and then
   * runs `BEGIN EXCLUSIVE` as a read: it takes a shared lock, which another
   * read-only handle shares. A write in the transaction is the trial: a
   * read-only connection refuses it, and the rollback of the lock undoes it.
   */
  #refuseReadOnly(): void {
    try {
      this.#database.exec('PRAGMA user_version = 0');
    } catch (error) {
      if (sqliteResultCode(error)?.code !== SQLITE_READONLY) throw error;
      this.#database.exec('ROLLBACK');
      throw new DeniedError(this.#path, error);
    }
  }

  /** Lets the lock go. The handle stays open for the next `tryLock`. */
  unlock(): void {
    if (!this.#database.isTransaction) {
      throw new Error(
        `This handle does not hold the file lock ${JSON.stringify(this.#path)}.`,
      );
    }
    this.#database.exec('ROLLBACK');
    held.delete(this.#database);
  }

  /** Closes the handle. A lock that it holds goes with it. */
  [Symbol.dispose](): void {
    held.delete(this.#database);
    this.#database[Symbol.dispose]();
  }
}
