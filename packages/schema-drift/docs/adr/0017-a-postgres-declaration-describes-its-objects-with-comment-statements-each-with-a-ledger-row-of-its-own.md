# A Postgres declaration describes its objects with COMMENT statements, each with a ledger row of its own

Status: Accepted 2026-12-02 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled on 2026-12-02 that a declaration accepts the comments of its own objects, that the constructor refuses a comment on an object that the declaration does not declare, and two comments on one target. The session chose a ledger row for each comment, the name of that row, the refusal of `IS NULL`, and to leave SQL Server for later.

A package documents its tables and columns for the people who read the database: elt describes the columns of its warehouse. Postgres keeps a description of an object in `pg_description`, set by `COMMENT ON <kind> <name> IS '<text>'`. A drop of the object drops its description, so a table that `apply` replaces or rebuilds loses it ([ADR 0012](./0012-keep-rows-rebuilds-a-stale-table-and-replace-drops-and-makes-each-stale-object.md), Consequences).

The leaders keep a description as a part of the shape, and change it in place:

- Atlas keeps `comment` as an attribute of a schema, a table, a column and an index. When only a comment changes, it writes `COMMENT ON` and no other change: "If only the comment of the column was changed" (`sql/postgres/migrate.go:361-370`, `:413-422`; the statements at `:817-856`).
- DacFx keeps `MS_Description` as an extended property, a model element of its own (`SqlExtendedProperty`), and publishes it with `sp_addextendedproperty` and `sp_updateextendedproperty`, apart from the table.

## Decision

1. An element of a Postgres declaration can be `COMMENT ON TABLE | VIEW | COLUMN | INDEX | SEQUENCE | FUNCTION | PROCEDURE | SCHEMA <name> IS <text>`. Each name carries its schema, as [ADR 0011](./0011-the-constructor-reads-the-kind-and-the-qualified-name-of-each-statement-from-its-head-and-refuses-one-it-cannot-read.md) asks. A column is `<schema>.<table>.<column>`. An index takes the schema of its table. A function or a procedure may have its arguments, which the constructor skips: a declaration has no overloads. The text is a string or a dollar-quoted string.
2. A comment describes an object that an earlier statement of the declaration makes: an object of the same kind and name, or a table or a view for a column. The constructor refuses any other comment, also one before the statement of its object. It cannot know the columns of a table; a comment on a column that the table does not have fails at `apply` with the error of the database.
3. The constructor refuses two comments on one target, as it refuses two objects of one name: `A declaration names each object once: comment table app.runs`.
4. The constructor refuses `IS NULL`. A declaration states the comments that its objects have. A comment that a declaration no longer wants is removed by hand, as a removed object is ([ADR 0009](./0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md), Consequences).
5. Each comment has a ledger row of its own, of kind `comment`. Its name is the kind of its target and the qualified name of the target: `table app.runs`, `column app.runs.name`, `schema app`. The report and `SchemaDriftError` name it the same way.
6. A comment is missing when `pg_description` has no description of its target, and stale when the description exists and its ledger row does not have the checksum of the statement.
7. `apply` runs the `COMMENT` statement of a missing or a stale comment. It does not touch the object.
8. Each time `apply` makes an object from its statement, it runs each comment of the declaration that describes the object or one of its columns, and writes their ledger rows: a missing object, a replaced view, function, procedure, index or sequence, a table that it replaces or rebuilds, a declared index of that table, and a declared view that it makes again.
9. SQL Server waits. Its descriptions are `MS_Description` extended properties, set by `EXEC sys.sp_addextendedproperty` with named parameters for each level. Its head is a call, not a statement of its own, and a second `sp_addextendedproperty` on one target fails, so `apply` would drop the property first. That is a second reader of the head and its own apply. The SQL Server constructor refuses the call as before.

## Considered Options

- **One checksum of an object and its comments.** A changed description would make the table stale, and `apply` with `rows: 'keep'` would rebuild it, with an `ACCESS EXCLUSIVE` lock and a copy of each row, to change one text. Atlas and DacFx change only the description.
- **A comment as a part of the statement of its object**, as Atlas's `comment` attribute. Postgres has no comment clause in `CREATE TABLE`, so the element would hold two statements ([ADR 0010](./0010-a-checksum-covers-the-tokens-of-a-statement-and-comments-and-the-spaces-between-tokens-are-not-drift.md) refuses that).
- **A ledger row for each comment, named by the kind of its target.** This option was selected. The kind is in the name because a function and a table can have one qualified name.
- **Allow `IS NULL`.** Its object would be missing or fit by the absence of a description, a second rule of presence for one kind, to say what removing the statement says.
- **SQL Server now.** See decision 9: it is not small, and elt's warehouse runs on Postgres.

## Consequences

- A changed description costs one `COMMENT` statement, also with `rows: 'keep'`.
- A declared comment survives each rebuild and each replace of its object. The comments of an undeclared view that `apply` makes again from its definition are still gone, as [ADR 0012](./0012-keep-rows-rebuilds-a-stale-table-and-replace-drops-and-makes-each-stale-object.md) says.
- A description that a person changes by hand is not seen, as a hand `ALTER` is not. A description that a person removes is seen: the comment is missing.
- A database with descriptions and no ledger rows has each comment stale. The first `apply` runs each `COMMENT` once.
- `ObjectKind` gets `'comment'`. A switch over it in a host needs the new case.
- SQL Server and SQLite declarations do not describe their objects. SQLite has no comments of objects.

## Confirmation

- Atlas `sql/postgres/migrate.go:361-370` and `:413-422` (a change of only the comment), `:817-856` (`COMMENT ON SCHEMA`, `TABLE`, `COLUMN`, `INDEX`), in `~/.claude/scratch/schema-drift-research/atlas`.
- Postgres docs, COMMENT: "Only one comment string is stored for each object"; "comments are automatically dropped when their object is dropped".
- The tests of `src/postgres/postgres-declaration.test.ts`: a new database reports each comment as missing and `apply` writes each of eight kinds; a changed comment is the only stale object and `apply` with `rows: 'keep'` keeps the table's oid and rows; a table that `apply` rebuilds (`keep`) or replaces (`replace`) gets the comments of the table, a column and its index again; a comment removed by hand is missing and comes back; a replaced view and function get their comments again; a declared view on a replaced function gets its comment again; the constructor refuses a comment on an undeclared table, column, view, index, function or schema, a comment before its object, two comments on one target, `IS NULL`, `COMMENT ON TRIGGER` and a name with no schema. Each test was mutation-proved (the report of the session ab798a6e, 2026-12-02).
