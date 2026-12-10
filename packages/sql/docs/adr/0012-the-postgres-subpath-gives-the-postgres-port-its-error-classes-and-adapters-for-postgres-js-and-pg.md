# The Postgres subpath gives the Postgres port, its error classes, and adapters for postgres.js and pg

Status: Accepted 2026-12-10 (backlog #6882).

Amended on 2026-12-10, when mutex, retrieval and schema-drift moved onto the port (plan step 3), twice. First, `mapDriverError(error: unknown): unknown` is exported, named after Prisma's mapDriverError: a host's own adapter over its own driver, which checkpoint ADR 0011 allows, throws the package's classes with it, as both adapters of the package do. An error with the server's `severity` and a SQLSTATE in `code` gives the class of the SQLSTATE: pg's `DatabaseError` and postgres.js's `PostgresError` both have that shape. `ECONNRESET` and `CONNECTION_CLOSED` give `PostgresConnectionClosedError`. Any other value comes back as it is, so an abort's reason stays the caller's. mutex's own pg session (it holds a lease on one client) needs it: schema-drift knows a missing ledger only as `PostgresTableDoesNotExistError`. SQL Server had no export of the kind then; it has one since plan step 3d (ADR 0010). Second, `PostgresParameter` takes a readonly one-dimensional array of the scalars too. pg (`pg/lib/utils.js`, `arrayString`) and postgres.js each send a JavaScript array as a Postgres array literal, so a `float8[]` keeps `NaN`, which JSON cannot carry. retrieval's HNSW walk and keyword match send `text[]`, `int[]`, `float8[]` and `tsquery[]` again, not JSON. The SQL casts the parameter, as `$1::float8[]`. The test `an array goes as a Postgres array` runs on both adapters.

Amended on 2026-12-10 (plan step 3d), three times. First, `mapDriverError` gives `PostgresConnectionClosedError` for two more codes of postgres.js 4.3.0: `CONNECTION_ENDED`, a query after `sql.end()` (`postgres/src/pool.js:81`, `:686`, `:808`), as mssql's `ECONNCLOSED` marks a call on a closed pool (ADR 0013), and `CONNECTION_DESTROYED`, when `sql.end({ timeout })` ran out and destroyed the connections (`pool.js:186`, `:826`; `startup.js:34`). postgres.js also gives `CONNECTION_DESTROYED` with the cause `CANCEL_UNANSWERED` when a cancel got no answer (`query.js:295`, `:300`); that cancel comes from the caller's signal, and the adapter rejects with the signal's reason before the driver's error, so the abort stays the caller's. The tests `a query after postgres.js's end rejects with PostgresConnectionClosedError of CONNECTION_ENDED` and `a query that postgres.js's end destroys when its timeout runs out rejects with PostgresConnectionClosedError of CONNECTION_DESTROYED` run them. Second, a connect of `NodePostgresQueryable` that an abort left behind drops its failure: pg fails a connect with errors that carry no code, as "Connection terminated unexpectedly" (`pg/lib/client.js:204`), and the rethrow from a detached promise was an unhandled rejection that ends the host's process. The test `a connect of NodePostgresQueryable that fails after an abort rejected the call reaches nobody` runs it. Third, `NodePostgresQueryable` takes a pg `Pool` only (`node-postgres-queryable.ts`, its constructor), not a `PoolClient` as the list below says: it borrows a client for each call. A host that holds its own client, or wraps its driver another way, writes its own `PostgresQueryable` adapter and throws `mapDriverError(error)`, as mutex's lease store does.

Amended on 2026-12-10, when the Postgres part was built: a nested `transaction()` joins the outer transaction and makes no savepoint, as on SQL Server ([ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)) and as the copies it replaces already did (elt's two postgres.js adapters, pg-boss's `Db` in deepagents). An inner call that passes `isolationLevel` rejects with a `TypeError`. The contract tests below test the join, not a savepoint. A socket that ends gives `PostgresConnectionClosedError`: pg's `ECONNRESET`, which Prisma's pg adapter also maps, and postgres.js's `CONNECTION_CLOSED`. The table below does not list that class.

Amended on 2026-12-10, after CI run 48570062869 failed schema-drift's abort test with a double release: `NodePostgresQueryable` opens no connection for a signal that already aborted (`signal.throwIfAborted()` before it borrows), and the late connect of a call that aborted while the pool connected drops a failure of its give-back too, which throws when the host ended its pool first (pg-pool/index.js:27).

Amended on 2026-12-10 (#7839): `./postgres` exports `quoteIdentifier(name: string): string`, the twin of the SQL Server one ([ADR 0011](./0011-quote-identifier-doubles-each-closing-bracket-as-quotename-does-and-refuses-a-name-over-128-characters.md)), by Ezz's ruling. It gives `"` + `name` with each `"` doubled + `"`, as pg's `escapeIdentifier` does; pg is an optional peer, so the package cannot import it for a postgres.js host. A name over 63 bytes in UTF-8 throws a `RangeError`: Postgres keeps only NAMEDATALEN-1 = 63 bytes of an identifier and cuts a longer one with only a NOTICE ([Identifiers and Key Words](https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-IDENTIFIERS)), so two long names that share their first 63 bytes would name one object. The limit counts bytes, not characters, so a name of 63 characters with one 2-byte character is refused. The Postgres copies switch to it: checkpoint's Postgres store, mutex's Postgres store, schema-drift's Postgres declaration and retrieval's Postgres path. The SQLite copies keep their own quoting, since SQLite has no such limit. The tests `quoteIdentifier refuses a name over 63 bytes` and `a quoted name of 63 bytes with a " is the name of the table that Postgres makes` run it.

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

The adapter from a Postgres driver to zukhruf's `PostgresSession` port is in 5 production places in 3 repos (report `sqlserver-client-name-and-leaders.md`, section 4):

1. elt `packages/destinations/postgresql/src/postgres-checkpoint-session.ts:18` `postgresSession(sql)`, postgres.js.
2. elt the same file `:40` `checkpointSession(sql, transaction)`, a reserved postgres.js connection.
3. deepagents `packages/agent/src/plugins/schedules/scheduled-tasks.ts:125`, pg-boss `Db`.
4. deepagents `packages/context/src/lib/store/postgres-store-database.ts:31`, pg `Pool`.
5. zukhruf `packages/mutex/src/lock-stores/postgres/postgres-store.ts:64` `checkedThrough`, mutex's own port.

It is past strike 3. The port type is copied 3 times (#6882). Unlike SQL Server, the host owns its Postgres driver: the hosts use postgres.js and pg, which are maintained clients.

## Decision

- `./postgres` gives `PostgresQueryable`: `query` and `transaction`, the shape of `SqlServerQueryable` ([ADR 0002](./0002-a-store-takes-a-queryable-port-of-query-and-transaction-and-a-store-that-only-reads-picks-query.md)). A parameter is positional (`$1`).
- It gives `PostgresError`, the base class of every error that Postgres sent, with `sqlState`, `cause` and `isTransient` from Npgsql's list (`PostgresException.IsTransient`, `src/Npgsql/PostgresException.cs:205`).
- Each kind is a subclass, as on SQL Server ([ADR 0010](./0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)). The kind names and the SQLSTATEs are the ones Prisma's pg adapter maps (`@prisma/adapter-pg` 7.10.1 `dist/index.mjs:419-535`):

  | Class                                        | SQLSTATE     | Prisma kind                     |
  | -------------------------------------------- | ------------ | ------------------------------- |
  | `PostgresLengthMismatchError`                | 22001        | `LengthMismatch`                |
  | `PostgresValueOutOfRangeError`               | 22003        | `ValueOutOfRange`               |
  | `PostgresInvalidInputValueError`             | 22P02        | `InvalidInputValue`             |
  | `PostgresUniqueConstraintViolationError`     | 23505        | `UniqueConstraintViolation`     |
  | `PostgresNullConstraintViolationError`       | 23502        | `NullConstraintViolation`       |
  | `PostgresForeignKeyConstraintViolationError` | 23503        | `ForeignKeyConstraintViolation` |
  | `PostgresRestrictViolationError`             | 23001        | `RestrictViolation`             |
  | `PostgresDatabaseDoesNotExistError`          | 3D000        | `DatabaseDoesNotExist`          |
  | `PostgresDatabaseAccessDeniedError`          | 28000        | `DatabaseAccessDenied`          |
  | `PostgresAuthenticationFailedError`          | 28P01        | `AuthenticationFailed`          |
  | `PostgresTransactionWriteConflictError`      | 40001, 40P01 | `TransactionWriteConflict`      |
  | `PostgresTableDoesNotExistError`             | 42P01        | `TableDoesNotExist`             |
  | `PostgresColumnNotFoundError`                | 42703        | `ColumnNotFound`                |
  | `PostgresDatabaseAlreadyExistsError`         | 42P04        | `DatabaseAlreadyExists`         |
  | `PostgresTooManyConnectionsError`            | 53300        | `TooManyConnections`            |

  A SQLSTATE that maps to no kind gives the base class `PostgresError`.

- It gives two adapters that turn a host's driver into the port: `PostgresJsQueryable` over a postgres.js `Sql`, and `NodePostgresQueryable` over a pg `Pool` or `PoolClient`. They take the host's driver object, so `./postgres` imports no driver at run time; `postgres` and `pg` are optional peers ([ADR 0001](./0001-one-package-zukhruf-sql-gives-the-sql-server-and-postgres-ports-and-clients-under-an-engine-subpath.md)).
- An adapter maps the driver's error to `PostgresError` or its kind, and an abort to `signal.reason`.

## Considered Options

- **The port and the adapters in this package.** Chosen. Past strike 3, and the adapters are in 3 repos, so the code goes to zukhruf. Drizzle ships `drizzle-orm/node-postgres` and `drizzle-orm/postgres-js` in one package with the drivers as optional peers (drizzle-orm 0.45.4 exports).
- **A Postgres client of our own, as on SQL Server.** postgres.js and pg are maintained clients that the hosts already use; the SQL Server reasons (no reset, a hidden limit, no signal on a borrow) are mssql's, not theirs.
- **The port only, and each host keeps its adapter.** It keeps the 5 copies.
- **One class with a SQLSTATE, as Npgsql.** Ezz's ruling for SQL Server applies here too ([ADR 0010](./0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)).

## Consequences

- elt's adapters (1, 2) and deepagents' pg adapter (4) become `new PostgresJsQueryable(sql)` and `new NodePostgresQueryable(pool)`.
- deepagents' pg-boss adapter (3) adapts pg-boss's `Db`. Whether one package adapter serves it is not proven: it depends on whether the host's transaction gives a driver client (report `sqlserver-client-name-and-leaders.md`, Open).
- mutex's own `PostgresSession` (a `PoolClient` shape with `release`) stays ([ADR 0002](./0002-a-store-takes-a-queryable-port-of-query-and-transaction-and-a-store-that-only-reads-picks-query.md)).
- The elt ledger `docs/copied-checkpoint-adapters.md` and the deepagents copies go.

## Confirmation

- The 5 places and their files: report `sqlserver-client-name-and-leaders.md`, section 4.
- Npgsql `src/Npgsql/PostgresException.cs:205` (`IsTransient`), fetched with `gh api`.
- Prisma `@prisma/adapter-pg` 7.10.1 `dist/index.mjs:419-535` (`mapDriverError`), `:548-561` (`mapSocketError`), npm pack.
- The tests to write: each adapter passes one contract test of the port (a query, a commit, a rollback, a savepoint, an abort); a duplicate key rejects with `PostgresUniqueConstraintViolationError` and `sqlState` 23505.
