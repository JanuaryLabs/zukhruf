# SQL Server full-text DDL runs outside the transaction of apply, each statement under a session lock that it releases itself

Status: Accepted 2026-12-10 (backlog #7139).

Decision-makers: Ezz, who saw the design and ruled "Fail loudly" for a server without Full-Text Search (2026-12-10); the session c861d842, from the probes and the leaders below.

deepagents' `SqlServerContextStore.open` makes a full-text catalog and a full-text index at run time, the last run-time DDL of its stores. A declaration could not name them: the head reader knew no `FULLTEXT` kind, and `apply` runs every statement in one transaction (ADR 0012, ADR 0014). SQL Server refuses all seven full-text statements inside a user transaction with error 574 (probed on SQL Server 2025 CU11: `CREATE`, `DROP` and `ALTER` of a catalog and of an index). Three more facts shape the design:

- A catalog has no schema: `CREATE FULLTEXT CATALOG app.c` is error 102. A table has at most one full-text index, and the index has no name of its own (`sys.fulltext_indexes` has no `name` column).
- A key index cannot be dropped while a full-text index uses it (7613), and a catalog cannot be dropped while an index is in it (7668).
- `DROP TABLE` of a table with a full-text index drops the index with it, also inside a transaction, so a table that `apply` replaces or rebuilds loses its full-text index.

The leaders run full-text DDL outside the migration transaction: EF Core 11 ends each such command with `suppressTransaction: true` (`SqlServerMigrationsSqlGenerator.cs:1105`), and Flyway runs a migration with a full-text statement with no transaction (`SQLServerParser.java:101-104`). Both hold a session lock across the steps on a pinned connection. A host of `@zukhruf/sql` has no pinned connection, and mssql does not reset a pooled session (`@zukhruf/sql` ADR 0013), so a session lock must not outlive the call that takes it.

## Decision

1. The SQL Server head reader takes two kinds: `CREATE FULLTEXT CATALOG <name>`, whose name has no schema, and `CREATE FULLTEXT INDEX ON <schema>.<table> (<columns>) KEY INDEX <index> [ON <catalog>] …`. `ObjectKind`, shared by every engine, gains `'fulltext catalog'` and `'fulltext index'`. The report and the ledger name a catalog by its name and an index by its table.
2. `drift` and `check` read presence from `sys.fulltext_catalogs` and `sys.fulltext_indexes`, with the ledger checksum and owner, in the same one query as for every other kind.
3. `apply` keeps its transaction, unchanged, for every other statement. Full-text DDL runs in two steps outside it:
   - Before the transaction, `apply` reads the drift, refuses an object that another declaration owns, and drops each full-text index that is stale, or whose catalog or key index is stale, and each full-text index and catalog that its `name` owns and no longer names, with their ledger rows.
   - A stale catalog cannot drop while an index is in it (7668), so a declared full-text index whose declared catalog is stale is dropped first, and made again after the commit. A key index cannot drop while a full-text index uses it (7613), so a declared full-text index whose declared key index is stale is dropped first too. The transaction then replaces the key index.
   - A full-text index or catalog that the `name` owns and the declaration no longer names is a leftover. It is dropped before the transaction, the index before the catalog, each with its ledger row, so the transaction's removal of leftovers (ADR 0002) skips the full-text rows.
   - After the commit, it reads the catalog again and makes each missing or stale catalog, then each missing or stale index, with its ledger row. A table that the transaction replaced or rebuilt has lost its index, and this step makes it again.
4. Each of these statements is one `query`: `sp_getapplock @Resource = N'@zukhruf/schema-drift', @LockMode = 'Exclusive', @LockOwner = 'Session'`, then `BEGIN TRY` the DDL and the ledger row, `sp_releaseapplock` `END TRY BEGIN CATCH sp_releaseapplock; THROW END CATCH`. The lock is the lock of the package, so a full-text step waits for another `apply` and its transaction. Inside the lock, the step after the commit makes an object only when it still does not fit, as `apply` reads the ledger again inside its transaction (ADR 0014).
5. On a server without Full-Text Search, `apply` rejects with SQL Server's own error 7609 ("Fail loudly"). There is no skip, no fallback, and no `IsFullTextInstalled` check in front.
6. Population is asynchronous. `check` does not wait for it.

## Considered Options

- **Run the DDL inside the transaction.** Error 574 for every full-text statement (probed).
- **Commit the transaction before each full-text statement and open a new one after it**, as EF Core does. The declaration would no longer apply in one transaction, and a failure would leave a half-applied declaration for every kind, not only for the full-text ones.
- **A session lock held across all of `apply`**, as Flyway and EF Core hold it. ADR 0014 rejected it: a pooled session keeps it after a failure, and `@zukhruf/sql` ADR 0013 forbids a session lock across calls.
- **Skip full-text DDL on a server without Full-Text Search**, as deepagents does today. Ezz ruled against it: a declared object that `apply` cannot make is an error.
- **Two steps outside the transaction, each statement under a session lock that it releases itself.** This option was selected.

## Consequences

- A host's exhaustive switch over `ObjectKind` no longer compiles until it handles the two kinds, as when `'comment'` came (ADR 0017).
- `apply` sends one query more on a database that fits, five instead of four: the read before the transaction. It costs one round trip for each `apply`, and every declaration pays it, also one that declares no full-text statement: a release that removed its full-text index needs that read to find the leftover and drop it before the transaction (Ezz: "Accept 5", 2026-12-10).
- Between the commit and the step after it, a `check` can see a full-text index missing. A failure in the step after the commit leaves the transaction's work committed and the full-text object missing or stale; the next `apply` makes it.
- A query that the host's driver cancels (a signal, a timeout) ends the statement without its `CATCH`, so its session keeps the lock until the session closes or the driver resets it.
- The full-text index of a table that the declaration does not name, or that another declaration owns, is not dropped before the transaction. A stale key index under it still fails with 7613.
- A search right after `apply` can miss rows: SQL Server fills the index in the background.

## Confirmation

- The probes of 2026-12-10 on SQL Server 2025 CU11 with and without Full-Text Search: 574 inside a transaction, 7613, 7668, 7609, and no lock left after a success or a failure of the one-statement lock (`~/.claude/scratch/research/sqlserver-2026-12-10/schema-drift-sqlserver-fulltext.md`).
- The tests of `sqlserver-declaration.test.ts` on the SQL Server 2025 image with Full-Text Search: `apply` makes a catalog and an index and `check` passes; `drift` reports a missing and a stale index; a stale key index is replaced with its full-text index; a table that `apply` makes again gets its index back; a removed index and catalog are dropped; a failing statement leaves no application lock; and, on the image without Full-Text Search, `apply` rejects with 7609.
