import type { DatabaseSync, StatementSync } from 'node:sqlite';

import { open } from '@zukhruf/sqlite-open';

import type {
  GroupedSnapshotIndex,
  IndexedGroup,
  MovedFromGroup,
  UnreadGroup,
  VanishedKey,
} from '../snapshot-index.ts';
import {
  type GroupedSnapshotChanges,
  type SavedEntry,
  type SavedGroup,
  type SavedGroupedSnapshot,
  type StoredEntries,
  type UnknownEntry,
  expiryIn,
  fingerprintIn,
  invalid,
  readGroup,
  readListed,
  readUnknown,
  savedEntryOf,
  sorted,
} from '../snapshot-state.ts';

// The grouped snapshot: a key has one row in saved_entries, in a group, or in
// no group with its holder. Then what a fill gives, in the order the store
// gave it. Then the edits of the diff that runs: the groups
// it lists, puts with their records, and drops, and every key that waits in
// no group. Last, what the last state of a diff changed in each collection;
// a group it put is read from the snapshot.
// Each table is TEMP, so SQLite keeps it in an anonymous temporary file that
// the system removes when the connection closes or the process dies.
// entries_of_group is the index of the records of a group; the primary key
// keeps each of its pairs unique.
const schema = `
  CREATE TEMP TABLE saved_groups (group_key TEXT PRIMARY KEY, fingerprint TEXT) WITHOUT ROWID;
  CREATE TEMP TABLE saved_entries (
    key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires_by TEXT,
    group_key TEXT, holder TEXT,
    CHECK (group_key IS NULL OR holder IS NULL)
  ) WITHOUT ROWID;
  CREATE INDEX temp.entries_of_group ON saved_entries (group_key, key);
  CREATE TEMP TABLE saved_listed (group_key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE filled_groups (group_key TEXT NOT NULL, fingerprint TEXT);
  CREATE TEMP TABLE filled_entries (
    key TEXT NOT NULL, fingerprint TEXT NOT NULL, expires_by TEXT,
    group_key TEXT, holder TEXT
  );
  CREATE TEMP TABLE filled_listed (group_key TEXT NOT NULL);
  CREATE TEMP TABLE seen (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE listed (group_key TEXT PRIMARY KEY, failed INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TEMP TABLE put (group_key TEXT PRIMARY KEY, fingerprint TEXT) WITHOUT ROWID;
  CREATE TEMP TABLE put_entries (
    key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires_by TEXT,
    group_key TEXT NOT NULL,
    UNIQUE (group_key, key)
  ) WITHOUT ROWID;
  CREATE TEMP TABLE dropped (group_key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE waiting (
    key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires_by TEXT, holder TEXT
  ) WITHOUT ROWID;
  CREATE TEMP TABLE group_put_changes (group_key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE group_remove_changes (group_key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE unknown_put_changes (
    key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires_by TEXT, holder TEXT
  ) WITHOUT ROWID;
  CREATE TEMP TABLE unknown_remove_changes (key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE listed_put_changes (group_key TEXT PRIMARY KEY) WITHOUT ROWID;
  CREATE TEMP TABLE listed_remove_changes (group_key TEXT PRIMARY KEY) WITHOUT ROWID;
`;

