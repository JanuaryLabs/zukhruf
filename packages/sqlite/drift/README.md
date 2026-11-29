# @zukhruf/sqlite-drift

A package keeps tables, virtual tables, indexes, views and triggers in a SQLite database. A later version of the package can declare them otherwise, for example with one more column. The database still stores the objects as the earlier version made them, and the new code fails on them, for example with `no such column`. This package compares the stored objects with their declaration, and makes the database store them as declared. No person keeps a version number. This is also known as declarative schema management, and the difference that it finds is known as schema drift.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

This project is an experiment. It uses only `node:sqlite`.

```sh
npm install @zukhruf/sqlite-drift
```

```ts
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Declaration } from '@zukhruf/sqlite-drift';
import { open } from '@zukhruf/sqlite-open';

await using scratch = await mkdtempDisposable(join(tmpdir(), 'drift-'));
using database = open(join(scratch.path, 'app.sqlite'));
// An earlier version made the table without failed_at.
database.exec(`CREATE TABLE failures (directory TEXT PRIMARY KEY, error TEXT NOT NULL);
  INSERT INTO failures VALUES ('/data/notes', 'denied')`);

const failures = new Declaration(
  [
    'CREATE TABLE failures (directory TEXT PRIMARY KEY, error TEXT NOT NULL, failed_at TEXT NOT NULL)',
  ],
  { rows: 'replace' },
);
console.log(failures.drift(database));
failures.apply(database);
console.log(failures.drift(database));
console.log(database.prepare('SELECT count(*) AS rows FROM failures').get());
```

Output:

```
stale
fits
[Object: null prototype] { rows: 0 }
```

## A declaration compares the text that SQLite stores

