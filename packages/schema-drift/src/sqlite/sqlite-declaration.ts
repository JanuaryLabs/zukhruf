import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { quoteIdentifier } from '@zukhruf/sql/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { transaction } from '@zukhruf/sqlite-transaction';

import type {
  DriftReport,
  DriftedObject,
  Leftover,
  ObjectKind,
  RemovedTable,
  Rows,
} from '../drift.ts';
import { declarationName, refuseOthers } from '../ownership.ts';
import { SchemaDriftError } from '../schema-drift-error.ts';

type SchemaObject = {
  readonly type: string;
  readonly name: string;
  readonly sql: string;
};

// A declaration owns objects of the main database. SQLite looks a name with no
// schema up in temp first, so a TEMP object of the host would take its place
// (https://sqlite.org/lang_naming.html).
const SCHEMA = 'main';

// The ledger of each database file, by the name it has on Postgres and SQL
// Server. NOCASE matches SQLite's rule that names differ only beyond ASCII
// case; kind is in the key because a trigger can have the name of a table.
const LEDGER = 'zukhruf_schema_drift';
const LEDGER_TABLE = `CREATE TABLE ${LEDGER} (name TEXT NOT NULL COLLATE NOCASE, kind TEXT NOT NULL, owner TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ')), PRIMARY KEY (kind, name)) STRICT, WITHOUT ROWID`;

// A ledger row of the name that the declaration no longer names, and the
// object that the database stores for it, with the table of an index or a
// trigger. An object that another declaration owns is not the row's.
type Removed = {
  readonly kind: string;
  readonly name: string;
  readonly found:
    { readonly object: SchemaObject; readonly table: string } | undefined;
};

// A declared object and the stored object of the same name in its namespace,
// whose tokens differ.
type Stale = { readonly object: SchemaObject; readonly found: SchemaObject };

// How the copy of a stale table writes its rows. OR ABORT wins over each ON
// CONFLICT clause of the declared table, so REPLACE and IGNORE remove no kept
// row. A copy in a transaction of the caller leaves the clause in force.
type Insert = 'INSERT' | 'INSERT OR ABORT';

// What a ledger row says of the object that it names.
type LedgerRow = { readonly kind: string; readonly owner: string };

// The tables, indexes, views and triggers a caller owns in a SQLite database,
// by the CREATE statements that make them, one statement for each object.
// SQLite keeps the text of each CREATE in sqlite_schema. A declaration makes
// its objects once in the dev database, so the declared text and
// the stored text both come from SQLite, and they compare by their tokens. The
// other rows that a statement adds to sqlite_schema (shadow tables,
// sqlite_sequence) are owned objects: SQLite makes and drops them with the
// declared object (ADR 0004).
export class SqliteDeclaration {
  // The statements as the caller gave them, in order, frozen, so a package can
  // compose another package's declaration into its own.
  readonly statements: readonly string[];
  readonly #name: string;
  readonly #objects: readonly SchemaObject[];
  readonly #devDatabase: () => DatabaseSync;