// A GroupedSnapshotIndex in SQLite, for a grouped snapshot larger than
// memory. Fill it with what a store saved before its first diff. A diff
// writes its edits in a transaction, so the heap holds one group at a time,
// and commits it at each state. A diff that fails or stops before a state
// leaves the snapshot as the state before it left it.
export class SqliteGroupedSnapshotIndex implements GroupedSnapshotIndex {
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
  // the index as it was. A store gives its groups in an order of its own, and
  // a B-tree that takes its keys in a random order on disk writes a page for
  // most keys, so the entries go to tables with no key first, in the order
  // the store gave them, and SQLite's sorter, which spills to temporary files,
  // puts them in key order.
  async fill(saved: SavedGroupedSnapshot<StoredEntries>): Promise<void> {
    if (this.#diffs > 0)
      throw new TypeError(
        'A SqliteGroupedSnapshotIndex fills before its first diff',
      );
    const statements = this.#statements;
    this.#database.exec('BEGIN');
    try {
      for await (const [key, value] of saved.groups) {
        const group = readGroup(key, value);
        statements.fillGroup.run(key, group.fingerprint);
        for (const [record, entry] of Object.entries(group.snapshot))
          statements.fillEntry.run(
            record,
            fingerprintIn(entry),
            expiryIn(entry),
            key,
            null,
          );
      }
      for await (const [key, value] of saved.unknown) {
        const { saved: entry, holder = null } = readUnknown(key, value);
        statements.fillEntry.run(
          key,
          fingerprintIn(entry),
          expiryIn(entry),
          null,
          holder,
        );
      }
      for await (const [key, value] of saved.listed) {
        readListed(key, value);
        statements.fillListed.run(key);
      }
      try {
        statements.saveFilledGroups.run();
      } catch (error) {
        if (!isPrimaryKeyConflict(error)) throw error;
        const twice = statements.filledGroupTwice.get();
        if (twice === undefined) throw error;
        throw invalid('groups', text(twice.group_key));
      }
      // A fill builds the index of the records of a group after its entries,
      // with the sorter, where the entries in key order would reach it in a
      // random order.
      this.#database.exec('DROP INDEX temp.entries_of_group');
      try {
        statements.saveFilledEntries.run();
      } catch (error) {
        if (!isPrimaryKeyConflict(error)) throw error;
        // The key's last entry in the store's order is the one that met the
        // key again: a group's names the group, an unknown key's the key.
        const twice = statements.filledEntryTwice.get();
        if (twice === undefined) throw error;
        throw twice.group_key === null
          ? invalid('unknown', text(twice.key))
          : invalid('groups', text(twice.group_key));
      }
      this.#database.exec(`
        CREATE INDEX temp.entries_of_group ON saved_entries (group_key, key);
        INSERT OR IGNORE INTO saved_listed
          SELECT group_key FROM filled_listed ORDER BY group_key;
        DELETE FROM filled_groups;
        DELETE FROM filled_entries;
        DELETE FROM filled_listed;
      `);
      // A holder names a group of the snapshot, since an open scan keeps
      // every group until its last part.
      const orphan = statements.orphan.get();
      if (orphan !== undefined) throw invalid('unknown', text(orphan.key));
      this.#database.exec('COMMIT');
    } catch (error) {
      this.#database.exec('ROLLBACK');
      throw error;
    }
  }

  begin(): void {
    // A diff that did not finish holds its transaction: the edits since its
    // last state go, and so do the keys and groups it listed before that
    // state.
    if (this.#database.isTransaction) this.#database.exec('ROLLBACK');
    this.#diffs++;
    this.#database.exec(`
      BEGIN;
      DELETE FROM seen;
      DELETE FROM listed;
      DELETE FROM group_put_changes;
      DELETE FROM group_remove_changes;
      DELETE FROM unknown_put_changes;
      DELETE FROM unknown_remove_changes;
      DELETE FROM listed_put_changes;
      DELETE FROM listed_remove_changes;
    `);
  }

  list(group: string, failed: boolean): boolean {
    return this.#statements.list.run(group, failed ? 1 : 0).changes === 1;
  }

  group(group: string): IndexedGroup | undefined {
    const row = this.#statements.group.get(group);
    if (row === undefined) return undefined;
    const records = this.#statements.records;
    return {
      fingerprint: nullableText(row.fingerprint),
      *records() {
        for (const record of records.iterate(group))
          yield [text(record.key), entryOf(record)] as const;
      },
    };
  }

  saved(key: string): SavedEntry | undefined {
    const row = this.#statements.saved.get(key);
    return row === undefined ? undefined : entryOf(row);
  }

  see(key: string): boolean {
    return this.#statements.see.run(key).changes === 1;
  }

  put(group: string, saved: SavedGroup): void {
    this.#statements.put.run(group, saved.fingerprint);
    for (const [key, entry] of Object.entries(saved.snapshot))
      this.#statements.putEntry.run(
        key,
        fingerprintIn(entry),
        expiryIn(entry),
        group,
      );
  }

  drop(group: string): void {
    this.#statements.drop.run(group);
  }

  *unread(): Generator<UnreadGroup> {
    for (const row of this.#statements.unread.iterate())
      yield {
        key: text(row.group_key),
        listed: row.listed === 1,
        failed: row.failed === 1,
      };
  }

  *movedFrom(): Generator<MovedFromGroup> {
    // Few groups lose a record, and the caller puts each one, so the list is
    // read before the first put.
    for (const row of this.#statements.movedFrom.all()) {
      const key = text(row.group_key);
      yield {
        key,
        fingerprint: nullableText(row.fingerprint),
        rest: this.#statements.rest
          .all(key)
          .map((record) => [text(record.key), entryOf(record)] as const),
      };
    }
  }

  *vanished(): Generator<VanishedKey> {
    for (const row of this.#statements.vanished.iterate())
      yield {
        key: text(row.key),
        saved: entryOf(row),
        holder:
          row.holder === null
            ? undefined
            : { key: text(row.holder), listed: row.listed === 1 },
      };
  }

  wait(key: string, entry: UnknownEntry): void {
    this.#statements.wait.run(
      key,
      fingerprintIn(entry.saved),
      expiryIn(entry.saved),
      entry.holder ?? null,
    );
  }

  // Keeps what the diff changed since its last state, makes those edits the
  // snapshot, and commits. The diff goes on with the keys and groups it
  // listed, in a new transaction.
  flush(): GroupedSnapshotChanges {
    this.#apply();
    this.#database.exec('BEGIN');
    return this.#changes();
  }

  // Keeps what the diff changed since its last state, makes its edits the
  // snapshot, and commits.
  finish(continues: boolean): GroupedSnapshotChanges {
    this.#database.exec(`
      ${
        continues
          ? `INSERT INTO listed_put_changes
               SELECT group_key FROM listed l
               WHERE NOT EXISTS (
                 SELECT 1 FROM saved_listed s WHERE s.group_key = l.group_key
               );
             INSERT INTO saved_listed SELECT group_key FROM listed_put_changes;`
          : `INSERT INTO listed_remove_changes SELECT group_key FROM saved_listed;
             DELETE FROM saved_listed;`
      }
      DELETE FROM seen;
      DELETE FROM listed;
    `);
    this.#apply();
    return this.#changes();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    if (this.#database.isOpen) this.#database.close();
  }

  // Keeps what the edits since the last state change in the snapshot, makes
  // them the snapshot, and commits. A group that the diff put as the
  // snapshot saved it, such as a group with no fingerprint whose records did
  // not change, is no change. Then the keys of each group it put or dropped
  // and of each unknown key leave, and the new ones come in.
  #apply(): void {
    this.#states++;
    this.#database.exec(`
      DELETE FROM group_put_changes;
      DELETE FROM group_remove_changes;
      DELETE FROM unknown_put_changes;
      DELETE FROM unknown_remove_changes;
      DELETE FROM put WHERE EXISTS (
        SELECT 1 FROM saved_groups g
        WHERE g.group_key = put.group_key AND g.fingerprint IS put.fingerprint
      ) AND NOT EXISTS (
        SELECT key, fingerprint, expires_by FROM put_entries WHERE group_key = put.group_key
        EXCEPT
        SELECT key, fingerprint, expires_by FROM saved_entries WHERE group_key = put.group_key
      ) AND NOT EXISTS (
        SELECT key, fingerprint, expires_by FROM saved_entries WHERE group_key = put.group_key
        EXCEPT
        SELECT key, fingerprint, expires_by FROM put_entries WHERE group_key = put.group_key
      );
      DELETE FROM put_entries
        WHERE NOT EXISTS (SELECT 1 FROM put p WHERE p.group_key = put_entries.group_key);
      INSERT INTO group_put_changes SELECT group_key FROM put;
      INSERT INTO group_remove_changes SELECT group_key FROM dropped;
      INSERT INTO unknown_put_changes
        SELECT w.key, w.fingerprint, w.expires_by, w.holder FROM waiting w
        LEFT JOIN saved_entries e ON e.key = w.key AND e.group_key IS NULL
        WHERE e.key IS NULL
          OR e.fingerprint IS NOT w.fingerprint
          OR e.expires_by IS NOT w.expires_by
          OR e.holder IS NOT w.holder;
      INSERT INTO unknown_remove_changes
        SELECT e.key FROM saved_entries e
        WHERE e.group_key IS NULL
          AND NOT EXISTS (SELECT 1 FROM waiting w WHERE w.key = e.key);
      DELETE FROM saved_entries WHERE group_key IN (
        SELECT group_key FROM put UNION ALL SELECT group_key FROM dropped
      );
      DELETE FROM saved_entries WHERE group_key IS NULL;
      INSERT INTO saved_entries (key, fingerprint, expires_by, group_key, holder)
        SELECT key, fingerprint, expires_by, group_key, NULL FROM put_entries;
      INSERT INTO saved_entries (key, fingerprint, expires_by, group_key, holder)
        SELECT key, fingerprint, expires_by, NULL, holder FROM waiting;
      DELETE FROM saved_groups WHERE group_key IN (SELECT group_key FROM dropped);
      INSERT OR REPLACE INTO saved_groups SELECT group_key, fingerprint FROM put;
      DELETE FROM put;
      DELETE FROM put_entries;
      DELETE FROM dropped;
      DELETE FROM waiting;
      COMMIT;
    `);
  }

  // The snapshot changes of the last state. A group it put is in the
  // snapshot as the state put it until the next state.
  #changes(): GroupedSnapshotChanges {
    const statements = this.#statements;
    const rows = this.#rows.bind(this);
    return {
      groups: {
        put: rows(statements.groupPutChanges, (row): [string, SavedGroup] => {
          const key = text(row.group_key);
          const records = statements.records
            .all(key)
            .map((record) => [text(record.key), entryOf(record)] as const);
          return [
            key,
            {
              fingerprint: nullableText(row.fingerprint),
              snapshot: sorted(new Map(records)),
            },
          ];
        }),
        remove: rows(statements.groupRemoveChanges, (row) =>
          text(row.group_key),
        ),
      },
      unknown: {
        put: rows(
          statements.unknownPutChanges,
          (row): [string, UnknownEntry] => {
            const saved = entryOf(row);
            return [
              text(row.key),
              row.holder === null
                ? { saved }
                : { saved, holder: text(row.holder) },
            ];
          },
        ),
        remove: rows(statements.unknownRemoveChanges, (row) => text(row.key)),
      },
      listed: {
        put: rows(statements.listedPutChanges, (row) => [
          text(row.group_key),
          true,
        ]),
        remove: rows(statements.listedRemoveChanges, (row) =>
          text(row.group_key),
        ),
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
  readonly fillGroup: StatementSync;
  readonly saveFilledGroups: StatementSync;
  readonly saveFilledEntries: StatementSync;
  readonly filledGroupTwice: StatementSync;
  readonly filledEntryTwice: StatementSync;
  readonly fillEntry: StatementSync;
  readonly fillListed: StatementSync;
  readonly orphan: StatementSync;
  readonly list: StatementSync;
  readonly group: StatementSync;
  readonly records: StatementSync;
  readonly saved: StatementSync;
  readonly see: StatementSync;
  readonly put: StatementSync;
  readonly putEntry: StatementSync;
  readonly drop: StatementSync;
  readonly unread: StatementSync;
  readonly movedFrom: StatementSync;
  readonly rest: StatementSync;
  readonly vanished: StatementSync;
  readonly wait: StatementSync;
  readonly groupPutChanges: StatementSync;
  readonly groupRemoveChanges: StatementSync;
  readonly unknownPutChanges: StatementSync;
  readonly unknownRemoveChanges: StatementSync;
  readonly listedPutChanges: StatementSync;
  readonly listedRemoveChanges: StatementSync;

  constructor(database: DatabaseSync) {
    this.fillGroup = database.prepare(
      'INSERT INTO filled_groups (group_key, fingerprint) VALUES (?, ?)',
    );
    this.fillEntry = database.prepare(`
      INSERT INTO filled_entries (key, fingerprint, expires_by, group_key, holder)
      VALUES (?, ?, ?, ?, ?)
    `);
    this.saveFilledGroups = database.prepare(
      'INSERT INTO saved_groups SELECT group_key, fingerprint FROM filled_groups ORDER BY group_key',
    );
    this.saveFilledEntries = database.prepare(`
      INSERT INTO saved_entries (key, fingerprint, expires_by, group_key, holder)
      SELECT key, fingerprint, expires_by, group_key, holder FROM filled_entries ORDER BY key
    `);
    // A group that a fill gave twice, or that an earlier fill gave.
    this.filledGroupTwice = database.prepare(`
      SELECT group_key FROM (
        SELECT group_key FROM filled_groups UNION ALL SELECT group_key FROM saved_groups
      )
      GROUP BY group_key HAVING count(*) > 1 ORDER BY group_key LIMIT 1
    `);
    // The last entry, in the store's order, of a key that a fill gave twice
    // or that an earlier fill gave.
    this.filledEntryTwice = database.prepare(`
      SELECT f.key, f.group_key FROM filled_entries f
      WHERE f.key = (
        SELECT key FROM (SELECT key FROM filled_entries UNION ALL SELECT key FROM saved_entries)
        GROUP BY key HAVING count(*) > 1 ORDER BY key LIMIT 1
      )
      ORDER BY f.rowid DESC LIMIT 1
    `);
    this.fillListed = database.prepare(
      'INSERT INTO filled_listed (group_key) VALUES (?)',
    );
    this.orphan = database.prepare(`
      SELECT e.key FROM saved_entries e
      WHERE e.holder IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM saved_groups g WHERE g.group_key = e.holder)
      LIMIT 1
    `);
    this.list = database.prepare(
      'INSERT INTO listed (group_key, failed) VALUES (?, ?) ON CONFLICT DO NOTHING',
    );
    this.group = database.prepare(
      'SELECT fingerprint FROM saved_groups WHERE group_key = ?',
    );
    this.records = database.prepare(
      'SELECT key, fingerprint, expires_by FROM saved_entries WHERE group_key = ? ORDER BY key',
    );
    this.saved = database.prepare(
      'SELECT fingerprint, expires_by FROM saved_entries WHERE key = ?',
    );
    this.see = database.prepare(
      'INSERT INTO seen (key) VALUES (?) ON CONFLICT DO NOTHING',
    );
    this.put = database.prepare(
      'INSERT INTO put (group_key, fingerprint) VALUES (?, ?)',
    );
    this.putEntry = database.prepare(
      'INSERT INTO put_entries (key, fingerprint, expires_by, group_key) VALUES (?, ?, ?, ?)',
    );
    this.drop = database.prepare('INSERT INTO dropped (group_key) VALUES (?)');
    // The groups this diff did not read: not listed, or failed.
    this.unread = database.prepare(`
      SELECT g.group_key,
        EXISTS (SELECT 1 FROM saved_listed s WHERE s.group_key = g.group_key) AS listed,
        coalesce((SELECT l.failed FROM listed l WHERE l.group_key = g.group_key), 0) AS failed
      FROM saved_groups g
      WHERE NOT EXISTS (
        SELECT 1 FROM listed l WHERE l.group_key = g.group_key AND l.failed = 0
      )
      ORDER BY g.group_key
    `);
    // The groups this diff did not read, put or drop, that held a key it saw.
    this.movedFrom = database.prepare(`
      SELECT DISTINCT e.group_key, g.fingerprint
      FROM seen s
      JOIN saved_entries e ON e.key = s.key
      JOIN saved_groups g ON g.group_key = e.group_key
      WHERE NOT EXISTS (
          SELECT 1 FROM listed l WHERE l.group_key = e.group_key AND l.failed = 0
        )
        AND NOT EXISTS (SELECT 1 FROM put p WHERE p.group_key = e.group_key)
        AND NOT EXISTS (SELECT 1 FROM dropped d WHERE d.group_key = e.group_key)
      ORDER BY e.group_key
    `);
    this.rest = database.prepare(`
      SELECT e.key, e.fingerprint, e.expires_by FROM saved_entries e
      WHERE e.group_key = ?
        AND NOT EXISTS (SELECT 1 FROM seen s WHERE s.key = e.key)
      ORDER BY e.key
    `);
    // The keys that this diff did not see and that no group of the new
    // snapshot holds: a key in no group, a key of a dropped group, and a key
    // that a put group does not have any more. The holder of a key is its
    // group, or the holder of a key in no group.
    this.vanished = database.prepare(`
      SELECT e.key, e.fingerprint, e.expires_by,
        coalesce(e.group_key, e.holder) AS holder,
        (EXISTS (SELECT 1 FROM saved_listed s WHERE s.group_key = coalesce(e.group_key, e.holder))
          OR EXISTS (SELECT 1 FROM listed l WHERE l.group_key = coalesce(e.group_key, e.holder))) AS listed
      FROM saved_entries e
      WHERE NOT EXISTS (SELECT 1 FROM seen s WHERE s.key = e.key)
        AND (
          e.group_key IS NULL
          OR EXISTS (SELECT 1 FROM dropped d WHERE d.group_key = e.group_key)
          OR (
            EXISTS (SELECT 1 FROM put p WHERE p.group_key = e.group_key)
            AND NOT EXISTS (SELECT 1 FROM put_entries n WHERE n.key = e.key)
          )
        )
      ORDER BY e.key
    `);
    this.wait = database.prepare(
      'INSERT INTO waiting (key, fingerprint, expires_by, holder) VALUES (?, ?, ?, ?)',
    );
    this.groupPutChanges = database.prepare(`
      SELECT c.group_key, g.fingerprint FROM group_put_changes c
      JOIN saved_groups g ON g.group_key = c.group_key
      ORDER BY c.group_key
    `);
    this.groupRemoveChanges = database.prepare(
      'SELECT group_key FROM group_remove_changes ORDER BY group_key',
    );
    this.unknownPutChanges = database.prepare(
      'SELECT key, fingerprint, expires_by, holder FROM unknown_put_changes ORDER BY key',
    );
    this.unknownRemoveChanges = database.prepare(
      'SELECT key FROM unknown_remove_changes ORDER BY key',
    );
    this.listedPutChanges = database.prepare(
      'SELECT group_key FROM listed_put_changes ORDER BY group_key',
    );
    this.listedRemoveChanges = database.prepare(
      'SELECT group_key FROM listed_remove_changes ORDER BY group_key',
    );
  }
}

function entryOf(row: Row): SavedEntry {
  return savedEntryOf(text(row.fingerprint), nullableText(row.expires_by));
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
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
