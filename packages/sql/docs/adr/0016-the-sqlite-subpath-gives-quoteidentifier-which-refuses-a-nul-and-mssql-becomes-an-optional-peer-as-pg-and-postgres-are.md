# The sqlite subpath gives quoteIdentifier, which refuses a NUL, and mssql becomes an optional peer as pg and postgres are

Status: Accepted 2026-12-16.

Superseded in part on 2026-12-17 by [ADR 0018](./0018-the-sqlserver-entry-loads-mssql-at-the-first-connection-not-at-import.md) for when `./sqlserver` loads mssql: no module of the entry imports it when it loads, and a `SqlServerDataSource` loads it at its first call, so a package that imports the entry only for `quoteIdentifier` or the error classes needs no `mssql` installed.

Change 1 is built (37883b08), with schema-drift's copy; the other 4 zukhruf places (retrieval, sqlite/federation, sqlite/changefeed, embeddings) move with change 2, since 3 of them would otherwise install mssql through @zukhruf/sql. Change 2 (backlog #8658) is built, after elt #8654 (d1c0323f), whose hosts of `./sqlserver` had to list mssql before a release without it reaches a fresh install (datahub #8655 is done, a1c81d9b). A packed build of it installs 2 packages in an empty folder, and `./sqlite` and `./postgres` load there with no mssql (2026-12-16).

Decision-makers: Ezz, on 2026-12-16, accepted change 1 'as written' and change 2 '11 hosts follow'. From a cross-repo package survey (`/tmp/pkg-survey-2026-12-16/`) he chose to extract SQL identifier quoting. To the question "Where does the SQLite quoteIdentifier live?" he chose "A: sql/sqlite, mssql peer" over "B: sql/sqlite, mssql stays" (5 SQLite consumers take the SQL Server driver) and "C: sqlite-open exports it" (no new dependency; quoting is not an open concern).

A SQLite store puts a table or column name in SQL text, and SQLite cannot take a name as a parameter. 7 places in 3 repos quote a SQLite name by hand with `"` and a doubled `"`, and none of them refuses the one name SQLite cannot read:

| Repo       | Place                                                                                                                               | Depends on `@zukhruf/sql` today |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| zukhruf    | `packages/schema-drift/src/sqlite/sqlite-declaration.ts:640`                                                                        | yes                             |
| zukhruf    | `packages/retrieval/src/sql/identifier.ts:3` (read by `src/sqlite/*` only)                                                          | yes                             |
| zukhruf    | `packages/sqlite/federation/src/federation.ts:156`                                                                                  | no                              |
| zukhruf    | `packages/sqlite/changefeed/src/tables.ts:35` (inline)                                                                              | no                              |
| zukhruf    | `packages/embeddings/src/vector-search.ts:40` (inline)                                                                              | no                              |
| elt        | `packages/destinations/sqlite/src/sqlite-identifiers.ts:33`                                                                         | no                              |
| deepagents | `packages/text2sql/src/lib/adapters/sqlite/sqlite.ts:117`, and the unwrapped `escapeIdentifier` of `spreadsheet/spreadsheet.ts:197` | no                              |

4 more places quote a Postgres name by hand, without the 63-byte refusal of `./postgres` (ADR 0012): elt `packages/destinations/postgresql/src/identifier.ts:16` (depends on `@zukhruf/sql`), and deepagents `packages/context/src/lib/stream/postgres-notify-change-source.ts:275`, `packages/agent/src/queue/pg-boss.turn-queue.ts:653`, `packages/text2sql/src/lib/adapters/postgres/postgres.ts:116` (they depend on `pg` only). deepagents' DuckDB adapter calls DuckDB's own `formatDuckDBIdentifierPath` and is not a copy.

Root ADR 0001 rule 4 keeps a tiny helper copied when its one home would give a package a dependency it does not have. Today that dependency is heavy: `npm install @zukhruf/sql` adds 76 packages, 67 MB, almost all of it `@azure/*` under `mssql` (measured 2026-12-16 in an empty folder; `@zukhruf/sqlite-open` adds 0 dependencies, 384 KB). Five SQLite places and three Postgres places would take that on for one function.

## Decision

### 1. `./sqlite` gives `quoteIdentifier`

```ts
import { quoteIdentifier } from '@zukhruf/sql/sqlite';

quoteIdentifier('a"b'); // '"a""b"'
quoteIdentifier(''); //    '""'
quoteIdentifier('a\0b'); // throws RangeError
```

- It gives `"` + `name` with each `"` doubled + `"`: SQLite's quoted identifier (https://sqlite.org/lang_keywords.html).
- A name that holds a NUL (`\0`) throws a `RangeError`. SQLite reads SQL text as a C string, so the NUL ends the statement: `CREATE TABLE "a\0b" (v)` fails with `unrecognized token: ""a"` (probed 2026-12-16, `node:sqlite` of Node 26). The two siblings refuse the names their engine cannot keep in the same way: `./postgres` over 63 bytes (ADR 0012), `./sqlserver` over 128 characters (ADR 0011).
- Nothing else is refused. SQLite kept the empty name, `é`, `a]b` and a name of 5,000 characters, each read back equal from `sqlite_schema` (same probe). SQLite has no identifier length limit below `SQLITE_MAX_SQL_LENGTH`.
- The module imports nothing: no driver, no `node:sqlite`. A host that reads SQLite through `node:sqlite`, better-sqlite3 or DuckDB's SQLite scanner quotes the same way.

### 2. `mssql` becomes an optional peer, as `pg` and `postgres` are

Before:

```json
"dependencies": { "@types/mssql": "^12.3.2", "@zukhruf/async": "^0.8.70", "mssql": "^12.8.4" },
"peerDependencies": { "@types/pg": "^8.23.1", "pg": "^8.23.1", "postgres": "^4.3.0" }
```

After:

```json
"dependencies": { "@zukhruf/async": "^0.8.70" },
"peerDependencies": { "@types/mssql": "^12.3.2", "@types/pg": "^8.23.1", "mssql": "^12.8.4", "pg": "^8.23.1", "postgres": "^4.3.0" },
"peerDependenciesMeta": { "@types/mssql": { "optional": true }, "mssql": { "optional": true }, "...": "the three of today stay" }
```

Each engine subpath then runs on the driver that the host installs, as `./postgres` already does (ADR 0012). `@zukhruf/sql` itself installs only `@zukhruf/async`, so rule 4's "a dependency that it does not have" costs a SQLite or Postgres consumer one small package, not the SQL Server driver.

This reverses one part of ADR 0013: the package keeps owning everything above mssql (the forced settings, the signal, the error classes, the stream), but it no longer installs mssql. ADR 0001's rule that a host never imports mssql stays: `no-mssql` still refuses the import. Installing a peer is not importing it.

### 3. The now/later/never map

| Now                                       | Later                                                                                | Never                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `./sqlite` `quoteIdentifier`              | a SQLite queryable port, when a store needs one beside `@zukhruf/sqlite-transaction` | a dialect-free `quoteIdentifier`: each engine refuses a different name        |
| `mssql` and `@types/mssql` optional peers | a `quoteLiteral` per engine (elt finding; #5618, #7978)                              | quoting a dotted path (`main.t`): a caller quotes each part, as ADR 0011 says |

## Considered Options

- **`./sqlite` in this package, `mssql` an optional peer.** Chosen by Ezz (option A). It is the shape of Kysely, one package with a query compiler per dialect (`src/dialect/sqlite/sqlite-query-compiler.ts`, `getLeftIdentifierWrapper` gives `"`), and of this package's own ADR 0001 (one package, one subpath per engine).
- **`./sqlite` in this package, `mssql` stays a dependency** (option B). Every SQLite consumer installs the SQL Server driver for one function, which is the case rule 4 exists to stop.
- **`@zukhruf/sqlite-open` exports it** (option C). ADO.NET puts `QuoteIdentifier` on each provider's `DbCommandBuilder` (`SqlCommandBuilder`, `OdbcCommandBuilder`, the SQLite provider's `SQLiteCommandBuilder`), so the SQLite family would be the provider. But `@zukhruf/sqlite-open`'s concept is opening a database with its pragmas; quoting is not part of it.
- **Adopt npm `@databases/escape-identifier`.** Rejected: it refuses names SQLite keeps. `escapeSQLiteIdentifier('é')` throws "must only contain ASCII characters", a name over 63 characters throws "limited to 63 characters in @databases", and the empty name throws (probed 2026-12-16, 1.0.3, last release 2022). `pg`'s `escapeIdentifier` is Postgres only, `sqlstring` is MySQL, `pg-format` is Postgres and last released in 2022. Node 26 has no identifier quoting (`node:sqlite` exports none).
- **Keep the 7 copies under rule 4.** ADR 0011 rejected this for SQL Server, and the reason holds here once `mssql` is a peer: the cost of the dependency is one small package.

## Consequences

The cost of change 2, before any code: every package that imports `@zukhruf/sql/sqlserver` must install `mssql` and `@types/mssql` itself, in the same release window, because a caret range reaches a fresh install at once. `./sqlserver`'s index loads mssql when the module loads, so this holds also for a package that imports it only for `quoteIdentifier`. The hosts, counted on 2026-12-16 with `git grep -l "@zukhruf/sql/sqlserver"`:

| Repo    | Package                                                               | Kind                                                                                                 |
| ------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| zukhruf | checkpoint, model-middleware, mutex, retrieval, schema-drift, vectors | libraries: each declares `mssql` and `@types/mssql` as optional peers in turn, as it does `pg` today |
| zukhruf | eslint                                                                | rule text and tests only; to be checked when the code lands                                          |
| elt     | destinations/sqlserver, sdks/microsoft, sources/microsoft, vectorizer | hosts: `mssql` becomes a dependency                                                                  |
| datahub | packages/semantic-layer                                               | host: `mssql` becomes a dependency                                                                   |

`@zukhruf/testing` already depends on `mssql` directly (ADR 0013, amendment of 3e5b445d) and does not change.

Then the copies go, one consumer repo at a time, after the release (lib-creator step 8): the 5 zukhruf places in the commit that adds `./sqlite`; elt and deepagents each in their own repo, from an item filed there with this map. A Postgres copy that moves onto `./postgres` starts to refuse a name over 63 bytes, where Postgres would cut it with a NOTICE; that change is named in the commit of each move.

## Confirmation

- SQLite: https://sqlite.org/lang_keywords.html (quoted identifiers); the NUL probe above.
- Kysely `src/dialect/sqlite/sqlite-query-compiler.ts`; ADO.NET `DbCommandBuilder.QuoteIdentifier` in `dotnet/runtime` `OdbcCommandBuilder.cs:244`.
- The tests to write: `quoteIdentifier('a"b')` gives `"a""b"`; `''` gives `""`; `'a\0b'` throws `RangeError`; for each test name, `CREATE TABLE <quoted> (v)` in `node:sqlite` stores a table whose `sqlite_schema.name` equals the name.
- After change 2: an empty folder with `npm install @zukhruf/sql` installs 2 packages, and `import('@zukhruf/sql/sqlite')` and `import('@zukhruf/sql/postgres')` load with no mssql installed.