  // name owns each object of the declaration: the package gives it,
  // '<npm package>/<declaration>', the same on every host (ADR 0002).
  // devDatabase opens the empty database in memory. SQLite keeps modules,
  // functions and collations on the connection, so the connection that makes
  // the objects must have those that the statements use (ADR 0005). apply can
  // open it again. The declaration closes it each time.
  constructor(
    statements: readonly string[],
    options: {
      readonly name: string;
      readonly devDatabase?: () => DatabaseSync;
    },
  ) {
    this.#name = declarationName(options);
    this.#devDatabase = options.devDatabase ?? (() => open(':memory:'));
    using blank = this.#devDatabase();
    empty(blank);
    this.statements = Object.freeze([...statements]);
    this.#objects = this.statements.map((statement) =>
      declare(blank, statement),
    );
  }

  // The drift of the declaration, and each declared object that the database
  // does not store as declared, in the order of the declaration (ADR 0008).
  drift(database: DatabaseSync): DriftReport {
    const objects = this.#objects.flatMap((object): DriftedObject[] => {
      const found = stored(database, object);
      if (found === undefined)
        return [{ name: object.name, kind: kind(object), drift: 'missing' }];
      if (same(object, found)) return [];
      return [{ name: object.name, kind: kind(object), drift: 'stale' }];
    });
    const leftovers = this.#removed(database)
      .flatMap(({ found }): Leftover[] =>
        found === undefined
          ? []
          : [{ name: found.object.name, kind: kind(found.object) }],
      )
      .toSorted(
        (left, right) =>
          order(left.kind, right.kind) || order(left.name, right.name),
      );
    if (objects.length === 0) return { drift: 'fits', objects, leftovers };
    const none =
      objects.length === this.#objects.length &&
      objects.every(({ drift }) => drift === 'missing');
    return { drift: none ? 'missing' : 'stale', objects, leftovers };
  }

  // A package calls check when it opens, and runs no DDL (ADR 0007).
  check(database: DatabaseSync): void {
    const { drift, objects } = this.drift(database);
    if (drift !== 'fits') throw new SchemaDriftError(objects);
  }

  // Creates the objects the database does not store. When any stored object
  // differs from its declaration, rows 'replace' replaces every object of the
  // declaration, with its rows: a table can refer to another, and SQLite drops
  // a table only after nothing refers to its rows. Rows 'keep' makes each stale
  // object again, and moves the rows of a stale table into the new one (ADR
  // 0003). Works inside the caller's transaction, or in a write of its own.
  // Each index and trigger on a declared table that the declaration does not
  // name is dropped, with each rows option, as sqlpackage, Atlas and Prisma
  // drop them (ADR 0002); an object on any other table stays. The host gives
  // rows each time it applies, because it knows whether its rows can be made
  // again (ADR 0007).
  apply(database: DatabaseSync, options: { readonly rows: Rows }): void {
    const { rows } = options;
    // A JavaScript caller can give any value.
    const given: unknown = rows;
    if (given !== 'replace' && given !== 'keep')
      throw new TypeError(
        `apply needs rows: 'replace' or 'keep'. It has no default. It got ${String(given)}.`,
      );
    if (
      this.drift(database).drift === 'fits' &&
      this.#undeclared(database).length === 0 &&
      this.#claimed(database) &&
      this.#removed(database).length === 0
    )
      return;
    // SQLite ignores PRAGMA foreign_keys in a transaction. With foreign keys
    // on, the rename of a referenced table changes the references to the old
    // table, and its drop then deletes the rows that refer to it.
    const unchecked =
      rows === 'keep' && this.#keepNeedsForeignKeysOff(database);
    const owns = !database.isTransaction;
    if (unchecked && !owns)
      throw new Error(
        'Keeping the rows of a table that other tables reference needs foreign keys off, which SQLite cannot change inside a transaction. Call apply outside a transaction, or turn foreign keys off before it.',
      );
    const change = (accept: () => void): void =>
      transaction(
        database,
        () => {
          const owners = this.#owners(database);
          refuseOthers(
            this.#name,
            this.#objects.map((object, index) => ({
              qualified: object.name,
              kind: owners?.[index]?.kind ?? kind(object),
              owner: owners?.[index]?.owner ?? null,
            })),
          );
          // After the owners: its advice, rows 'replace', does not help with an
          // object of another declaration.
          if (rows === 'keep')
            for (const { object, found } of this.#stale(database))
              if (virtual(object) || virtual(found))
                throw new Error(
                  `The virtual table ${object.name} cannot keep its rows: declare it in its own declaration, and apply that one with rows: 'replace'.`,
                );
          // Each object that the name owns and no longer names goes (ADR
          // 0002). With rows 'keep', a table with rows refuses first, as
          // Prisma and sqlpackage refuse a drop that loses data. A table whose
          // name the declaration gives to a view or an index is dropped too.
          const removed = this.#removed(database);
          if (rows === 'keep') {
            const dropped = [
              ...removed.flatMap(({ found }) =>
                found === undefined ? [] : [found.object],
              ),
              ...this.#stale(database).flatMap(({ object, found }) =>
                object.type === 'table' ? [] : [found],
              ),
            ];
            const full = dropped.flatMap(({ type, name }): RemovedTable[] => {
              if (type !== 'table') return [];
              const count = Number(
                database
                  .prepare(`SELECT count(*) AS n FROM ${qualified(name)}`)
                  .get()?.n,
              );
              return count === 0
                ? []
                : [
                    {
                      name,
                      kind: 'table',
                      drift: 'removed',
                      rows: count,
                    },
                  ];
            });
            if (full.length > 0) throw new SchemaDriftError(full);
          }
          const views = compiled(database);
          const triggered = writable(database);
          const goneTables = removed.flatMap(({ found }) =>
            found?.object.type === 'table' ? [found.object] : [],
          );
          const gone = new Set(
            goneTables.map(({ name }) => name.toLowerCase()),
          );
          // A trigger, a view or an index goes before the declared objects
          // change; one on a removed table goes with its table.
          for (const type of ['trigger', 'view', 'index'])
            for (const { found } of removed)
              if (
                found?.object.type === type &&
                !gone.has(found.table.toLowerCase())
              ) {
                drop(database, found.object);
                if (type === 'view') views.delete(found.object.name);
              }
          for (const object of this.#undeclared(database))
            drop(database, object);
          const stale = this.#stale(database);
          // A view that the declaration makes an index leaves the checks of the
          // views: SQLite can read no index, so it would count as broken.
          for (const { object, found } of stale)
            if (found.type === 'view' && object.type !== 'view')
              views.delete(found.name);
          if (rows === 'keep') {
            const rebuilt = this.#keep(
              database,
              stale,
              owns ? 'INSERT OR ABORT' : 'INSERT',
            );
            this.#create(database);
            verify(database, rebuilt, views);
          } else {
            if (stale.length > 0)
              for (const object of this.#objects.toReversed()) {
                const found = stored(database, object);
                if (found !== undefined) drop(database, found);
              }
            this.#create(database);
          }
          // A removed table goes after the declared tables change, so a
          // rebuilt table no longer refers to it (#7156). SQLite would delete
          // the rows that refer to it, or fail, so a table that stays and
          // still refers to it refuses the apply.
          for (const table of goneTables) {
            const referrer = database
              .prepare(
                `SELECT "s"."name" FROM sqlite_schema AS "s", pragma_foreign_key_list("s"."name", '${SCHEMA}') AS "f" WHERE "s"."type" = 'table' AND lower("f"."table") = lower(?)`,
              )
              .all(table.name)
              .map(({ name }) => String(name))
              .find((name) => !gone.has(name.toLowerCase()));
            if (referrer !== undefined)
              throw new Error(
                `${referrer} references ${table.name}, which the declaration no longer names.`,
              );
          }
          for (const table of dependentsFirst(database, goneTables))
            drop(database, table);
          // SQLite drops a table that a view reads, so a view that compiled
          // before and does not now fails the apply.
          if (goneTables.length > 0)
            for (const view of views)
              try {
                database.prepare(`SELECT * FROM ${qualified(view)} WHERE 0`);
              } catch (error) {
                throw new Error(
                  `The removal of ${goneTables.map(({ name }) => name).join(', ')} breaks the view ${view}.`,
                  { cause: error },
                );
              }
          for (const table of triggers(database))
            if (triggered.has(table)) write(database, table);
          this.#record(database);
          accept();
        },
        { mode: 'immediate' },
      );
    if (unchecked) {
      withoutForeignKeys(database, () => change(() => undefined));
      return;
    }
    try {
      change(() => undefined);
    } catch (error) {
      // With foreign keys on, SQLite also refuses a rebuild whose key the same
      // apply makes after the copy. A second try tells whether that is the
      // reason: with foreign keys off, and it commits only when SQLite then
      // takes each write to the new schema with foreign keys on (ADR 0003).
      if (
        !owns ||
        rows !== 'keep' ||
        !foreignKeysOn(database) ||
        !refused(error)
      )
        throw error;
      withoutForeignKeys(database, () =>
        change(() => this.#tryWrites(database, error)),
      );
    }
  }

  // Compiles the writes of each table that the database stores, with foreign
  // keys on. SQLite then looks for each parent table and its key, compiles the
  // triggers and the actions of the foreign keys, and gives an error for what
  // is not there (https://sqlite.org/foreignkeys.html#fk_indexes). It cannot
  // turn foreign keys on in the transaction of apply, so the writes compile in
  // a dev database that has the stored objects and no row. They compile in the
  // database too: only it has its own functions, settings and TEMP triggers.
  // Foreign keys are off there, but a table that only the action of a foreign
  // key writes gets a write of its own, a TEMP table too, and an INSERT of the
  // defaults, which only SET DEFAULT compiles. What else only the connection
  // has, the two cannot see (ADR 0003).
  #tryWrites(database: DatabaseSync, firstTry: Error): void {
    using dev = this.#devDatabase();
    // SQLite makes a shadow table with its virtual table.
    const objects = database
      .prepare(
        `SELECT "type", "name", "sql" FROM sqlite_schema WHERE "name" NOT GLOB 'sqlite_*' AND "name" NOT IN (SELECT "name" FROM pragma_table_list WHERE "schema" = '${SCHEMA}' AND "type" = 'shadow') ORDER BY rowid`,
      )
      .all()
      .map(({ type, name, sql }) => ({
        type: String(type),
        name: String(name),
        sql: String(sql),
      }));
    // A virtual table can read a table or a view when it is made.
    for (const next of ['table', 'index', 'view', 'virtual table', 'trigger'])
      for (const object of objects)
        if (kind(object) === next)
          try {
            create(dev, object.sql);
          } catch (error) {
            throw new Error(
              `The dev database cannot make ${object.name}, so apply cannot try its writes with foreign keys on. Give a devDatabase that has the modules, functions and collations of the database. The first try failed with: ${firstTry.message}`,
              { cause: error },
            );
          }
    dev.exec('PRAGMA foreign_keys = ON');
    // The depth of triggers counts the actions, which compile only here.
    Object.assign(dev.limits, database.limits);
    for (const { name } of database
      .prepare(
        `SELECT "name" FROM pragma_table_list WHERE "schema" = 'temp' AND "type" = 'table' AND "name" NOT GLOB 'sqlite_*'`,
      )
      .all())
      write(database, String(name), 'temp');
    for (const object of objects)
      if (kind(object) === 'table') {
        write(database, object.name);
        database.prepare(
          `INSERT INTO ${qualified(object.name)} DEFAULT VALUES`,
        );
        write(dev, object.name);
      }
  }

  // The objects that the ledger says this name owns and that the declaration
  // no longer names, each with what the database stores under its name. A
  // table that becomes a view under its name is stale, not removed.
  #removed(database: DatabaseSync): Removed[] {
    if (stored(database, { type: 'table', name: LEDGER }) === undefined)
      return [];
    const declared = new Set(
      this.#objects.map(({ type, name }) => namespaced(type, name)),
    );
    return database
      .prepare(`SELECT kind, name FROM ${qualified(LEDGER)} WHERE owner = ?`)
      .all(this.#name)
      .map((row) => ({ kind: String(row.kind), name: String(row.name) }))
      .filter((row) => !declared.has(namespaced(row.kind, row.name)))
      .map((row) => {
        const found = present(database, row);
        const owned =
          found !== undefined &&
          ledgerRow(database, found.object)?.owner === this.#name;
        return { ...row, found: owned ? found : undefined };
      });
  }

  // Whether the ledger holds a row of this name for each declared object, of
  // its kind.
  #claimed(database: DatabaseSync): boolean {
    const owners = this.#owners(database);
    return (
      owners !== undefined &&
      this.#objects.every(
        (object, index) =>
          owners[index]?.owner === this.#name &&
          owners[index].kind === kind(object),
      )
    );
  }

  // The ledger row that owns the name of each declared object, in the order of
  // the declaration, or undefined when the database has no ledger. The lookup
  // in sqlite_schema predicts rather than tries: a read of a missing table
  // fails only with SQLite's generic error 1.
  #owners(database: DatabaseSync): (LedgerRow | undefined)[] | undefined {
    if (stored(database, { type: 'table', name: LEDGER }) === undefined)
      return undefined;
    return this.#objects.map((object) => ledgerRow(database, object));
  }

  // The ledger records the name that owns each declared object, as a kubectl
  // ApplySet records its members (ADR 0002). It holds no checksum: drift
  // compares the stored text with the dev database (ADR 0008). An object of a
  // version before the ledger gets the row of the first declaration that
  // names it.
  #record(database: DatabaseSync): void {
    if (stored(database, { type: 'table', name: LEDGER }) === undefined)
      create(database, LEDGER_TABLE);
    const declared = new Set(
      this.#objects.map(
        (object) => `${kind(object)} ${object.name.toLowerCase()}`,
      ),
    );
    const forget = database.prepare(
      `DELETE FROM ${qualified(LEDGER)} WHERE owner = ? AND kind = ? AND name = ?`,
    );
    for (const { kind: owned, name } of database
      .prepare(`SELECT kind, name FROM ${qualified(LEDGER)} WHERE owner = ?`)
      .all(this.#name))
      if (!declared.has(`${String(owned)} ${String(name).toLowerCase()}`))
        forget.run(this.#name, String(owned), String(name));
    const row = database.prepare(
      `INSERT INTO ${qualified(LEDGER)} (name, kind, owner) VALUES (?, ?, ?) ON CONFLICT (kind, name) DO UPDATE SET name = excluded.name, owner = excluded.owner, applied_at = excluded.applied_at`,
    );
    for (const object of this.#objects)
      row.run(object.name, kind(object), this.#name);
  }

  #keepNeedsForeignKeysOff(database: DatabaseSync): boolean {
    return (
      foreignKeysOn(database) &&
      this.#stale(database).some(
        ({ object, found }) =>
          object.type === 'table' &&
          found.type === 'table' &&
          referenced(database, found.name),
      )
    );
  }

  // The indexes and triggers on the declared tables that the declaration does
  // not name. An index that the CREATE TABLE makes for a PRIMARY KEY or a
  // UNIQUE has no SQL in sqlite_schema, so it is never one of them.
  #undeclared(database: DatabaseSync): SchemaObject[] {
    const tables = new Set(
      this.#objects
        .filter(({ type }) => type === 'table')
        .map(({ name }) => name.toLowerCase()),
    );
    const declared = new Set(
      this.#objects.map(({ type, name }) => namespaced(type, name)),
    );
    return database
      .prepare(
        `SELECT "type", "name", "sql", "tbl_name" FROM sqlite_schema WHERE "type" IN ('index', 'trigger') AND "sql" IS NOT NULL`,
      )
      .all()
      .filter(
        ({ type, name, tbl_name }) =>
          tables.has(String(tbl_name).toLowerCase()) &&
          !declared.has(namespaced(type, name)),
      )
      .map(({ type, name, sql }) => ({
        type: String(type),
        name: String(name),
        sql: String(sql),
      }));
  }

  #create(database: DatabaseSync): void {
    for (const object of this.#objects)
      if (stored(database, object) === undefined) create(database, object.sql);
  }

  #stale(database: DatabaseSync): Stale[] {
    return this.#objects.flatMap((object) => {
      const found = stored(database, object);
      return found !== undefined && !same(object, found)
        ? [{ object, found }]
        : [];
    });
  }

  // Drops each stale index, trigger and view, and each index and trigger on a
  // stale table, rebuilds each stale table, and gives the names of the rebuilt
  // tables. SQLite keeps PRAGMA
  // legacy_alter_table after a rollback, so the old value comes back in any
  // case.
  #keep(
    database: DatabaseSync,
    stale: readonly Stale[],
    insert: Insert,
  ): string[] {
    const tables = stale.filter(
      ({ object, found }) => object.type === 'table' && found.type === 'table',
    );
    // SQLite drops the triggers of a view, and the indexes and triggers of a
    // table, with it, so a later entry can be gone.
    for (const entry of stale) {
      if (tables.includes(entry)) continue;
      const found = stored(database, entry.found);
      if (found !== undefined) drop(database, found);
    }
    if (tables.length === 0) return [];
    // A rename parses the stored text of each index and trigger again, and
    // looks the name of its table up in temp first. Those on a stale table go
    // with the old table in any case, and apply makes the declared ones again.
    for (const { found } of tables)
      for (const { type, name } of database
        .prepare(
          `SELECT "type", "name" FROM sqlite_schema WHERE "type" IN ('index', 'trigger') AND "sql" IS NOT NULL AND lower("tbl_name") = lower(?)`,
        )
        .all(found.name))
        drop(database, { type: String(type), name: String(name) });
    const legacy = Number(
      database.prepare('PRAGMA legacy_alter_table').get()?.legacy_alter_table,
    );
    database.exec('PRAGMA legacy_alter_table = ON');
    try {
      for (const { object, found } of tables)
        this.#rebuild(database, object, found, insert);
    } finally {
      database.exec(`PRAGMA legacy_alter_table = ${legacy}`);
    }
    return tables.map(({ object }) => object.name);
  }

  // Renames the stored table away, makes it from its declared text, and copies
  // the columns that both have, by name. With legacy_alter_table on, the
  // rename leaves the references of other tables, views and triggers to the
  // name. A column only the declaration has gets its default, and a column
  // only the stored table has is discarded. The indexes and triggers on the
  // table are gone before it, and apply makes the declared ones again when it
  // makes the missing objects.
  #rebuild(
    database: DatabaseSync,
    object: SchemaObject,
    found: SchemaObject,
    insert: Insert,
  ): void {
    const old = `${found.name}_${randomUUID().replaceAll('-', '')}`;
    database.exec(
      `ALTER TABLE ${qualified(found.name)} RENAME TO ${quoteIdentifier(old)}`,
    );
    // The sqlite_sequence row of the table follows the rename.
    const counter = sequence(database, old);
    create(database, object.sql);
    const columns = new Set(
      names(database, object.name).map((name) => name.toLowerCase()),
    );
    const shared = names(database, old)
      .filter((name) => columns.has(name.toLowerCase()))
      .map(quoteIdentifier);
    const into = [...shared];
    const from = [...shared];
    // pragma_table_info does not list the rowid, so a copy of the columns
    // gives new rowids. The rowid goes first: when the list also has the
    // INTEGER PRIMARY KEY of the new table, SQLite takes the later value.
    const target = rowid(database, object.name);
    const source = rowid(database, old);
    if (target !== undefined && source !== undefined) {
      into.unshift(target);
      from.unshift(source);
    }
    if (into.length > 0)
      database.exec(
        `${insert} INTO ${qualified(object.name)} (${into.join(', ')}) SELECT ${from.join(', ')} FROM ${qualified(old)}`,
      );
    // AUTOINCREMENT gives no id that the table gave before, also when its row
    // is gone. sqlite_sequence keeps the largest such id. The copy gives no
    // id larger than the old counter.
    // The copy makes SQLite write a row only for a table with AUTOINCREMENT, so
    // for any other table the UPDATE can change only a leftover row that already
    // has its name. A rebuild with nothing to copy writes no row, so its ids
    // start again at 1 (ADR 0003).
    if (counter !== undefined)
      database
        .prepare(
          `UPDATE ${qualified('sqlite_sequence')} SET "seq" = ? WHERE "name" = ?`,
        )
        .run(counter, object.name);
    database.exec(`DROP TABLE ${qualified(old)}`);
  }
}

