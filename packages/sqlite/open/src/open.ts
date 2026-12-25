import { DatabaseSync, type DatabaseSyncOptions } from 'node:sqlite';

import type { Journal } from './journal.ts';
import { UnavailableError } from './unavailable-error.ts';
import { WriteAheadLog } from './write-ahead-log.ts';

/** The path of a database, as `new DatabaseSync` of `node:sqlite` takes it. */
export type DatabasePath = ConstructorParameters<typeof DatabaseSync>[0];

/** The options of `new DatabaseSync` of `node:sqlite`, without `open` and `readOnly`. */
export type ConnectionOptions = Omit<DatabaseSyncOptions, 'open' | 'readOnly'>;

/** A reader: a read-only connection that never changes the database. */
export type ReaderOptions = ConnectionOptions & {
  readonly readOnly: true;
  readonly journal?: never;
};

/** The connection of the owner, which writes the database and sets its journal. */
export type OwnerOptions = ConnectionOptions & {
  readonly readOnly?: false;
  readonly journal?: Journal;
};

/** Opens a connection: a reader with `readOnly: true`, else an owner (ADR 0002). */
export function open(
  path: DatabasePath,
  options: ReaderOptions | OwnerOptions = {},
): DatabaseSync {
  if (options.readOnly) return connect(path, options);
  const { journal = new WriteAheadLog(), ...settings } = options;
  // A database in memory has no file, so it has no journal to set, and it
  // opens with extension loading only when the caller asks: the permission
  // model of Node refuses extension loading, and a declaration of
  // @zukhruf/schema-drift opens a database in memory when it is made.
  if (inMemory(path)) return connect(path, settings);
  // The owner of a file opens with extension loading on, so that a journal
  // can load the native library; the step after the journal sets it as the
  // caller asked.
  const database = connect(path, { ...settings, allowExtension: true });
  try {
    journal.apply(database);
    database.enableLoadExtension(settings.allowExtension ?? false);
    return database;
  } catch (error) {
    database.close();
    throw UnavailableError.from(String(path), error) ?? error;
  }
}

// The busy timeout when the caller gives none, in milliseconds, as
// better-sqlite3, Python's sqlite3 and Rails have it (ADR 0005).
const busyTimeout = 5000;

// The names SQLite gives a database in memory: ':memory:', the empty name of
// a temporary database, and a URI whose path is :memory: or whose mode is
// memory (https://sqlite.org/inmemorydb.html).
function inMemory(path: DatabasePath): boolean {
  const name = path instanceof URL ? path.href : String(path);
  if (name === ':memory:' || name === '') return true;
  if (!name.startsWith('file:')) return false;
  return (
    name.startsWith('file::memory:') || /[?&]mode=memory(?:&|$)/.test(name)
  );
}

function connect(
  path: DatabasePath,
  options: DatabaseSyncOptions,
): DatabaseSync {
  try {
    return new DatabaseSync(path, {
      ...options,
      timeout: options.timeout ?? busyTimeout,
    });
  } catch (error) {
    throw UnavailableError.from(String(path), error) ?? error;
  }
}
