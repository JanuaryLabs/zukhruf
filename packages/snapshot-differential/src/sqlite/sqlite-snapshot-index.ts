import type { DatabaseSync, StatementSync } from 'node:sqlite';

import { open } from '@zukhruf/sqlite-open';

import type { SnapshotIndex, UnseenKey } from '../snapshot-index.ts';
import {
  type SavedEntry,
  type SavedSnapshot,
  type SnapshotChanges,
  type StoredEntries,
  expiryIn,
  fingerprintIn,
  invalid,
  readEntry,
  readListed,
  savedEntryOf,
} from '../snapshot-state.ts';

// The snapshot and its listed keys; what a fill gives, in the order the
// store gave it; the edits of the diff that runs; and
// what the last state of a diff changed, which its changes read. Each table is
// TEMP, so SQLite keeps it in an anonymous temporary file that the system
// removes when the connection closes or the process dies.
const schema = `
  CREATE TEMP TABLE saved (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires_by TEXT) WITHOUT ROWID;
  CREATE TEMP TABLE listed (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE filled (key TEXT NOT NULL, fingerprint TEXT NOT NULL, expires_by TEXT);
  CREATE TEMP TABLE filled_listed (key TEXT NOT NULL);
  CREATE TEMP TABLE seen (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE put (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires_by TEXT) WITHOUT ROWID;
  CREATE TEMP TABLE dropped (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE put_changes (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires_by TEXT) WITHOUT ROWID;
  CREATE TEMP TABLE remove_changes (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE listed_put_changes (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE listed_remove_changes (key TEXT PRIMARY KEY) WITHOUT ROWID;
`;

// A SnapshotIndex in SQLite, for a snapshot larger than memory (Labio and
// Garcia-Molina's disk-based snapshot differential). Fill it with what a
// store saved before its first diff. A diff writes its edits in a
// transaction, so the heap holds one key at a time, and commits it at each
// state. A diff that fails or stops before a state leaves the snapshot as the
// state before it left it.
export class SqliteSnapshotIndex implements SnapshotIndex {
  readonly #database: DatabaseSync;
  readonly #statements: Statements;
  // Counts the diffs: the changes of a diff read the tables only until the
  // next one begins, and only an index that no diff used takes a fill.
  #diffs = 0;
  // Counts the states: the changes of a state read the tables only until the
  // diff yields its next state.
  #states = 0;

  constructor() {
    this.#database = open(':memory:');
    this.#database.exec('PRAGMA temp_store = FILE');
    this.#database.exec(schema);
    this.#statements = new Statements(this.#database);
  }