// A declared object is the first row that a statement adds, so an object
// that is already in the dev database cannot be part of the declaration.
// Atlas also refuses a dev database that is not clean.
function empty(blank: DatabaseSync): void {
  const object = blank.prepare('SELECT "name" FROM sqlite_schema').get();
  if (object !== undefined)
    throw new Error(
      `The dev database must be empty. It holds ${String(object.name)}.`,
    );
}

// Runs one element of a declaration in the blank database, and gives the
// object that the element declares: the first row that it adds to
// sqlite_schema. The other rows that it adds (the shadow tables of a virtual
// table, sqlite_sequence, the index of a UNIQUE column) belong to that object:
// SQLite makes and drops them with it (ADR 0004).
function declare(blank: DatabaseSync, element: string): SchemaObject {
  const last = Number(
    blank
      .prepare('SELECT coalesce(max(rowid), 0) AS "last" FROM sqlite_schema')
      .get()?.last,
  );
  // prepare compiles the first statement of the text and ignores the rest.
  const statement = blank.prepare(element);
  statement.run();
  if (holds(blank, element.slice(statement.sourceSQL.length)))
    throw new Error(
      `An element of a declaration holds one statement. This element holds more: ${element}`,
    );
  const made = blank
    .prepare(
      'SELECT "type", "name", "sql" FROM sqlite_schema WHERE rowid > ? ORDER BY rowid',
    )
    .get(last);
  if (made === undefined)
    throw new Error(
      `An element of a declaration makes one object. This element makes none: ${element}`,
    );
  return {
    type: String(made.type),
    name: String(made.name),
    sql: String(made.sql),
  };
}

