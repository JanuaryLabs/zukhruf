# The package owns one error class, SchemaDriftError, and every other error is the error of the database

Amended on 2026-12-25 (#10599): when the dev database cannot make an object that the database stores, a SQLite `apply` throws an `Error` that names the object and `devDatabase`, and the error of SQLite is its `cause`. Its text ends with the error of the first try, which can be the true reason. The text of SQLite, such as `no such function: host`, does not tell that it is about the dev database ([ADR 0005](./0005-the-caller-can-give-the-dev-database.md)). SQLite makes a trigger without a look at its functions, so a function that only a trigger uses still gives that text alone, when a write compiles. A function that only a `DEFAULT` behind `SET DEFAULT` uses gives the same text alone. `unknown function: host()` tells that the target database does not have the function of a `DEFAULT`.

Amended on 2026-12-25 (#10590): on SQLite, `apply` with `rows: 'keep'` also throws it for a stored table with rows whose name the declaration gives to a view or an index, also when no ledger row owns the table ([ADR 0003](./0003-keep-rows-rebuilds-a-table-and-keeps-its-references.md)).

Amended on 2026-12-03 (#7069 S2): `apply` with `rows: 'keep'` throws `SchemaDriftError` too, before any change, when a table that the declaration no longer names and that its `name` owns has rows ([ADR 0002](./0002-a-stale-object-replaces-the-whole-declaration.md)). Each entry of `objects` is then `{ name, kind: 'table', drift: 'removed', rows }` (the type `RemovedTable`), and the message ends with "Move the rows, or apply with rows: 'replace'." instead of "Apply the declaration.": its next step is a move of data or a choice of `rows`, as Prisma's `warning_check.rs` asks before a drop of a table with rows. One error carries either list, never both: the constructor of `SchemaDriftError` takes one of them. The Postgres and SQL Server constructors throw `TypeError` for a missing, empty or longer than 400 characters `name`, as `apply` does for a missing `rows`, and `apply` throws `Error` naming each object whose ledger row another `name` owns, as point 3 decides for a fault of code; Helm's `checkOwnership` refuses an object of another release the same way.

Amended on 2026-12-04 (#7069 S3): `SchemaDriftError` never carries a leftover, and `check` does not throw for one: a leftover is a field of the drift report apart from `objects` ([ADR 0008](./0008-the-sqlite-path-keeps-the-design-of-sqlite-drift-and-adds-check-and-a-report-of-each-object.md)). SQLite throws the `TypeError` of a missing `name`, the refusal of another owner's object and the `SchemaDriftError` of a removed table with rows too. The two new refusals of a SQLite `apply` are `Error`: `<table> references <removed>, which the declaration no longer names.` and `The removal of <tables> breaks the view <view>.` They take the place of the error that Postgres and SQL Server give for the same drop, since SQLite gives none. Point 4 no longer holds as written: `drift` also catches the error of a ledger with no `owner` column (`42703` on Postgres, 207 on SQL Server), and reads the ledger again without the leftovers ([ADR 0009](./0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)).

Amended on 2026-12-25 (#10982): the `TypeError` for a `name` is now only for a missing or an empty one, on each engine. A `name` of more than 400 characters gets a `RangeError` from the SQL Server constructor. Postgres and SQLite take it ([ADR 0009](./0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)).

> **Design accepted 2026-12-01.** Built on Postgres and SQL Server.

Status: Accepted 2026-12-01 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled one error class for drift and the database's own errors for all else (2026-12-01).

A caller handles an error by what it does next. `check` fails in the open of a package when the host has not applied the declaration. The next step is to apply it. Each other failure is of another kind:

- A statement that the constructor cannot read is a fault of the package's code. Its next step is a fix of the code.
- A failure of `apply`, such as a row that does not fit or a foreign key that breaks, is the error of the database. The transaction rolls back. Its next step depends on the data.

The leaders give a named error for a schema that does not fit: Temporal refuses to start on an old schema version; Flyway's `validate` throws "Migration checksum mismatch"; Hangfire throws when its schema is newer than the code.

## Decision

1. `SchemaDriftError` is the one error class of the package. `check` throws it when the drift is not `fits`. Its `objects` lists each missing or stale object: `{ name, kind, drift }`. Its message names each one and ends with "Apply the declaration."
2. `SchemaDriftError` lives in the root entry point, and the three engines throw it.
3. The constructor throws `Error` with a message that names the element, for a head it cannot read, a name with no schema, `IF NOT EXISTS`, a declared schema with more than its name, or two objects of one name.
4. `drift` catches only the error of a missing ledger table (`42P01`, 208), as [ADR 0009](./0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md) decides. Every other error of the database goes to the caller as it is.

## Considered Options

- **A class for each refusal of the constructor.** No caller catches them: they are faults of code that a test of the package finds.
- **Wrap the errors of `apply`.** The error of the database has the code and the detail that the caller needs. A wrap adds nothing.
- **A code on one error class.** A caller would switch on a code, and a new code would pass silently.
- **One class for drift, and the errors of the database as they are.** This option was selected.

## Consequences

- A package that checks in its open can let `SchemaDriftError` go to the host. The host sees each object by name.
- `@zukhruf/checkpoint`'s ADR 0012 list of errors gets `SchemaDriftError` from its open, in step S3 of #2625.

## Confirmation

- `packages/checkpoint/docs/adr/0012-the-package-owns-three-error-classes-one-for-each-next-step.md`: one class for each next step, and the errors of the driver as they are.
- The build step tests, on each engine: `check` on a stale database throws `SchemaDriftError` whose `objects` name the stale table; a constructor refusal names the element; a failed `apply` throws the error of the database and leaves the database as it was.
