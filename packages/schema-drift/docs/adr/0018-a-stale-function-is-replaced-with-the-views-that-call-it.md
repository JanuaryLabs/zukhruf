# A stale function is replaced with the views that call it

Status: Accepted 2026-12-02 (backlog #2625). Amended 2026-12-03 (#7060, step a): on Postgres, the triggers that execute a stale function are dropped before it and made again after it.

Amendment (#7060): a declaration can now declare a trigger, and deepagents' notify triggers execute declared functions. A stale function (another channel in its body, or no ledger row after an earlier release made it) then made `apply` fail with `2BP01`. So, on Postgres, before `apply` drops a stale function, it also reads the triggers that execute it (`pg_trigger.tgfoid`, not internal) with their tables and `pg_get_triggerdef`, and drops them. After the function and its views are made, a trigger that the declaration does not declare is made again from its definition; a declared trigger is made from its statement at its own place in the declaration. A SQL Server DML trigger cannot be schema-bound, so it never stopped the drop.

Decision-makers: the session ab798a6e, from elt's failure on a warehouse and the probes below. Ezz asked that a stale function be handled as a stale table is (2026-12-02).

[ADR 0012](./0012-keep-rows-rebuilds-a-stale-table-and-replace-drops-and-makes-each-stale-object.md) replaces a stale function with a plain drop: `DROP FUNCTION`, then its statement. elt's marts views call `_warehouse._elt_unversioned()`. The first `apply` on an old warehouse finds the function stale (it has no ledger row), and Postgres refuses the drop with `2BP01`: "cannot drop function … because other objects depend on it". SQL Server refuses it with error 3729 when a schema-bound view calls the function.

A probe on the SQL Server of `@zukhruf/testing/sqlserver` (2026-12-02) found that a computed column and a `DEFAULT` that call a function also make `DROP FUNCTION` fail with 3729 ("Cannot DROP FUNCTION 'dbo.one' because it is being referenced by object …"). Postgres records the same dependencies for a default, a `CHECK`, an index expression and a trigger.

## Decision

1. Before `apply` drops a stale function, it reads the views that call it, and the views that read those, from the catalog: on Postgres from `pg_depend` and `pg_rewrite`, starting at the function in `pg_proc`; on SQL Server from `sys.sql_expression_dependencies`. These are the queries that read the views of a stale table.
2. On Postgres, it drops those views. On SQL Server, it drops the schema-bound ones; a view that is not schema-bound does not stop the drop.
3. It drops the function and makes it from its statement.
4. It makes the views again, the views that others read first: a declared view from its statement, any other view from the definition that it read before the drop. On SQL Server, it runs `sp_refreshview` on each view that is not schema-bound.

## Considered Options

- **`CREATE OR REPLACE FUNCTION`**, as pg-schema-diff alters a function: its `Alter` runs the function's definition from `pg_get_functiondef`, which says `CREATE OR REPLACE` (`pkg/diff/function_sql_vertex_generator.go:60-67`, `:81-83`). The views keep pointing at the function, but Postgres refuses a new return type or new argument names, and the declared statement need not say `OR REPLACE`.
- **`DROP FUNCTION … CASCADE`.** It drops the views with no record of them, as ADR 0012 rejects for tables.
- **Drop and make the views that call the function, as for a stale table.** This option was selected.

## Consequences

- An undeclared view that `apply` makes again loses its grants and its comments, as after a table rebuild.
- A default, a `CHECK`, a computed column or an index expression that calls a stale function still makes `apply` fail with the error of the database (`2BP01`, 3729), and the transaction rolls back. A trigger no longer does (amendment above). A host that needs one of them on a declared function drops it before `apply` and makes it after.
- A function that another function calls with `SCHEMABINDING` on SQL Server still makes `apply` fail.

## Confirmation

- The red tests, run on 2026-12-02 before the fix: Postgres `apply` failed with `2BP01`, SQL Server with 3729 on `DROP FUNCTION 'dbo.version'` ("being referenced by object 'versions'").
- The green tests: `a stale function that views read is replaced, and the views read the new function: an old database with no ledger` and `a declared view that reads a stale function is made from its statement, with its declared comment, and the declaration fits` (Postgres), and `a stale function that a schema-bound view calls is replaced, and the views read the new function: an old database with no ledger` (SQL Server). Each was mutation-proved (the report of the session ab798a6e, 2026-12-02). The amendment: `a stale function that a declared trigger and an undeclared trigger execute is replaced, and both triggers execute the new function` (Postgres), which fails with `2BP01` when apply does not drop the triggers first (a mutant of `#function`, 2026-12-03).