// Whether the text holds a statement. SQLite compiles no statement from a
// text of spaces, comments and semicolons: Node then refuses the prepare, and
// Bun gives a statement that fails when it is read. An error of SQLite means
// that the text holds a statement that does not compile.
function holds(database: DatabaseSync, text: string): boolean {
  try {
    return database.prepare(text).sourceSQL !== '';
  } catch (error) {
    return (
      Error.isError(error) &&
      'code' in error &&
      error.code === 'ERR_SQLITE_ERROR'
    );
  }
}

// Whether two objects have the same tokens. A comment or a change of the
// spaces between tokens does not change the object, so it does not rebuild a
// table (Röthlisberger and Manley compare tables by normalise_sql too).
function same(object: SchemaObject, found: SchemaObject): boolean {
  return tokens(object.sql) === tokens(found.sql);
}

// The text without its comments, with one space between two tokens, and none
// next to ( ) , or ;. A string or a quoted name stays as it is, by the rules
// of the tokenizer of SQLite (tokenize.c). The text that sqlite_schema keeps
// ends at the last token of the statement, so no comment, string or name in it
// runs to the end of the text without its end.
function tokens(sql: string): string {
  const tight = new Set(['(', ')', ',', ';']);
  let text = '';
  let previous = '';
  let gap = false;
  for (const [token] of sql.matchAll(
    /[ \t\n\f\r]+|--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[\s\S]/gy,
  )) {
    if (/^(?:[ \t\n\f\r]|--|\/\*)/.test(token)) {
      gap = true;
      continue;
    }
    if (gap && text !== '' && !tight.has(previous) && !tight.has(token))
      text += ' ';
    text += token;
    previous = token;
    gap = false;
  }
  return text;
}

