# The constructor reads the kind and the qualified name of each statement from its head, and refuses one it cannot read

Superseded in part on 2026-12-02 (#2625) for the heads of Postgres. A Postgres element can also be `COMMENT ON <kind> <name> IS <text>`, which describes an object that an earlier statement makes ([ADR 0017](./0017-a-postgres-declaration-describes-its-objects-with-comment-statements-each-with-a-ledger-row-of-its-own.md)).

Extended on 2026-12-03 (#7060, step a, session 793ccf57) with the trigger kind: a Postgres or SQL Server element can be the `CREATE TRIGGER` of a DML trigger on a table or a view that an earlier statement makes.

- Postgres: `CREATE [OR REPLACE] [CONSTRAINT] TRIGGER <name> … ON <schema>.<table> …`. The table follows the first `ON` at depth 0 (a column of `UPDATE OF` is never a bare `ON`, since `ON` is reserved). The name has no schema: the trigger takes its table's, and its name is unique only in that table, so its qualified name, the key of the report and the ledger, is `<schema>.<table>.<trigger>`. When the head names the function after `EXECUTE FUNCTION` or `EXECUTE PROCEDURE` with its schema, and the declaration declares that function, the function must come earlier. `CONSTRAINT` with `OR REPLACE` is refused, as Postgres refuses it. `COMMENT ON TRIGGER` stays refused: its grammar is `<name> ON <table>`.
- SQL Server: `CREATE [OR ALTER] TRIGGER <schema>.<name> ON <schema>.<table or view> …`, in the schema of its table (error 2108 otherwise), with the qualified name `<schema>.<trigger>`. Its body runs to the end of its batch, as a function's does. `ON DATABASE` and `ON ALL SERVER` are refused: a DDL or a logon trigger is not a schema object, and sqlpackage keeps those apart too.
- The checksum covers each token of the statement; a disabled trigger is stale (sqlpackage `IgnoreDmlTriggerState=False`). The README section "Declare a trigger" has the rules of `drift` and `apply`.

> **Design accepted 2026-12-01.** Built on Postgres and SQL Server.

Status: Accepted 2026-12-01 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled that the constructor reads the kind and the name from the head, refuses a head it cannot read, and refuses `IF NOT EXISTS` (2026-12-01). The session chose to require a schema in each name, to refuse `AUTHORIZATION` in a declared schema, and to refuse overloads.

The ledger has one row for each object, keyed by its kind and its qualified name ([ADR 0009](./0009-postgres-and-sql-server-compare-a-checksum-of-each-declared-statement-with-a-ledger-row-and-need-no-dev-database.md)). `drift` must also ask the catalog whether the object exists. Thus the package must know the kind and the name of each statement before it runs one. On SQLite, the dev database gives both, from `sqlite_schema`. On Postgres and SQL Server, there is no dev database, so the package reads them from the words of the statement.

The words before the body of a CREATE statement follow a small grammar on both engines. The package needs only that part, not a parser of the whole statement.

## Decision

1. The constructor reads the head of each statement, after its tokens ([ADR 0010](./0010-a-checksum-covers-the-tokens-of-a-statement-and-comments-and-the-spaces-between-tokens-are-not-drift.md)):
   - Postgres: `CREATE [OR REPLACE] [UNIQUE] TABLE | INDEX | VIEW | SEQUENCE | FUNCTION | PROCEDURE | SCHEMA <name>`, and for an index `… ON [ONLY] <schema>.<table>`.
   - SQL Server: `CREATE [OR ALTER] [UNIQUE] [CLUSTERED | NONCLUSTERED] TABLE | INDEX | VIEW | SEQUENCE | FUNCTION | PROCEDURE | PROC | SCHEMA <name>`, and for an index `… ON <schema>.<table>`.
2. A head that this grammar does not match makes the constructor throw. For example: `CREATE TEMP TABLE`, `CREATE TRIGGER` (later), `CREATE MATERIALIZED VIEW` (later), an `INSERT`.
3. Each name carries its schema. Postgres does not permit a schema in the name of an index, so an index takes the schema of its table. On SQL Server, the name of an index is unique only in its table, so its qualified name is `<schema>.<table>.<index>`. A name with no schema makes the constructor throw.
4. `IF NOT EXISTS` makes the constructor throw. It hides a stale object behind its name, as [sqlite-drift ADR 0004](./0004-a-statement-owns-the-objects-its-create-makes.md) found.
5. A `CREATE SCHEMA` holds only its name. `AUTHORIZATION` and objects in the statement make the constructor throw. A declared schema is thus missing or it fits, and `apply` never drops a schema.
6. Two statements of one kind and one qualified name make the constructor throw. The package does not declare overloads of a function or a procedure.
7. `OR REPLACE` and `OR ALTER` are allowed, and change nothing: `apply` drops a stale object before it makes it.

## Considered Options

- **A full parser of the DDL** (`libpg_query`, the parser of SqlScriptDOM). The package needs four facts of the head. A full parser is a native or .NET dependency for them.
- **Names with no schema, resolved by `search_path` or the default schema.** The same declaration would then name other objects in other sessions. The ledger key would depend on the session.
- **Ask the database for the name after the statement runs.** `drift` must work before any statement runs, with no write.
- **The head, with a schema in each name.** This option was selected.

## Consequences

- A declaration is the same in each session: its names do not depend on `search_path` or on the default schema of the login.
- A package that takes its schema from the host builds its statements with that schema, as `@zukhruf/checkpoint` does today.
- The body of a view or a function can still use names with no schema. The engine resolves them when `apply` runs the statement, as when the host runs it.
- The owner and the grants of a schema are the host's.
- Triggers, materialized views, types and policies wait for a later version.

## Confirmation

- Postgres docs, CREATE INDEX: "No schema name can be included here; the index is always created in the same schema as its parent table."
- SQL Server docs, CREATE INDEX: an index name "must be unique within a table or view, but does not have to be unique within a database".
- The build step tests, for each engine: each head of the grammar gives its kind and qualified name; each refused head throws with the element in its message; `IF NOT EXISTS` throws; a name with no schema throws; two overloads throw.
