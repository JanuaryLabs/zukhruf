# The SQLite path keeps the design of sqlite-drift, and adds check and a report of each object

Amended on 2026-12-04 (#7069 S3): `SqliteDeclaration` takes a required `name`, and SQLite gets a ledger, the table `zukhruf_schema_drift` in `main` (`name TEXT COLLATE NOCASE`, `kind`, `owner NOT NULL`, `applied_at`; key `(kind, name)`; `STRICT`, `WITHOUT ROWID`). The ledger records ownership only, for the rules of [ADR 0002](./0002-a-stale-object-replaces-the-whole-declaration.md). It has no checksum: point 1 holds, and `drift` still compares the stored text with the dev database. A checksum beside `sqlite_schema` would be a second truth that can disagree with the stored text, and it would hide the hand edits that SQLite sees. kubectl's ApplySet also records only the members of a set, and the live objects stay the truth. `drift` and `check` read the ledger and never write it. Point 2's report has a third field, `leftovers`, on each engine: each object that the ledger says the `name` owns, that the declaration no longer names and that the database still stores (#7155). It does not change `drift`, and `check` ignores it.

> **Design accepted 2026-12-01.**

Status: Accepted 2026-12-01 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled that SQLite keeps sqlite-drift's compare of the stored text (2026-12-01). The session chose the shape of the report.

sqlite-drift compares the text that SQLite stores in `sqlite_schema` with the text of the declaration, made once in an empty database in memory ([ADR 0001](./0001-compare-the-text-that-sqlite-stores.md)). The compare is free: SQLite keeps the text, and the dev database is in memory in the process. It also finds a hand edit, because the stored text changes. Its `drift(database)` gives one word: `missing`, `stale` or `fits`. A package that checks when it opens ([ADR 0007](./0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)) must name the objects that are missing or stale, so the word is not enough.

## Decision

1. `SqliteDeclaration` keeps the compare and the `apply` of sqlite-drift, as its ADRs 0001 to 0005 decide. Its constructor keeps the `devDatabase` option. `rows` moved from the constructor to `apply(database, { rows })` ([ADR 0007](./0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)).
2. `drift(database)` gives a `DriftReport`: `{ drift, objects }`. `drift` is the word of sqlite-drift. `objects` lists each declared object that is missing or stale, with its name, its kind and its drift, in the order of the declaration.
3. `check(database)` runs `drift`, and throws `SchemaDriftError` with the objects when the drift is not `fits`.
4. The three engines give the same `DriftReport` and throw the same `SchemaDriftError`.

## Considered Options

- **Keep `drift` as a word and add `report(database)`.** Two calls for one fact, and a word of the whole declaration means nothing without the objects.
- **Give the list only, and let the caller derive the word.** Each caller would derive `missing` and `fits` again.
- **`drift` gives the word and the objects together.** This option was selected.
- **A dev database for Postgres and SQL Server too.** See [ADR 0009](./0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md): Ezz ruled that no dev database is used outside SQLite.

## Consequences

- Each caller that compares `drift(database)` with a string reads `.drift`. The importers move anyway ([ADR 0006](./0006-the-package-is-zukhruf-schema-drift-with-one-import-path-for-each-engine-and-sqlite-drift-moves-into-it.md)).
- The kinds of SQLite are `table`, `virtual table`, `index`, `view` and `trigger`, from the `type` column of `sqlite_schema` and the `CREATE VIRTUAL TABLE` text.
- On SQLite, a hand edit is drift. On Postgres and SQL Server, it is not. The README says so for each engine.

## Confirmation

- sqlite-drift ADRs 0001 to 0005 and the tests of `packages/sqlite/drift/src/declaration.test.ts` carried over with the move, to `docs/adr` and `src/sqlite/sqlite-declaration.test.ts`. The tests of the report and of `check` are in the same file: "drift of a new database lists each declared object as missing…", "drift of a database that stores some objects as declared lists only the stale and the missing ones…", and "check of a database that does not store the declaration as declared throws SchemaDriftError…".
- The build step adds a test for each of: the report lists a stale table with its kind; the report lists a missing view; `check` throws `SchemaDriftError` whose `objects` equal the report's.