function virtual(object: SchemaObject): boolean {
  return /^CREATE VIRTUAL TABLE /i.test(object.sql);
}

// The type of sqlite_schema, which names a virtual table a table.
function kind(object: SchemaObject): ObjectKind {
  if (virtual(object)) return 'virtual table';
  switch (object.type) {
    case 'table':
    case 'index':
    case 'view':
    case 'trigger':
      return object.type;
    default:
      throw new Error(
        `sqlite_schema lists ${object.name} with the type ${object.type}.`,
      );
  }
}

// The name that reads the rowid of the table: none for a WITHOUT ROWID table,
// and none when columns have each of the three names of the rowid.
function rowid(database: DatabaseSync, table: string): string | undefined {
  const list = database
    .prepare(
      `SELECT "wr" FROM pragma_table_list(?) WHERE "schema" = '${SCHEMA}'`,
    )
    .get(table);
  if (Number(list?.wr) === 1) return undefined;
  const columns = new Set(
    names(database, table).map((name) => name.toLowerCase()),
  );
  return ['rowid', '_rowid_', 'oid'].find((name) => !columns.has(name));
}

// The largest id that an AUTOINCREMENT table gave, as sqlite_sequence keeps it.
function sequence(database: DatabaseSync, table: string): number | undefined {
  if (
    stored(database, { type: 'table', name: 'sqlite_sequence' }) === undefined
  )
    return undefined;
  const row = database
    .prepare(
      `SELECT "seq" FROM ${qualified('sqlite_sequence')} WHERE "name" = ?`,
    )
    .get(table);
  return row === undefined ? undefined : Number(row.seq);
}