  // Writes what a store saved in one transaction: a fill that fails leaves
  // the index as it was. A store gives its entries in an order of its own,
  // and a B-tree that takes its keys in a random order on disk writes a page
  // for most keys, so the entries go to tables with no key first, and
  // SQLite's sorter, which spills to temporary files, puts them in key order.
  async fill(saved: SavedSnapshot<StoredEntries>): Promise<void> {
    if (this.#diffs > 0)
      throw new TypeError('A SqliteSnapshotIndex fills before its first diff');
    const statements = this.#statements;
    this.#database.exec('BEGIN');
    try {
      for await (const [key, value] of saved.snapshot) {
        const entry = readEntry('snapshot', key, value);
        statements.fill.run(key, fingerprintIn(entry), expiryIn(entry));
      }
      for await (const [key, value] of saved.listed) {
        readListed(key, value);
        statements.fillListed.run(key);
      }
      try {
        statements.saveFilled.run();
      } catch (error) {
        if (!isPrimaryKeyConflict(error)) throw error;
        const twice = statements.filledTwice.get();
        if (twice === undefined) throw error;
        throw invalid('snapshot', text(twice.key));
      }
      this.#database.exec(`
        INSERT OR IGNORE INTO listed SELECT key FROM filled_listed ORDER BY key;
        DELETE FROM filled;
        DELETE FROM filled_listed;
        COMMIT;
      `);
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
  }

  begin(): void {
    // A diff that did not finish holds its transaction: the edits since its
    // last state go, and so do the keys it listed before that state.
    if (this.#database.isTransaction) this.#database.exec('ROLLBACK');
    this.#diffs++;
    this.#database.exec(`
      BEGIN;
      DELETE FROM seen;
      DELETE FROM put_changes;
      DELETE FROM remove_changes;
      DELETE FROM listed_put_changes;
      DELETE FROM listed_remove_changes;
    `);
  }

  saved(key: string): SavedEntry | undefined {
    const row = this.#statements.saved.get(key);
    return row === undefined ? undefined : entryOf(row);
  }

  see(key: string): boolean {
    return this.#statements.see.run(key).changes === 1;
  }

  put(key: string, entry: SavedEntry): void {
    this.#statements.put.run(key, fingerprintIn(entry), expiryIn(entry));
  }

  drop(key: string): void {
    this.#statements.drop.run(key);
  }

  *unseen(): Generator<UnseenKey> {
    for (const row of this.#statements.unseen.iterate())
      yield {
        key: text(row.key),
        saved: entryOf(row),
        listed: row.listed === 1,
      };
  }

  // Keeps what the diff changed since its last state, makes those edits the
  // snapshot, and commits. The diff goes on with the keys it listed, in a
  // new transaction.
  flush(): SnapshotChanges {
    this.#apply();
    this.#database.exec('BEGIN');
    return this.#changes();
  }

  // Keeps what the diff changed since its last state, makes its edits the
  // snapshot, and commits.
  finish(continues: boolean): SnapshotChanges {
    this.#database.exec(`
      ${
        continues
          ? `INSERT INTO listed_put_changes
               SELECT key FROM seen
               WHERE NOT EXISTS (SELECT 1 FROM listed l WHERE l.key = seen.key);
             INSERT INTO listed SELECT key FROM listed_put_changes;`
          : `INSERT INTO listed_remove_changes SELECT key FROM listed;
             DELETE FROM listed;`
      }
      DELETE FROM seen;
    `);
    this.#apply();
    return this.#changes();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#database.isOpen) this.#database.close();
  }

  // Keeps what the edits since the last state change in the snapshot, makes
  // them the snapshot, and commits.
  #apply(): void {
    this.#states++;
    this.#database.exec(`
      DELETE FROM put_changes;
      DELETE FROM remove_changes;
      INSERT INTO put_changes
        SELECT p.key, p.fingerprint, p.expires_by FROM put p
        LEFT JOIN saved s ON s.key = p.key
        WHERE s.key IS NULL
          OR s.fingerprint IS NOT p.fingerprint
          OR s.expires_by IS NOT p.expires_by;
      INSERT INTO remove_changes
        SELECT d.key FROM dropped d
        WHERE EXISTS (SELECT 1 FROM saved s WHERE s.key = d.key);
      DELETE FROM saved WHERE key IN (SELECT key FROM dropped);
      INSERT OR REPLACE INTO saved SELECT key, fingerprint, expires_by FROM put;
      DELETE FROM put;
      DELETE FROM dropped;
      COMMIT;
    `);
  }

  // The snapshot changes of the last state.
  #changes(): SnapshotChanges {
    const statements = this.#statements;
    const rows = this.#rows.bind(this);
    return {
      snapshot: {
        put: rows(statements.putChanges, (row) => [
          text(row.key),
          entryOf(row),
        ]),
        remove: rows(statements.removeChanges, (row) => text(row.key)),
      },
      listed: {
        put: rows(statements.listedPutChanges, (row) => [text(row.key), true]),
        remove: rows(statements.listedRemoveChanges, (row) => text(row.key)),
      },
    };
  }

  // The rows of a statement as the caller iterates them, while the state
  // that gave them is the last one.
  #rows<Value>(
    statement: StatementSync,
    value: (row: Row) => Value,
  ): Iterable<Value> {
    const diff = this.#diffs;
    const state = this.#states;
    const current = () => {
      if (diff !== this.#diffs)
        throw new TypeError(
          'The changes of a diff are read before the next diff of its index',
        );
      if (state !== this.#states)
        throw new TypeError(
          'The changes of a state are read before the next state of its diff',
        );
    };
    return {
      *[Symbol.iterator]() {
        current();
        for (const row of statement.iterate()) {
          current();
          yield value(row);
        }
      },
    };
  }
}

type Row = Record<string, unknown>;

class Statements {
  readonly fill: StatementSync;
  readonly fillListed: StatementSync;
  readonly saveFilled: StatementSync;
  readonly filledTwice: StatementSync;
  readonly saved: StatementSync;
  readonly see: StatementSync;
  readonly put: StatementSync;
  readonly drop: StatementSync;
  readonly unseen: StatementSync;
  readonly putChanges: StatementSync;
  readonly removeChanges: StatementSync;
  readonly listedPutChanges: StatementSync;
  readonly listedRemoveChanges: StatementSync;

  constructor(database: DatabaseSync) {
    this.fill = database.prepare(
      'INSERT INTO filled (key, fingerprint, expires_by) VALUES (?, ?, ?)',
    );
    this.fillListed = database.prepare(
      'INSERT INTO filled_listed (key) VALUES (?)',
    );
    this.saveFilled = database.prepare(
      'INSERT INTO saved SELECT key, fingerprint, expires_by FROM filled ORDER BY key',
    );
    // A key that a fill gave twice, or that an earlier fill gave.
    this.filledTwice = database.prepare(`
      SELECT key FROM (SELECT key FROM filled UNION ALL SELECT key FROM saved)
      GROUP BY key HAVING count(*) > 1 ORDER BY key LIMIT 1
    `);
    this.saved = database.prepare(
      'SELECT fingerprint, expires_by FROM saved WHERE key = ?',
    );
    this.see = database.prepare(
      'INSERT INTO seen (key) VALUES (?) ON CONFLICT DO NOTHING',
    );
    this.put = database.prepare(
      'INSERT INTO put (key, fingerprint, expires_by) VALUES (?, ?, ?)',
    );
    this.drop = database.prepare(
      'INSERT INTO dropped (key) VALUES (?) ON CONFLICT DO NOTHING',
    );
    this.unseen = database.prepare(`
      SELECT s.key, s.fingerprint, s.expires_by,
        EXISTS (SELECT 1 FROM listed l WHERE l.key = s.key) AS listed
      FROM saved s
      WHERE NOT EXISTS (SELECT 1 FROM seen WHERE seen.key = s.key)
      ORDER BY s.key
    `);
    this.putChanges = database.prepare(
      'SELECT key, fingerprint, expires_by FROM put_changes ORDER BY key',
    );
    this.removeChanges = database.prepare(
      'SELECT key FROM remove_changes ORDER BY key',
    );
    this.listedPutChanges = database.prepare(
      'SELECT key FROM listed_put_changes ORDER BY key',
    );
    this.listedRemoveChanges = database.prepare(
      'SELECT key FROM listed_remove_changes ORDER BY key',
    );
  }
}

function entryOf(row: Row): SavedEntry {
  return savedEntryOf(
    text(row.fingerprint),
    row.expires_by === null ? null : text(row.expires_by),
  );
}

// SQLITE_CONSTRAINT_PRIMARYKEY, which node:sqlite gives as errcode.
function isPrimaryKeyConflict(error: unknown): boolean {
  return Error.isError(error) && 'errcode' in error && error.errcode === 1555;
}

function text(value: unknown): string {
  if (typeof value !== 'string')
    throw new TypeError(`SQLite gave ${String(value)} for a text`);
  return value;
}
