# The package is @zukhruf/schema-drift, with one import path for each engine, and sqlite-drift moves into it

Superseded in part on 2026-12-25 (#10982) for the imports of decision 5. The package also imports `@zukhruf/errors`, for `quote` in the message of a `RangeError`, and `@zukhruf/sql` ([ADR 0015](./0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md)).

> **Design accepted 2026-12-01.**

Status: Accepted 2026-12-01 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz chose one package with a path for each engine over `postgres-drift` and `sqlserver-drift` beside `sqlite-drift` (2026-12-01).

`@zukhruf/sqlite-drift` compares the objects of a SQLite database with their declaration. elt #2625 needs the same work on Postgres: elt-postgresql makes its fixed tables with `CREATE … IF NOT EXISTS`, so a change of elt leaves the old shapes, and a pass fails with `column "reloading" does not exist` (42703) or a null value in `target_schema` (23502). `@zukhruf/checkpoint` has the same gap in its Postgres and SQL Server stores (its ADR 0011, #6505: "the host drops the tables"). The concept is one, schema drift, and it has three engines.

Root [ADR 0002](../../../../docs/adr/0002-sqlite-packages-share-one-folder.md) puts a package whose one concept is a feature of SQLite in `packages/sqlite/`. It keeps a concept with other backends in its own folder: "A lock and an election keep their own folders, because they have other backends in this workspace." In zukhruf, `@zukhruf/checkpoint`, `@zukhruf/retrieval` and `@zukhruf/embedding-cache` each give one import path for each engine: `./sqlite`, `./postgres`, `./sqlserver`. Atlas keeps one module with a package for each dialect (`sql/postgres`, `sql/mssql`, `sql/sqlite`).

## Decision

1. The package is `@zukhruf/schema-drift`, in `packages/schema-drift`, with the Nx project name `schema-drift`.
2. It has four entry points: `.` for `SchemaDriftError` and the shared types, and `./sqlite`, `./postgres`, `./sqlserver` for the declaration of each engine.
3. Each engine has its own class: `SqliteDeclaration`, `PostgresDeclaration`, `SqlServerDeclaration`. A declaration of one engine does not compile where another engine's is expected, as the keyword indexes of `@zukhruf/retrieval` (6720dc42).
4. `@zukhruf/sqlite-drift` moves into `./sqlite` with no change of behaviour, except the report of [ADR 0008](./0008-the-sqlite-path-keeps-the-design-of-sqlite-drift-and-adds-check-and-a-report-of-each-object.md). Its ADRs 0001 to 0005 move into this folder with their numbers. The package `@zukhruf/sqlite-drift` goes away with no alias. Its 29 importing files move: zukhruf 5, elt 10, context-compiler 6, deepagents 8.
5. The package is in the base layer (`std:base`, `layer:island`). It imports Node.js (`node:sqlite`, `node:crypto`), `@zukhruf/sqlite-open` and `@zukhruf/sqlite-transaction`, as sqlite-drift does. The Postgres and SQL Server paths import no driver ([ADR 0015](./0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md)).

## Considered Options

- **`@zukhruf/postgres-drift` and `@zukhruf/sqlserver-drift` beside `@zukhruf/sqlite-drift`.** Three packages for one concept. The error class and the shared types would need a fourth package, or three copies. Ezz rejected it.
- **Keep `@zukhruf/sqlite-drift` as an alias of `./sqlite`.** No backward compatibility in this workspace: each importer moves, and the old name goes away.
- **One class `Declaration` in each path.** Two engines in one file clash on the name, and a host can pass a SQLite declaration where a Postgres one is expected when the shapes agree.
- **One package with a path for each engine.** This option was selected.

## Consequences

- Root ADR 0001's base row changes `sqlite-drift` to `schema-drift`.
- Each importer of sqlite-drift changes its import, renames `Declaration` to `SqliteDeclaration`, and reads `drift(...).drift` in place of the string.
- The README table of the root and the `packageGroup` of nx follow the new manifest.

## Confirmation

- Root ADR 0002, "Consequences", last item: the rule for a concept with other backends.
- `packages/checkpoint/README.md` line 7, `packages/retrieval`, `packages/embedding-cache`: one path for each engine.
- Atlas `sql/postgres`, `sql/mssql`, `sql/sqlite` (`~/.claude/scratch/schema-drift-research/atlas/sql`).
- The count of importers, 2026-12-01: zukhruf 5, elt 10, context-compiler 6, deepagents 8 (plan `parsed-launching-gem.md`, "Rulings during S1").