// The name in the namespace of the type. A trigger can have the name of a
// table, a view or an index, which share one namespace
// (https://sqlite.org/lang_createtable.html). SQLite takes names that differ
// only in ASCII case for one object.
function namespaced(type: unknown, name: unknown): string {
  return `${String(type === 'trigger')} ${String(name).toLowerCase()}`;
}

// The ledger row that owns the name of the object in its namespace. It can have
// another kind than the object: a table that one declaration owns is not free
// for the view of another. The apply of a version before #10590 could leave the
// rows of two owners for one name; the one of the stored kind then owns it.
function ledgerRow(
  database: DatabaseSync,
  object: SchemaObject,
): LedgerRow | undefined {
  const rows = database
    .prepare(
      `SELECT kind, name, owner FROM ${qualified(LEDGER)} WHERE name = ?`,
    )
    .all(object.name)
    .filter(
      (row) =>
        namespaced(row.kind, row.name) === namespaced(object.type, object.name),
    )
    .map((row) => ({ kind: String(row.kind), owner: String(row.owner) }));
  const holder = kind(stored(database, object) ?? object);
  return rows.find((row) => row.kind === holder) ?? rows[0];
}

// The object that the database stores under the name, in the namespace of the
// type.
function stored(
  database: DatabaseSync,
  { type, name }: Pick<SchemaObject, 'type' | 'name'>,
): SchemaObject | undefined {
  const row = database
    .prepare(
      `SELECT "type", "name", "sql" FROM sqlite_schema WHERE lower("name") = lower(?)`,
    )
    .all(name)
    .find((row) => namespaced(row.type, row.name) === namespaced(type, name));
  return row === undefined
    ? undefined
    : { type: String(row.type), name: String(row.name), sql: String(row.sql) };
}