- `new Declaration(statements, { rows, devDatabase })` makes the objects once in the dev database, and keeps the text that SQLite stores for each one. [ADR 0001](./docs/adr/0001-compare-the-text-that-sqlite-stores.md) tells why.
- The dev database is an empty database in memory. `devDatabase` is an optional function that opens it. When there is no `devDatabase`, the package opens `open(':memory:')` of `@zukhruf/sqlite-open`. See [Extensions and functions](#extensions-and-functions).
- Each string in `statements` holds one CREATE statement, and the statement makes one declared object. A closing semicolon and comments after the statement are permitted.
- A statement can also add owned objects to `sqlite_schema`: the shadow tables of a virtual table, `sqlite_sequence` for `AUTOINCREMENT`, and the index of a `UNIQUE` column. SQLite makes and drops an owned object with its declared object. `drift` and `apply` examine only the declared objects. [ADR 0004](./docs/adr/0004-a-statement-owns-the-objects-its-create-makes.md) tells why.
- `rows` is `'replace'` or `'keep'`. It tells `apply` what to do with the rows of a stale table. It has no default, so no caller loses rows because it forgot an option.
- `drift(database)` gives `missing` when the database stores none of the objects, `fits` when it stores each one as declared, and `stale` for all other cases. It only reads, so it also works on a database opened read-only.
- Each change to a token after the name of the object is drift: a column, a type, a CHECK, STRICT, the query of a view, a string, and a quoted name, also a space in it. SQLite stores that text as the statement has it, and `drift` compares its tokens, by the rules of the tokenizer of SQLite. A comment, and a change of the spaces and line breaks between two tokens, is not drift. Thus a comment that changes, or that wraps to more lines, does not rebuild a table. SQLite writes the text before the name again: it stores `create   table   a (x INT)` as `CREATE TABLE a (x INT)`. Thus a change of case before the name is not drift. A change of quotes is drift: `a`, `"a"` and `[a]` are different tokens. [ADR 0001](./docs/adr/0001-compare-the-text-that-sqlite-stores.md) tells why.
- A change of meaning with no change of text is not drift. When the meaning of a column changes, change its name too.
- SQLite takes names that are different only in ASCII case as one name.

## Apply makes the database store the declaration

- `apply(database)` does nothing when the drift is `fits`.
- When no stored object is stale, `apply` makes each missing object, and the other objects keep their rows.
- With `rows: 'replace'`, when one stored object is stale, `apply` replaces every object of the declaration, and their rows are gone. [ADR 0002](./docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md) tells why.
- With `rows: 'keep'`, `apply` rebuilds each stale table and keeps its rows. See [Keep the rows](#keep-the-rows).
- `apply` does not drop an object that the declaration does not name.
- A trigger can read a table that is not its own table. SQLite does not examine the body of a trigger at `CREATE`, so a change to one table can break a trigger on another table. Before the change, `apply` records which tables with triggers compile a `DELETE`, an `INSERT` and an `UPDATE`. It finds these tables in `sqlite_schema`, also the tables that the declaration does not name. After the change, it compiles these statements again, and runs no row. When a table compiled them before and does not compile them now, `apply` fails with the error of SQLite. This check is the same with `rows: 'replace'` and `rows: 'keep'`. A trigger that did not compile before does not make `apply` fail.
- In a transaction of the caller, `apply` works in a savepoint, and a rollback of the caller removes its changes. With no transaction, `apply` writes in its own `BEGIN IMMEDIATE` transaction. [`@zukhruf/sqlite-transaction`](../transaction) does this work, so when SQLite ends the transaction itself, `apply` throws the original error.

## Keep the rows

With `rows: 'keep'`, `apply` keeps the rows of each stale table. It replaces a stale index, trigger or view, because these have no rows. It rebuilds each stale table, in the order of the declaration:

1. It renames the stored table to a temporary name, with `PRAGMA legacy_alter_table` on. Thus the references of other tables, views and triggers stay on the name of the table.
2. It makes the table from its declared text, so SQLite stores the declared text.
3. It copies the columns that both tables have, by name. SQLite takes names that are different only in ASCII case as one name. When both tables have a rowid, it also copies the rowid of each row. A copied `INTEGER PRIMARY KEY` column keeps its own values. When the declared table has `AUTOINCREMENT`, it keeps the largest id that the old table gave, so the id of a deleted row is not given again.
4. It drops the old table, and makes again the indexes and triggers on the table that the declaration does not name.
5. It runs `PRAGMA foreign_key_check`. When a kept row breaks a foreign key, `apply` fails.
6. After it makes the missing objects, it compiles a `DELETE`, an `INSERT` and an `UPDATE` of each rebuilt table, and runs no row. SQLite does not examine the body of a trigger at `CREATE`. It examines the body when it compiles a statement that fires the trigger. When a trigger on the table names a dropped column, `apply` fails with the error of SQLite. The check of the triggers on other tables comes after this step. See [Apply makes the database store the declaration](#apply-makes-the-database-store-the-declaration).
7. It compiles each view. Before the rebuilds, it records which views compile. When a view compiled before and does not compile now, `apply` fails. A view that did not compile before does not make `apply` fail.

[ADR 0003](./docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md) tells why.

```ts
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Declaration } from '@zukhruf/sqlite-drift';
import { open } from '@zukhruf/sqlite-open';

await using scratch = await mkdtempDisposable(join(tmpdir(), 'drift-'));
using database = open(join(scratch.path, 'app.sqlite'));
// An earlier version made runs without status. Cases refer to runs.
database.exec(`CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE cases (run INTEGER NOT NULL REFERENCES runs (id) ON DELETE CASCADE);
  INSERT INTO runs VALUES (1, 'nightly');
  INSERT INTO cases VALUES (1)`);

const runs = new Declaration(
  [
    "CREATE TABLE runs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'done')",
  ],
  { rows: 'keep' },
);
console.log(runs.drift(database));
runs.apply(database);
console.log(runs.drift(database));
console.log(database.prepare('SELECT * FROM runs').all());
console.log(database.prepare('SELECT count(*) AS cases FROM cases').get());
```

Output:

```
stale
fits
[ [Object: null prototype] { id: 1, name: 'nightly', status: 'done' } ]
[Object: null prototype] { cases: 1 }
```

- A column that only the declaration has gets its default.
- A column that only the stored table has is discarded, with its values.
- `apply` does not find a renamed column. A new name reads as one column dropped and one column added, so the values of the old column are discarded. To keep them, copy them yourself before `apply`.
- `apply` does not fill values and does not remove rows. When a stored row does not fit the declaration (NOT NULL, CHECK, a foreign key, STRICT), `apply` fails with the error of SQLite, and the table and its rows stay as they were. To keep such rows, change them with your own SQL before `apply`.
- When foreign keys are on and a table refers to a stale table (also the stale table to itself), `apply` must turn foreign keys off. SQLite ignores `PRAGMA foreign_keys` in a transaction. Thus `apply` turns foreign keys off before its own transaction, and on again after it. In a transaction of the caller, `apply` fails before it changes the database. Call `apply` outside a transaction, or turn foreign keys off before it.
- When no table refers to the stale table, `apply` also works in a transaction of the caller, with foreign keys on.
- After a rebuild, `PRAGMA legacy_alter_table` has its old value again, also when `apply` fails.
- `apply` does not rebuild a virtual table. A module keeps the data of a virtual table in its own way, and a copy of the rows can break it. For example, an external-content FTS5 index can then find the wrong rows. When a virtual table is stale, `apply` fails before it changes the database. Give the virtual table its own declaration with `rows: 'replace'`, and fill it again after `apply`.

## Extensions and functions

SQLite keeps virtual-table modules, functions of the application and collations on the connection, not in the database file. Thus a statement that uses one runs only in a connection that has it. The default dev database has only what SQLite has by default. A statement that uses more fails in `new Declaration`, for example with `no such module: vec0`. Give `devDatabase`, and open the dev database as you open the target database: load the same extensions, and register the same functions. The example loads the `vec0` module of the sqlite-vec extension. [ADR 0005](./docs/adr/0005-the-caller-can-give-the-dev-database.md) tells why.

```ts
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import * as sqliteVec from 'sqlite-vec';

import { Declaration } from '@zukhruf/sqlite-drift';
import { open } from '@zukhruf/sqlite-open';

function openWithVectors(path: string): DatabaseSync {
  const database = open(path, { allowExtension: true });
  database.loadExtension(sqliteVec.getLoadablePath());
  return database;
}

await using scratch = await mkdtempDisposable(join(tmpdir(), 'drift-'));
using database = openWithVectors(join(scratch.path, 'app.sqlite'));

const vectors = new Declaration(
  ['CREATE VIRTUAL TABLE vectors USING vec0(embedding float[4])'],
  { rows: 'replace', devDatabase: () => openWithVectors(':memory:') },
);
console.log(vectors.drift(database));
vectors.apply(database);
console.log(vectors.drift(database));
```

Output:

```
missing
fits
```

- The dev database must be empty when the declaration starts. When it has an object, `new Declaration` fails.
- `new Declaration` closes the dev database, also when it fails. Do not use the connection after you give it.
- The target database must load the same modules. When it does not, `apply` fails with the error of SQLite, for example `no such module: vec0`. `drift` reads only `sqlite_schema`, so it still gives the drift.

## Write a declaration

- List a table before the tables that refer to it.
- A declaration must stand alone in the dev database. Do not declare a trigger or an index on a table that the declaration does not name. When a statement uses a function, a module or a collation, the dev database must have it too.
- With `rows: 'replace'`, give each table its own declaration when it must keep its rows while another table changes.

## Errors

| Error                                                                               | When                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The error of SQLite                                                                 | `new Declaration` fails when a statement does not run in the dev database.                                                                                                                                                                               |
| `The dev database must be empty. …`                                                 | `new Declaration` fails when the dev database has an object.                                                                                                                                                                                             |
| `no such module: …`, `no such function: …`                                          | `new Declaration`, or `apply` on the target database, when that connection does not have a module or a function that a statement uses.                                                                                                                   |
| `An element of a declaration holds one statement. …`                                | `new Declaration` fails when one string holds two statements.                                                                                                                                                                                            |
| `An element of a declaration makes one object. …`                                   | `new Declaration` fails when a statement makes no object, for example `CREATE TABLE IF NOT EXISTS` of a declared table, a `TEMP` table, or an `INSERT`.                                                                                                  |
| `The virtual table … cannot keep its rows: …`                                       | `rows: 'keep'`, and a virtual table is stale. Nothing changes.                                                                                                                                                                                           |
| `database is locked`                                                                | `apply` with no transaction waits for the busy timeout of the connection, then fails.                                                                                                                                                                    |
| The error of a statement                                                            | `apply` fails, and the database stays as it was.                                                                                                                                                                                                         |
| `Keeping the rows of a table that other tables reference needs foreign keys off, …` | `rows: 'keep'`, in a transaction of the caller, with foreign keys on, and another table refers to a stale table. Nothing changes.                                                                                                                        |
| The error of SQLite, for example `NOT NULL constraint failed: runs.name`            | `rows: 'keep'`, and a stored row does not fit the declared table. The table and its rows stay as they were.                                                                                                                                              |
| `The kept rows break a foreign key: …`                                              | `rows: 'keep'`, and `PRAGMA foreign_key_check` finds a kept row that refers to no row. The database stays as it was.                                                                                                                                     |
| The error of SQLite, for example `no such column: old.note`                         | `rows: 'keep'`, and a trigger on a rebuilt table names a column that the declaration does not have. Or, with each `rows` option, a trigger on another table compiled before `apply` and does not compile after the change. The database stays as it was. |
| `The rebuild breaks the view …`                                                     | `rows: 'keep'`, and a view compiled before the rebuild and does not compile after it. The `cause` has the error of SQLite. The database stays as it was.                                                                                                 |

## Who uses it

| Consumer                                                                                | How                                                                                                                                                                                                                                                                                                                                                                     | Record                                                                                                                                                      |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@zukhruf/sqlite-queue`                                                                 | `queueSchema.apply(database)` in `start()`, with `rows: 'keep'`, so a queue file of an earlier release keeps its jobs. It replaced `CREATE ... IF NOT EXISTS`, which skipped an object that a file stored in an older shape (18955e2c).                                                                                                                                 | its [ADR 0004](../queue/docs/adr/0004-the-schema-is-a-declaration-and-keeps-the-jobs.md)                                                                    |
| `@zukhruf/sqlite-notify`                                                                | `notifySchema.apply(database)` when it sets up the tables of a file, with `rows: 'keep'` (`src/tables.ts`).                                                                                                                                                                                                                                                             | backlog #4333 (8018a6a4)                                                                                                                                    |
| `@zukhruf/embeddings`                                                                   | `collectionSchema.apply(database)` when a collection opens, with `rows: 'replace'`. Each row comes from a document and the model, so the next upsert fills the table again.                                                                                                                                                                                             | its [ADR 0003](../../embeddings/docs/adr/0003-all-vectors-of-a-collection-have-one-dimension.md)                                                            |
| `@zukhruf/event-detection`                                                              | `eventSchema.apply(database)` in the constructor of `EventDetector`, with `rows: 'replace'`. The rows come from the reports, so the caller adds the reports again.                                                                                                                                                                                                      | fee85e82                                                                                                                                                    |
| `@zukhruf/checkpoint`                                                                   | `SqliteCheckpointStore` declares `zukhruf_checkpoints` and `zukhruf_checkpoint_states` and applies them when it opens, with `rows: 'keep'`, so a newer version of the package keeps the saved checkpoints (`src/sqlite/sqlite-checkpoint-store.ts`).                                                                                                                    | its [ADR 0011](../../checkpoint/docs/adr/0011-the-package-has-a-memory-store-and-stores-for-sqlite-postgres-and-sql-server-and-a-host-can-write-its-own.md) |
| `@eltjs/elt-sqlite` (elt)                                                               | Each table of the SQLite destination is a declaration. A stream table has `rows: 'keep'` (`sqlite-writer.ts`). The raw table of a computed dataset, the sync history, the loads and the views have `rows: 'replace'`. Its checkpoints are those of `@zukhruf/checkpoint` since elt 32d406bf. The package replaced the workspace copy of the same code (elt 77d3a776).   | elt-sqlite ADR 0004, "A changed declaration makes the table again"                                                                                          |
| `@deepagents/context`, `retrieval`, `text2sql`, `evals` and `experimental` (deepagents) | Each SQLite store declares its tables and applies them when it opens, with `rows: 'keep'`. The full-text table of the context store and `vec_chunks` of the retrieval store have `rows: 'replace'`. The statements stay byte-identical after the object name, so a file of an earlier release has `fits` (deepagents 776e7ba9, a7d3d4f1, 2f472b5c, 2c768ba9, 63c85df7). | deepagents commits                                                                                                                                          |
| `@workspace/settings`, `ambient`, `websets` and `what-is-going-on` (context-compiler)   | Each owner of a SQLite file declares its tables, and applies them when it opens the file. No version number marks the files. `Settings` replaces its tables, and `websets` and `what-is-going-on` keep the rows of some tables. The package replaced the workspace copy of the same code (context-compiler aadd3fc).                                                    | context-compiler `docs/connectors-and-hosts.md`                                                                                                             |

## The same concepts in other systems

| Concept                                                 | Other systems                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Compare the stored text with a copy in the dev database | Röthlisberger's SQLite migrator: it makes the declaration in memory and compares `sqlite_schema`.                                                                                                                                                                                                                                                                 |
| Rebuild a table and keep its rows                       | "Making Other Kinds Of Table Schema Changes" in [the ALTER TABLE page of SQLite](https://www.sqlite.org/lang_altertable.html): 12 steps that make a new table, copy the rows, drop the old table and rename the new one. `rows: 'keep'` renames the old table first instead ([ADR 0003](./docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)). |
| Rebuild with a map of renamed columns                   | sqlite-utils `table.transform()`: it rebuilds a table with the 12 steps, keeps the rows, and takes a map of renamed columns. `rows: 'keep'` has no such map ([ADR 0003](./docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)).                                                                                                                 |
| Replace a stale table                                   | Airbyte destinations: each sync compares the final table with the stream (`existingSchemaMatchesStreamConfig`), and a soft reset makes a stale table again.                                                                                                                                                                                                       |
| Apply a declaration with no version number              | Drizzle Kit `push` and Prisma `db push`: they compare a declaration in TypeScript or in the Prisma language with the database, and change the database.                                                                                                                                                                                                           |
| Find a declaration that changed                         | Android Room (`RoomConnectionManager.kt`): Room keeps a version number, and a hash of the declaration finds a number that a person forgot to raise ([ADR 0001](./docs/adr/0001-compare-the-text-that-sqlite-stores.md)).                                                                                                                                          |
| Compare the desired state with the state that exists    | Kubernetes controllers: each loop compares the desired state with the state that exists, and changes what is different.                                                                                                                                                                                                                                           |

## API

```ts
// How a database stores the objects of a declaration: none of them, each one
// as declared, or anything else.
type Drift = 'missing' | 'stale' | 'fits';

// What apply does with the rows of a stale table: drop them with the whole
// declaration, or keep them in a table made again from its declaration.
type Rows = 'replace' | 'keep';

class Declaration {
  // devDatabase opens the empty database in memory. The declaration closes it.
  constructor(
    statements: readonly string[],
    options: {
      readonly rows: Rows;
      readonly devDatabase?: () => DatabaseSync;
    },
  );
  drift(database: DatabaseSync): Drift;
  apply(database: DatabaseSync): void;
}
```

## Documentation

- [ADR 0001](./docs/adr/0001-compare-the-text-that-sqlite-stores.md): compare the text that SQLite stores.
- [ADR 0002](./docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md): a stale object replaces the whole declaration.
- [ADR 0003](./docs/adr/0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md): keep rows rebuilds a table and keeps its references.
- [ADR 0004](./docs/adr/0004-a-statement-owns-the-objects-its-create-makes.md): a statement owns the objects its CREATE makes.
- [ADR 0005](./docs/adr/0005-the-caller-can-give-the-dev-database.md): the caller can give the dev database.

## Development

This package is part of the [zukhruf](../../../README.md) workspace. Run the commands from the workspace root.

```sh
npm install
npx nx run sqlite-drift:test        # builds, then runs the tests in src/
npx nx run sqlite-drift:typecheck   # formats, lints, then type checks
npx nx run sqlite-drift:build       # compiles src/ to dist/
```

```
src/
  index.ts               the exports
  declaration.ts         Declaration and Drift
  declaration.test.ts    the tests, on real SQLite files
```
