# `MysqlStore`, `MariadbStore` and `SqliteStore` stay outside `@zukhruf/database`

Status: Accepted 2026-12-18 (backlog #9184).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as proposed"); the researcher of that session drafted the design. The brief of #9184 asked whether these three stores fall under root ADR 0016. The paper is [docs/paper/README.md](../paper/README.md).

- `MysqlStore` and `MariadbStore` hold a user lock (`GET_LOCK`) on a session of their own, through `SessionLockStore`, as `PostgresStore` holds an advisory lock. Each takes `connect` and the name of a token object that the host made (`table` on MySQL, `sequence` on MariaDB). They have public constructors and no static member, and run no DDL.
- `SqliteStore` keeps one SQLite file for each key in a directory, and holds the file's lock (`FileLock` of `@zukhruf/fs`) with a holder record beside it. It keeps no table and no row, and opens no database of the host.

## Decision

1. **`MysqlStore` and `MariadbStore` do not change until `@zukhruf/sql`, `@zukhruf/schema-drift` and `@zukhruf/database` have a MySQL engine.** Then they move as ADR 0048 and ADR 0049 move `PostgresStore`: a database, a provisioned token object under a fixed name, and a session from the database. #7003 tracks the schema-drift engine.
2. **`SqliteStore` does not change.** It is a file lock store: a `SqliteDatabase` is one connection to one file that the host chose, and the store needs one file for each key.

## Considered Options

- **Move MySQL and MariaDB now, over a database of their own inside the mutex.** It would build in the mutex what `@zukhruf/database` owns, for an engine that `@zukhruf/sql` does not have.
- **`SqliteStore` over a `SqliteDatabase`, with one lock row for each key.** A different store: SQLite has no lock that ends with a session other than the file's own, so it would be a lease table, with polling, and with a host-chosen file.

## Consequences

- `MysqlStore` and `MariadbStore` keep the host-named objects that ADR 0043, point 8 left them. No repo outside zukhruf imports them (a `git grep` of 53 repos under `~/Desktop`, 2026-12-18).
- `SqliteStore` keeps its callers (agent-backlog, sdk-it, deepagents).

## Confirmation

- `MysqlStore`, `MysqlStoreOptions.table` of `src/lock-stores/mysql/mysql-store.ts`; `MariadbStore` of `src/lock-stores/mariadb/mariadb-store.ts`; `SqliteStore` of `src/lock-stores/sqlite/sqlite-store.ts`; `FileLock` of `packages/fs/src/file-lock.ts`.
- `packages/sql/src` has the subpaths `postgres`, `sqlite` and `sqlserver` only; `@zukhruf/database` exports `SqliteDatabase`, `PostgresDatabase` and `SqlServerDatabase` only.