function qualified(name: string, schema = SCHEMA): string {
  return `${schema}.${quoteIdentifier(name)}`;
}

// The CREATE text of sqlite_schema has no schema and one space between its
// first keywords. SQLite makes an index or a trigger with no schema in temp when
// its table has the name of a TEMP table, so the name gets its schema here.
// SQLite stores the text without it.
function create(database: DatabaseSync, sql: string): void {
  database.exec(
    sql.replace(
      /^CREATE (?:UNIQUE |VIRTUAL )?(?:TABLE|INDEX|VIEW|TRIGGER) /,
      (head) => `${head}${SCHEMA}.`,
    ),
  );
}

function drop(
  database: DatabaseSync,
  object: Pick<SchemaObject, 'type' | 'name'>,
): void {
  database.exec(`DROP ${object.type.toUpperCase()} ${qualified(object.name)}`);
}

function names(
  database: DatabaseSync,
  table: string,
  schema = SCHEMA,
): string[] {
  return database
    .prepare(`SELECT "name" FROM pragma_table_info(?, ?)`)
    .all(table, schema)
    .map(({ name }) => String(name));
}

// The names of the views that SQLite can compile now.
function compiled(database: DatabaseSync): Set<string> {
  return new Set(
    database
      .prepare(`SELECT "name" FROM sqlite_schema WHERE "type" = 'view'`)
      .all()
      .map(({ name }) => String(name))
      .filter((name) => {
        try {
          database.prepare(`SELECT * FROM ${qualified(name)} WHERE 0`);
          return true;
        } catch {
          // The view was broken before apply.
          return false;
        }
      }),
  );
}

// SQLite checks the columns of a trigger or a view only when it compiles a
// statement that uses it, not at CREATE. Each statement here compiles every
// trigger on the table for its event, and runs no row: an UPDATE trigger OF a
// column compiles only when SET names that column.
function write(database: DatabaseSync, table: string, schema = SCHEMA): void {
  const columns = names(database, table, schema).map(quoteIdentifier);
  const name = qualified(table, schema);
  database.prepare(`DELETE FROM ${name} WHERE 0`);
  database.prepare(
    `INSERT INTO ${name} (${columns.join(', ')}) SELECT ${columns.join(', ')} FROM ${name} WHERE 0`,
  );
  database.prepare(
    `UPDATE ${name} SET ${columns.map((column) => `${column} = ${column}`).join(', ')} WHERE 0`,
  );
}

// The tables that have triggers.
function triggers(database: DatabaseSync): Set<string> {
  return new Set(
    database
      .prepare(
        `SELECT DISTINCT "tbl_name" FROM sqlite_schema WHERE "type" = 'trigger'`,
      )
      .all()
      .map(({ tbl_name }) => String(tbl_name)),
  );
}

