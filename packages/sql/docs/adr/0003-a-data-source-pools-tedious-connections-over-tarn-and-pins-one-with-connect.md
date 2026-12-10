# A data source pools tedious connections over tarn, and pins one with connect

Superseded in part on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): the data source is built on mssql's `ConnectionPool`, not on tedious connections over tarn, and `connect()` and `SqlServerConnection` go. The constructor takes mssql's config without the settings that the package forces, so the options table and the access-token callback go.

Status: Accepted 2026-12-10 (backlog #6882).

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

A store needs two things from a host: a statement that runs on any connection, and a session that keeps `#temp` tables, `SET` options and an applock between statements. mssql gives no public type for one connection: `Request` and `Transaction` take a pool. elt made its pinned session from an mssql pool of one connection, and that pool logged in again without telling the caller (elt #7707, #7665; report `sqlserver-driver-runtime-root-cause.md`, G1). 12 places in 4 repos make their own pool, each with its own settings (report `sqlserver-driver-runtime-root-cause.md`, Q3).

## Decision

- `SqlServerDataSource` is a pool of tedious connections over tarn. The pattern is Object Pool.
- It implements `SqlServerQueryable`. A `query` borrows a connection for one statement. A `transaction` borrows one for its length.
- `connect({ signal })` gives a pinned `SqlServerConnection` ([ADR 0005](./0005-a-connection-is-one-session-and-when-the-server-ends-it-the-next-call-rejects-and-it-never-logs-in-again.md)), as Go's `DB.Conn(ctx)` does.
- `[Symbol.asyncDispose]` closes every connection.
- The constructor options:

  | Option                   | Default  | Reason                                                                                           |
  | ------------------------ | -------- | ------------------------------------------------------------------------------------------------ |
  | `server`                 | required |                                                                                                  |
  | `port`                   | `1433`   | the SQL Server default port                                                                      |
  | `database`               | required |                                                                                                  |
  | `authentication`         | required | a SQL login, or an access-token callback (Entra)                                                 |
  | `encrypt`                | `true`   | tedious's default                                                                                |
  | `trustServerCertificate` | `false`  | tedious's default; text2sql #134                                                                 |
  | `maxConnections`         | `10`     | the mssql and Knex default                                                                       |
  | `connectTimeout`         | `15000`  | [ADR 0008](./0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md) |

- `port` defaults to 1433 and `database` is required. The login limit keeps tedious's name and unit, `connectTimeout` in milliseconds.
- The constructor does not log in. The first borrow does, as Go's `sql.Open` opens no connection and tarn starts with `min: 0`.

## Considered Options

- **Three types: data source, connection and transaction.** Chosen. Go (`DB`, `Conn`, `Tx`), Npgsql (`NpgsqlDataSource` → `NpgsqlConnection` → `NpgsqlTransaction`, `src/Npgsql/NpgsqlDataSource.cs:19`), Prisma, postgres.js (`sql`, `sql.reserve()`, `sql.begin`) and Kysely (`Driver.acquireConnection` → `DatabaseConnection`) do this (report `sqlserver-client-name-and-leaders.md`, table 3a).
- **The pool hidden behind the connection, as SqlClient does.** SqlClient keys its pool by the connection string and has no data-source type (`sqlclient-ref.cs:567` has only `DbDataSourceEnumerator`). A store then cannot get a pooled queryable and a pinned one from one object.
- **mssql's `ConnectionPool`.** It never resets a session, cuts each request at 15 s and runs `SELECT 1` on each borrow (report `sqlserver-client-npm-verdict.md`, row mssql). A pool of one still logs in again without telling the caller.
- **`generic-pool` or an own pool.** tarn is the pool of Kysely and Knex over tedious, and its pending acquire has `abort()` ([ADR 0008](./0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)).

## Consequences

- Change 2 that callers see: a host's hand-written `sqlServerSession(pool)` over mssql becomes `new SqlServerDataSource({ … })`, which the host passes to the store as it is.
- tarn's borrow limit cannot be turned off: `opt.acquireTimeoutMillis` is OR-ed with 30000, so 0 becomes 30 s (`tarn/dist/Pool.js:72`). The data source sets `2_147_483_647` ms, and the caller's signal ends the wait ([ADR 0008](./0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)).
- Entra authentication with an access-token callback is in the first version. The leaders report lists the Entra token callback as "later"; the spec puts it in the constructor options.

## Confirmation

- [database/sql](https://pkg.go.dev/database/sql): `DB.Conn` "Queries run on the same Conn will be run in the same database session".
- [DbDataSource](https://learn.microsoft.com/en-us/dotnet/api/system.data.common.dbdatasource); npgsql `src/Npgsql/NpgsqlDataSource.cs:19`.
- The probe of 2026-12-10 (SQL Server 2025 CU11 17.0.5075.4, tedious 20.4.1): an mssql pool of 1 leaks `SET LOCK_TIMEOUT` and a `#temp` table, and a later transaction sees them on the same SPID 66.
