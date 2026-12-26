# Postgres and SQL Server compare a checksum of each declared statement with a ledger row, and need no dev database

Amended on 2026-12-03 (#7010): on Postgres, `apply` does not try the ledger inside its transaction. It asks the catalog whether the ledger table exists (`to_regclass` of its qualified name) and reads with the ledger or without it. A session may end its transaction on any failed query, also one that the work catches in a savepoint: the `fromPglite` adapter of pg-boss rolls the transaction back before it rethrows, and `sql.begin` of postgres.js rethrows the error at the end of the transaction. `drift` and `check` run outside a transaction, so they still try the ledger and catch only `42P01`, as point 3 decides.

Amended on 2026-12-03 (#7069 S2): the ledger has a fifth column, `owner` (`text` on Postgres, `nvarchar(400)` on SQL Server, nullable): the `name` of the declaration that owns the row, which the constructor now requires ([ADR 0002](./0002-a-stale-object-replaces-the-whole-declaration.md)). A new ledger is made with it. `apply` asks, inside its lock, whether an existing ledger has it (on Postgres `pg_attribute`, in the query of `to_regclass`; on SQL Server `COL_LENGTH`, in the batch of the lock) and adds it when it does not; the check predicts rather than tries, because a failed query ends the transaction (#7010) and a missing column is a compile error of a SQL Server batch. A row that a version before it wrote has no owner. Each `apply` sets its `name` on the row of each object that it names and that has none, also when nothing drifted, and writes its `name` with each row that it makes. A row that no declaration names keeps no owner, and its object stays. A process of an older version in a rolling deploy names its columns in its `INSERT` and `MERGE`, so its new rows get no owner and the next `apply` claims them. `drift` and `check` do not read the owner, so they still catch only `42P01` and 208. Ezz: "we need to follow leaders"; Helm keeps the owner of an object in its `meta.helm.sh/release-name` annotation, kubectl ApplySet in its `applyset.kubernetes.io/part-of` label. This supersedes the consequence below that a statement a declaration removes leaves its object and its ledger row: on Postgres and SQL Server, `apply` now drops each object whose ledger row names this declaration's `name` and that the declaration no longer names, and deletes that row (a table that still holds rows makes `apply` refuse with `rows: 'keep'`). A schema stays: `apply` deletes its row only, because a drop takes each object in it. Only a schema and an object that no declaration owns stay.

Amended on 2026-12-04 (#7069 S3, #7155): `drift` and `check` read the owner now. The one query of `drift` also lists each row that the `name` owns, that no statement names and whose object the catalog stores, as a leftover. A ledger that a version before the owner wrote fails that query with `42703` (Postgres) or error 207 (SQL Server). `drift` catches only that error too, and reads the ledger without the owner: it gives no leftovers. The S2 sentence that `drift` and `check` catch only `42P01` and 208 no longer holds. A database that fits still takes one query.

Amended on 2026-12-25 (#10982): the `owner` column is the reason for the limit of 400 characters on a `name`, so only `SqlServerDeclaration` has the limit. Its constructor refuses a longer `name` with a `RangeError`, the class that `quoteIdentifier` of `@zukhruf/sql` throws for a name that is too long. The message gives the start of the name (`quote` of `@zukhruf/errors`), the limit and the length. One constant gives the size of the column and the limit. The constructor checks, and does not leave it to the database, because the ledger takes the `name` late in `apply`, on the server. On Postgres the column is `text` and is in no index, so the `name` has no limit of this package. Before this, one check refused a `name` of more than 400 characters on each engine, with a `TypeError`.

> **Design accepted 2026-12-01.** Built on Postgres and SQL Server.

Status: Accepted 2026-12-01 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled on 2026-12-01: "a dev database is Prisma's shadow database", and production must not need one; Postgres and SQL Server compare a checksum of each declared statement. The session chose where the ledger lives.

SQLite keeps the CREATE text of each object, so sqlite-drift compares text ([ADR 0001](./0001-compare-the-text-that-sqlite-stores.md)). Postgres and SQL Server keep no CREATE text of a table. To compare a table with its declaration, a tool must read the catalog of the target, and read the catalog of a copy made from the declaration. The leaders make that copy in a dev database:

- Atlas: a dev database, "engine, version, extensions" equal to the target (`atlasgo.io/concepts/dev-database`).
- pg-schema-diff: a temporary database on the same server (`pkg/tempdb/factory.go`).
- pg-delta: a shadow database (`frontends/shadow.ts`).
- Prisma: a shadow database.

A dev database needs `CREATE DATABASE` on the server of production, or a second server of the same version and extensions. It also needs a reader of the catalog that knows each clause of each engine: types, defaults, identity, collations, constraints, index options. The tools of the versioned way keep a checksum of what they applied, and need neither:

- Liquibase keeps `MD5SUM` of each changeset in `DATABASECHANGELOG` (`StandardChangeLogHistoryService.java:553`), and fails when a changeset that ran has a new checksum.
- Flyway keeps a checksum of each migration in its schema history table, and `validate` fails with "Migration checksum mismatch" (`ValidateVerbExtension.java:269`).

## Decision

1. `apply` writes one ledger row for each declared object that it makes: its qualified name, its kind, the checksum of its statement, and when it was applied ([ADR 0010](./0010-a-checksum-covers-the-tokens-of-a-statement-and-comments-and-the-spaces-between-tokens-are-not-drift.md)).
2. `drift` reads, in one query, the ledger row of each declared object and whether the catalog lists the object. An object fits when it exists and its row has the checksum of its statement. It is missing when the catalog does not list it. It is stale in all other cases, also when it exists and has no ledger row.
3. When the ledger table does not exist, the query fails with `42P01` (Postgres) or error 208 (SQL Server). `drift` catches only that error, and reads the catalog alone: each object that exists is stale, and each other one is missing.
4. The ledger is the table `zukhruf_schema_drift`, in the schema that the option `ledgerSchema` names. With no `ledgerSchema`, it is `public` on Postgres and `dbo` on SQL Server. `apply` makes it when it is missing, after the declared schemas. Its shape belongs to this package.
5. There is no dev database on Postgres or SQL Server.

## Considered Options

- **A dev database and a reader of the catalog**, as Atlas, pg-schema-diff and pg-delta. It sees a hand edit, but it needs `CREATE DATABASE` in production or a second server, and a reader of each clause of two engines. Ezz rejected it.
- **A reader of the catalog of the target only, compared with a model that the package parses from the statement.** The package would need a parser of the full DDL of two engines, and each default and type would need the normal form that the engine gives it.
- **A version number in a table.** A person forgets to raise it ([sqlite-drift ADR 0001](./0001-compare-the-text-that-sqlite-stores.md), Considered Options).
- **One checksum of the whole declaration.** It cannot name the object that changed, and one change would make every object stale.
- **A checksum of each statement in a ledger.** This option was selected.

Where the ledger lives:

- **In a schema of the package, `zukhruf`.** The host needs `CREATE` on the database to make it, and each host gets one more schema.
- **In the schema of each declared object.** A declaration that spans two schemas would read two ledgers, and a declared schema would hold the ledger of itself.
- **In the schema that the declaration names, `public` or `dbo` by default.** This option was selected. Flyway keeps its schema history table in the first of its `schemas`, Liquibase in `liquibaseSchemaName`, and EF Core in the schema of `MigrationsHistoryTable(name, schema)`. The package that exports the declaration knows its own schema, so the host needs no grant on `public`, which Postgres 15 no longer gives to each role.

## Consequences

- No dev database, no `CREATE DATABASE`, and no reader of each clause.
- An object with no ledger row is stale. `apply` thus repairs a database that older code made with `IF NOT EXISTS`, as in elt #2625. The cost: the first `apply` on such a database rebuilds or replaces each of its tables once, also a table whose shape fits.
- A change that a person makes by hand after `apply` is not seen: the ledger row keeps the checksum of the declared statement. A dropped object is seen, because the catalog no longer lists it.
- A statement that a declaration removes leaves its object and its ledger row. `apply` does not drop what the declaration does not name.
- `drift` and `check` need `SELECT` on the ledger and on the catalog, and no write permission.

## Confirmation

- Liquibase `liquibase-standard/src/main/java/liquibase/changelog/StandardChangeLogHistoryService.java:553` (the `MD5SUM` column), `liquibase/change/CheckSum.java:85-90`.
- Flyway `flyway-nc/flyway-verb-validate/src/main/java/org/flywaydb/verb/validate/ValidateVerbExtension.java:269`.
- Atlas `atlasgo.io/concepts/dev-database` (`~/.claude/scratch/schema-drift-research/docs/atlasgo.io_concepts_dev-database.txt`).
- The build step tests, on `@zukhruf/testing/postgres` and `@zukhruf/testing/sqlserver`: fits after `apply`; stale after a changed statement; stale for a table made with `IF NOT EXISTS` and no ledger row; missing after a hand `DROP`; missing with no ledger table; a hand `ALTER` after `apply` still fits (the cost, as a test).
