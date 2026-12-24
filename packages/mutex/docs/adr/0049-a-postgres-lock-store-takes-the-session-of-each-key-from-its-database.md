# A Postgres lock store takes the session of each key from its database

Amended on 2026-12-25 (#10138): `@zukhruf/mutex/mysql` and `@zukhruf/mutex/mariadb` export `SessionLockStore`, its options and its dialect as types only, because the public types of `MysqlStore` and `MariadbStore` use them and a consumer must be able to name them; the class itself stays inside the package, so no consumer can construct or extend it, and `PostgresStore` still does not show it.

Amended on 2026-12-18 (#9184, as built): `isHeld` and the provision borrow a client of the same pool for one statement, so a pool of `max: N` holds at most N - 1 keys while a holder check or a provision runs; the Confirmation's "answers isHeld with no free slot" does not hold. Size the pool for one statement beside the held keys.

Status: Accepted 2026-12-18 (backlog #9184).

Amended on 2026-12-18 by sql ADR 0019 and database ADR 0004 (#9192), which decide the types that point 4 left open: the port is `PostgresDataSource`, which lends a `PostgresConnection`; `reserve` compiles only on a `PostgresDatabase<PostgresDataSource>`, so the store takes that type; and a transaction's work gets a `PostgresDatabaseTransaction`, which has no `reserve`, so a store is never built over a transaction.

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as proposed"), and ruled that `@zukhruf/sql` and `@zukhruf/database` add a `reserve()` first; the researcher of that session drafted the design. Root ADR 0016, Consequences: "`@zukhruf/mutex` keeps its session ports for the locks that a session owns; it takes a session from the database for them." The paper is [docs/paper/README.md](../paper/README.md).

`PostgresStore` holds a session-level advisory lock (`pg_advisory_lock`) for each key, on a session of its own ([ADR 0022](./0022-a-database-lock-store-takes-its-session-from-the-caller.md)): the lock ends with its session, Postgres grants a lock again to a session that already holds it, and a session runs one query at a time. A cancel destroys the waiting session ([ADR 0023](./0023-a-postgres-waiter-is-cancelled-by-closing-its-session.md)). The store gets each session from the host's `connect()`, typed by its own `PostgresSession` (a pg `PoolClient` fits), and listens to its `error` and `end`.

`PostgresDatabase` gives only `queryable`, a `PostgresQueryable` of `@zukhruf/sql` with `query` and `transaction`. Neither lends a connection to one caller. `@zukhruf/sql` once said that "a store needs two things from a host: a statement that runs on any connection, and a session that keeps `#temp` tables, `SET` options and an applock between statements" (sql ADR 0003), and later dropped its SQL Server `connect()` (sql ADR 0013). On Postgres a host can wrap a reserved postgres.js connection in `PostgresJsQueryable` (sql ADR 0014), and elt builds a `PostgresDatabase` over one (`PostgresDestination.load` of elt `packages/destinations/postgresql/src/postgres-destination.ts`, over the connection that `PostgresLoad.open` of `postgres-load.ts` reserves).

## Decision

1. **`@zukhruf/sql` and `@zukhruf/database` add a `reserve()` that lends one Postgres connection to one caller**, as postgres.js's `sql.reserve()` and pg's `pool.connect()` do. The two packages lack this verb, so it is a gap of theirs: it is built there first, in the @zukhruf/sql and @zukhruf/database reserve item (#9192), and this store moves after it ships.
2. **The store takes each session from `database.reserve({ signal })`.** The callers of one key in one process still line up in memory first, so one session serves one key in one process. `SessionLockStore` and its dialect stay inside the package; `PostgresStore` no longer shows `extends SessionLockStore<PostgresSession>` in its public type.
3. **The session is a type of `@zukhruf/sql`, not of the mutex:** a `PostgresQueryable` that can tell when its connection ended, give the connection back to its pool (for a session that holds nothing) and close it (so the server drops its locks). The store keeps today's duties on it: `SET statement_timeout = 0; SET lock_timeout = 0` before the wait, `RESET` before the release, a close after a cancel, a failed release or a lost lease.
4. **`reserve` exists only where it can work, by type.** A database over one reserved connection, as elt's, cannot lend a second session, so it does not compile as the store's database; a database bound to a transaction reserves from its root's pool. The exact types (the paper sketches a `PostgresPool` port, and `PostgresDatabase` generic over its queryable) are the reserve item's to decide.
5. **`isHeld` runs one `query` on `database.queryable`.** It reads `pg_locks` for the current database, which any session can, so it no longer takes a session of its own.
6. **The mint (`nextval`) stays on the key's session**, as now.

## Considered Options

- **Keep the host's `connect`, beside the database.** The host would pass the pool twice, once as a queryable and once as `connect`, and nothing would make them the same database; the session type of the mutex would stay a second port to the same driver.
- **Transaction-scoped locks: `pg_advisory_xact_lock` in `database.transaction(work)`, with the work held open until the release.** No new verb, and it works behind PgBouncer's transaction pooling, as DistributedLock's `UseTransaction` documents (`PostgresConnectionOptionsBuilder.UseTransaction`, DistributedLock at 7dc378ab) and River does for its unique inserts (`PGAdvisoryXactLock`, `riverdriver/river_driver_interface.go`, v0.51.3). Rejected by Ezz on 2026-12-18: it keeps a transaction open for the whole critical section, and its effect on the xmin horizon is unproven. Beside that, a host's `idle_in_transaction_session_timeout` ends such a transaction; a cancel needs a second connection for `pg_cancel_backend` (ADR 0023 chose a close because it needs none); and on a database over one reserved connection every transaction waits for the one before, so a holder of one key that takes another deadlocks.
- **A `reserve` that throws at run time on a database that cannot lend.** An illegal state that the types can rule out.
- **One session for every key, multiplexed, as DistributedLock's `UseMultiplexing`.** ADR 0022 rejected it: Postgres grants a lock again to its holder session, so two keys with one lock number would both be granted.

## Consequences

- The reserve item (#9192) ships in `@zukhruf/sql` and `@zukhruf/database` before this store moves; elt's database over a reserved connection keeps compiling, as a database that the lock store does not take.
- The host's pool must still have room for one session for each key that the process holds or waits for (#4904), but no longer for a holder check.
- Connect and mint failures reach the caller as the error classes of `@zukhruf/sql`, not as raw `pg` errors (part of #4905).
- The test subject's silently reconnecting session becomes a pool of the test whose `reserve` gives it.
- ADR 0022 is superseded for Postgres where it says the caller gives `connect` and the store types the session; its reasons for one session per key stand.

## Confirmation

- `PostgresSession`, `PostgresStoreOptions.connect` and `PostgresStore` of `src/lock-stores/postgres/postgres-store.ts`; `SessionLockStore`, `OwnedSession` and `KeySession` of `src/lock-stores/session/session-lock-store.ts`.
- `PostgresQueryable` of `packages/sql/src/postgres/postgres-queryable.ts` (only `query` and `transaction`); `PostgresDatabase` of `packages/database/src/postgres/postgres-database.ts` (only `queryable`, `transaction`, `provision`).
- Leaders that take a session from the host's pool for a session-level lock: golang-migrate's Postgres driver takes `instance.Conn(ctx)` from the host's `*sql.DB`, then runs `pg_advisory_lock` on it (`database/postgres/postgres.go`, v4.20.1); Go's `DB.Conn` "returns a single connection … Every Conn must be returned to the database pool after use" (`src/database/sql/sql.go`, go1.25.0); DistributedLock's `PostgresDistributedLock(key, DbDataSource)` (`PostgresDistributedLock.cs`); postgres.js `sql.reserve()` (README, v4.3.0); pg's `pool.connect()`.
- To prove when built: the session and pool groups of the lock-store contract pass for `PostgresStore` over `PostgresDatabase(new NodePostgresQueryable(pool))`; a pool of `max: N` holds `N` keys and answers `isHeld` with no free slot.
