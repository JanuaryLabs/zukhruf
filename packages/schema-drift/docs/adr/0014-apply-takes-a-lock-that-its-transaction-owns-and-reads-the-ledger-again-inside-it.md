# Apply takes a lock that its transaction owns, and reads the ledger again inside it

> **Design accepted 2026-12-01.** Built on Postgres; the SQL Server path has no code yet.

Status: Accepted 2026-12-01 (backlog #2625).

Decision-makers: Ezz, with the session ab798a6e. Ezz ruled a lock that the transaction owns, a second read of the ledger inside it, and no lock for `drift` and `check` (2026-12-01). The session chose the key of the Postgres lock.

Two hosts can apply one declaration at the same time, for example two replicas that start together. Both read the ledger, both find a table stale, and both rebuild it. The second rebuild fails, or rebuilds a table that the first made fit. The leaders lock the apply only:

- Flyway: `pg_try_advisory_xact_lock` in a transaction (`PostgreSQLAdvisoryLockTemplate.java:101`), and `sp_getapplock` with `@LockMode = 'Exclusive'` (`SQLServerApplicationLockTemplate.java:66`).
- EF Core 9: `sp_getapplock @Resource = '__EFMigrationsLock', @LockOwner = 'Session', @LockMode = 'Exclusive'` (`SqlServerHistoryRepository.cs:169`), and `LOCK TABLE … IN ACCESS EXCLUSIVE MODE` on Npgsql.
- golang-migrate: `SELECT pg_advisory_lock($1)` (`database/postgres/postgres.go:241`).

A lock that a session owns stays when the host's driver returns the connection to its pool with no unlock. A lock that the transaction owns ends with the commit or the rollback, also when the process dies.

## Decision

1. `apply` takes the lock of the package as the first statement of its transaction:
   - Postgres: `SELECT pg_advisory_xact_lock(<key>)`. The key is a constant `bigint`: the first 8 bytes of the SHA-256 of `'@zukhruf/schema-drift'`, written in the code.
   - SQL Server: `EXEC sp_getapplock @Resource = N'@zukhruf/schema-drift', @LockMode = 'Exclusive', @LockOwner = 'Transaction'`. A result below 0 throws.
2. Inside the lock, `apply` reads the ledger and the catalog again, and works from that read.
3. `drift` and `check` take no lock. They only read.
4. The lock has no time limit of its own. It waits as long as the database and the session let it wait.

## Considered Options

- **A lock that the session owns**, as EF Core and golang-migrate. A pooled connection can keep it after a failure.
- **No lock, and rely on the errors of the second apply.** A second rebuild of a table that fits copies its rows for nothing, and a `CREATE` of an object that the first made fails.
- **A lock for each declaration.** Two declarations can share a ledger table and touch one dependent view. One lock for the database is simpler and costs only a short wait.
- **`@zukhruf/mutex`.** The lock must live in the transaction of the DDL, on the same connection. A mutex of another store does not roll back with it.
- **A lock that the transaction owns, for all of `apply`.** This option was selected.

## Consequences

- Two `apply` calls on one database run one after the other. The second finds the drift `fits` and does nothing.
- The key of the Postgres lock is one number in the advisory-lock space of the database. A host that uses the same number for its own lock waits on `apply`.
- `check` in the open of a package does not wait on an `apply`. It reads the state before the commit of the `apply`.

## Confirmation

- Flyway `flyway-database-postgresql/…/PostgreSQLAdvisoryLockTemplate.java:101`, `flyway-sqlserver/…/SQLServerApplicationLockTemplate.java:66`.
- EF Core `src/EFCore.SqlServer/Migrations/Internal/SqlServerHistoryRepository.cs:169`.
- golang-migrate `database/postgres/postgres.go:241`.
- The build step tests, on each engine: two `apply` calls at the same time on a stale database end with one rebuild and the drift `fits`; `check` during an `apply` does not wait.