// The tables with triggers whose writes SQLite can compile now. A trigger can
// read any table, so a change to one table can break the trigger of another.
// A table here whose writes do not compile after the change fails apply; a
// table whose trigger was broken before apply does not.
function writable(database: DatabaseSync): Set<string> {
  return new Set(
    [...triggers(database)].filter((table) => {
      try {
        write(database, table);
        return true;
      } catch {
        return false;
      }
    }),
  );
}

// The kept rows must not break a foreign key. The key of a parent can be a
// UNIQUE index of its own, so the check comes after apply makes the declared
// indexes, as step 10 of https://sqlite.org/lang_altertable.html does.
// Each rebuilt table must compile its writes. A view that compiled before the
// rebuilds and does not compile now fails apply; a view that was already
// broken does not.
function verify(
  database: DatabaseSync,
  tables: readonly string[],
  views: ReadonlySet<string>,
): void {
  if (tables.length > 0) {
    const broken = database.prepare(`PRAGMA ${SCHEMA}.foreign_key_check`).get();
    if (broken !== undefined)
      throw new Error(
        `The kept rows break a foreign key: row ${String(broken.rowid)} of ${String(broken.table)} refers to a row of ${String(broken.parent)} that does not exist.`,
      );
  }
  for (const table of tables) write(database, table);
  for (const view of views)
    try {
      database.prepare(`SELECT * FROM ${qualified(view)} WHERE 0`);
    } catch (error) {
      throw new Error(`The rebuild breaks the view ${view}.`, {
        cause: error,
      });
    }
}

// Whether a table, the same one too, has a foreign key to the table.
function referenced(database: DatabaseSync, table: string): boolean {
  return (
    database
      .prepare(
        `SELECT 1 FROM sqlite_schema AS "s", pragma_foreign_key_list("s"."name", '${SCHEMA}') AS "f" WHERE "s"."type" = 'table' AND lower("f"."table") = lower(?)`,
      )
      .get(table) !== undefined
  );
}

function foreignKeysOn(database: DatabaseSync): boolean {
  return (
    Number(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys) === 1
  );
}

function withoutForeignKeys(database: DatabaseSync, work: () => void): void {
  database.exec('PRAGMA foreign_keys = OFF');
  try {
    work();
  } finally {
    database.exec('PRAGMA foreign_keys = ON');
  }
}

// Whether SQLite refused a statement or a row, by the primary result code:
// SQLITE_ERROR, which it also gives for a missing parent key, or
// SQLITE_CONSTRAINT (https://sqlite.org/rescode.html). The extended code does
// not tell whether a foreign key is the reason: the drop of an old table runs
// the actions, and RESTRICT then gives SQLITE_CONSTRAINT_TRIGGER, and SET NULL
// on a NOT NULL column gives SQLITE_CONSTRAINT_NOTNULL. A busy database gives
// neither primary code, so apply does not wait for it twice.
function refused(error: unknown): error is Error {
  return (
    Error.isError(error) &&
    'errcode' in error &&
    [1, 19].includes(Number(error.errcode) % 256)
  );
}

// The object that the database stores for a ledger row, in the namespace of
// its kind.
function present(
  database: DatabaseSync,
  row: { readonly kind: string; readonly name: string },
): Removed['found'] {
  const found = database
    .prepare(
      `SELECT "type", "name", "sql", "tbl_name" FROM sqlite_schema WHERE lower("name") = lower(?) AND "sql" IS NOT NULL`,
    )
    .all(row.name)
    .find(
      ({ type, name }) =>
        namespaced(type, name) === namespaced(row.kind, row.name),
    );
  return found === undefined
    ? undefined
    : {
        object: {
          type: String(found.type),
          name: String(found.name),
          sql: String(found.sql),
        },
        table: String(found.tbl_name),
      };
}

// The tables in an order that drops a table after each other one of them that
// refers to it.
function dependentsFirst(
  database: DatabaseSync,
  tables: readonly SchemaObject[],
): SchemaObject[] {
  const left = [...tables];
  const ordered: SchemaObject[] = [];
  while (left.length > 0) {
    const index = left.findIndex(
      (table) =>
        !left.some(
          (other) =>
            other !== table &&
            database
              .prepare(
                `SELECT 1 FROM pragma_foreign_key_list(?, '${SCHEMA}') WHERE lower("table") = lower(?)`,
              )
              .get(other.name, table.name) !== undefined,
        ),
    );
    ordered.push(...left.splice(index === -1 ? 0 : index, 1));
  }
  return ordered;
}

// The order of two texts by their UTF-16 code units, the same on every host.
function order(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
