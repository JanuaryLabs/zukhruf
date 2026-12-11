# A SQL Server error is a class per kind, under one base class that carries the server number

Superseded in part on 2026-12-10 by [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): the package maps mssql's `RequestError`, `TransactionError` with `EABORT`, and `ConnectionError` with `ESOCKET` or `ECONNCLOSED` to these classes. mssql's classes never leave the package.

Status: Accepted 2026-12-10 (backlog #6882).

Amended on 2026-12-10, when retrieval moved onto the port (plan step 3): the class and the number come from the first error of a statement. SQL Server can answer one statement with several errors, as 1505 "duplicate key" and then 1750 "could not create constraint or index", or 102 near `APPROXIMATE` and then 156 on SQL Server 2025. mssql rejects with the last one and keeps the earlier ones, in the server's order, in `precedingErrors` (`mssql/lib/tedious/request.js:625-627`). SqlClient's `SqlException.Number` is the number of `Errors[0]`, and the first error is the cause, as the package already reads for a refused login (4060 before 18456). So `number`, `state`, `severity`, `procedure`, `lineNumber`, the message and the class are those of the first error. The others stay reachable on `cause`: it is mssql's `RequestError` of the last error, and its `precedingErrors` holds the earlier ones, so `[...cause.precedingErrors, cause]` is every error in the server's order. A 596 anywhere in the statement still gives `SqlServerConnectionClosedError`. retrieval's walk of `cause` and `precedingErrors` for the 102 goes. The test `a statement that the server answers with two errors rejects with the class and the number of the first, and its cause keeps both` runs the 1505 and 1750 case.

Amended on 2026-12-10, when mutex and schema-drift read SQL Server errors through the package (plan step 3d): the mapping is exported as `mapDriverError(error: unknown): unknown`, the twin of the Postgres one (ADR 0012). A host adapter that keeps its own tedious session, as mutex's lease store does, throws the classes that the port promises with it, and schema-drift knows a missing ledger only as `SqlServerTableDoesNotExistError` and an old ledger only as `SqlServerColumnNotFoundError`. It reads three shapes of a server's errors: mssql's `RequestError` of the last error with the earlier ones in `precedingErrors` (`mssql/lib/tedious/request.js:406`, `:625-627`, `:1046`; mssql sets the field only when the server sent errors and the request does not stream), tedious's `RequestError` of one server error with `number`, `state`, `class`, `procName` and `lineNumber` (`tedious/lib/token/handler.js:317-325`), and tedious's `AggregateError` of those `RequestError`s, in the server's order, when one request gets more than one (`handler.js:326-327`). The class and the number come from the first server error, as above. A 596 among any of them, or a code of the closed set (`ESOCKET`, `ECONNCLOSED`, `ECONNRESET`, `EINVALIDSTATE`) on mssql's error or tedious's, gives `SqlServerConnectionClosedError`, whose message is the 596's or the driver's. Any other value comes back as it is, so an abort's reason stays the caller's. The cause is the driver's error. The package's own calls map through the same function. The tests `mapDriverError gives … of tedious's RequestError of one server error`, `… of tedious's AggregateError of two server errors`, `… of mssql's RequestError of two server errors` and `mapDriverError gives SqlServerConnectionClosedError of a statement that tedious refuses on a closed connection` run raw tedious and raw mssql against a server.

Amended on 2026-12-11 (elt #7826, Ezz's "gaps first"), when elt's SQL Server source moved onto the package: a disabled login is 18470, not 18456, and the source could not tell it from any other `SqlServerError`. SQL Server names the reason of a refused login with four more numbers of the same kind: 18470 (the login is disabled), 18486 (locked out), 18487 (the password expired) and 18488 (the password must change). The caller's next step is the same as for 18456, so `SqlServerAuthenticationFailedError` takes all five. SQL Server 2022 and later deny a server permission, such as `VIEW SERVER PERFORMANCE STATE` for `sys.dm_os_sys_info`, with 300 and then 297; the first error gives the class, so `SqlServerPermissionDeniedError` takes 300. Prisma 7.10.1 maps only 18456 and none of the permission numbers. The tests: a disabled login and a login that must change its password, each on the real server; 18486 and 18487 raised with `RAISERROR`, because a test cannot set the password policy that locks a login out or lets a password expire; 300 from a login with no permission that reads `sys.dm_os_sys_info`.

Decision-makers: Ezz, on 2026-12-10. He ruled on four forks: one port `SqlServerQueryable`, a class per error kind, `XACT_ABORT ON` in every session, and the name `SqlServerDataSource`. The other decisions follow the survey of the leaders (`~/.claude/scratch/research/sqlserver-2026-12-10/`), and were shown to him in chat before he ruled.

Ezz's repos read driver errors in 7 classifiers (report `sqlserver-driver-runtime-root-cause.md`, G4). Error 208 alone is read in 7 places in 3 repos, and the helper "the number of an error" is written 5 times (`hasNumber`, `numberOf`, `errorNumber`), plus inline `Object(error).number` (report `sqlserver-knowledge-copies.md`, table 1). The classifiers disagree: elt's destination knows 3 transient numbers, EF Core knows 177. elt's SDK has typed errors for 1222 and for 229 and 230 only (`errors.ts:1-71`).

## Decision

- `SqlServerError` is the base class of every error that SQL Server sent. It has `number`, `state`, `severity`, `procedure`, `lineNumber`, `cause` and `isTransient`.
- `isTransient` is `true` when `number` is in EF Core's list of 177 numbers (`SqlServerTransientExceptionDetector`).
- Each kind is a subclass. The kind names are Prisma's `MappedError` kinds, and the numbers are the ones its mssql adapter maps:

  | Class                                         | Numbers                                                                                                         | Prisma kind                     |
  | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------- |
  | `SqlServerUniqueConstraintViolationError`     | 2601, 2627, 1505                                                                                                | `UniqueConstraintViolation`     |
  | `SqlServerForeignKeyConstraintViolationError` | 547                                                                                                             | `ForeignKeyConstraintViolation` |
  | `SqlServerNullConstraintViolationError`       | 515                                                                                                             | `NullConstraintViolation`       |
  | `SqlServerTableDoesNotExistError`             | 208                                                                                                             | `TableDoesNotExist`             |
  | `SqlServerColumnNotFoundError`                | 207                                                                                                             | `ColumnNotFound`                |
  | `SqlServerTransactionWriteConflictError`      | 1205                                                                                                            | `TransactionWriteConflict`      |
  | `SqlServerTransactionAlreadyClosedError`      | 3902, 3903, 3971                                                                                                | `TransactionAlreadyClosed`      |
  | `SqlServerAuthenticationFailedError`          | 18456; and 18470, 18486, 18487, 18488 (amended 2026-12-11)                                                      | `AuthenticationFailed`          |
  | `SqlServerDatabaseDoesNotExistError`          | 4060                                                                                                            | `DatabaseDoesNotExist`          |
  | `SqlServerDatabaseAlreadyExistsError`         | 1801                                                                                                            | `DatabaseAlreadyExists`         |
  | `SqlServerTooManyConnectionsError`            | 5828                                                                                                            | `TooManyConnections`            |
  | `SqlServerLengthMismatchError`                | 2628                                                                                                            | `LengthMismatch`                |
  | `SqlServerInconsistentColumnDataError`        | 8169                                                                                                            | `InconsistentColumnData`        |
  | `SqlServerValueOutOfRangeError`               | the 57 numbers of Prisma's list, from 108 to 9839 (`dist/index.mjs`, the `case` block before `ValueOutOfRange`) | `ValueOutOfRange`               |
  | `SqlServerLockTimeoutError`                   | 1222                                                                                                            | none: our own word              |
  | `SqlServerPermissionDeniedError`              | 229, 230, 262; and 300 (amended 2026-12-11)                                                                     | none: our own word              |

- `SqlServerLockTimeoutError` and `SqlServerPermissionDeniedError` are our own words: Prisma has no kind for them. elt's SDK has `SqlServerLockTimeoutError` and `SqlServerPermissionError` today.
- A number that maps to no kind gives the base class `SqlServerError`.
- `SqlServerConnectionClosedError` (Prisma's `ConnectionClosed`): the server or the network ended the session ([ADR 0005](./0005-a-connection-is-one-session-and-when-the-server-ends-it-the-next-call-rejects-and-it-never-logs-in-again.md)). Its `cause` is the socket or tedious error. It is a class of its own that extends `Error`, not a `SqlServerError`: the server sent no number, state or severity, and those fields would be filler (Make Illegal States Unrepresentable).
- An abort rejects with `signal.reason`, not with a package error ([ADR 0008](./0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)).
- The package never prints.
- The error classes are in `./sqlserver` with the port, so a host's own adapter can throw them too, as .NET keeps `DbException` in `System.Data.Common`.
- The caller decides on a retry. The package never retries.

## Considered Options

- **A class per kind under a base class with the number, as Prisma.** Chosen by Ezz's ruling. Prisma maps `error.number` in one `switch` to a `MappedError` kind (`@prisma/adapter-mssql` 7.10.1 `dist/index.mjs:468-585`; `@prisma/driver-adapter-utils` 7.10.1 `dist/index.d.ts:138-265`). A caller catches a kind with `instanceof` and needs no number list.
- **One class with a number.** Go (`mssql.Error{Number}`, `go-error.go:14`), SqlClient (`SqlException.Number`, `sqlclient-ref.cs:1966`), Npgsql (`PostgresException.SqlState`) and tedious and mssql (`RequestError.number`) do this. It is the majority of the leaders. Ezz's ruling rejected it: each caller would keep its own list of numbers, which is the copy this package removes.
- **A class per layer, as node-mssql.** `ConnectionError`, `RequestError`, `TransactionError`, `PreparedStatementError` (`mssql/lib/error/request-error.js:17`). The layer does not say what the caller does next.
- **SqlClient's 20 baseline transient numbers.** `SqlConfigurableRetryFactory.BaselineTransientErrors` is narrower, and SqlClient turns retry off by default ([built-in providers](https://learn.microsoft.com/en-us/sql/connect/ado-net/internal-retry-logic-providers-sqlclient)). `SqlException` does not override `DbException.IsTransient`.
- **A retry policy in the package.** SqlClient ships retry off and never retries inside a transaction; EF Core's execution strategy retries a whole unit, above the driver.

## Consequences

- Change 5 that callers see: `Object(error).number` and `mssql.RequestError` become `error instanceof SqlServerTableDoesNotExistError` (or another kind), and `error.number` on `SqlServerError`.
- The 5 helpers that read a number, and the 7 classifiers, go.
- The kinds are Prisma's whole SQL Server mapping, `ValueOutOfRange` included, plus the two of our own.
- elt's destination treats 1222 as a system error on purpose, since it set the lock timeout itself (`sql-server-failure-type.ts:42-44`). `isTransient` is `true` for 1222, and that caller keeps its own rule.
- A new kind is a new subclass, and it is a change that callers see.

## Confirmation

- EF Core `src/EFCore.SqlServer/Storage/Internal/SqlServerTransientExceptionDetector.cs` (177 numbers; 1222 at `:600`, 1205 at `:614`), fetched with `gh api`.
- Prisma 7.10.1: `@prisma/adapter-mssql` `dist/index.mjs:468-585`; `@prisma/driver-adapter-utils` `dist/index.d.ts:138-265` (npm pack).
- [DbException.IsTransient](https://learn.microsoft.com/en-us/dotnet/api/system.data.common.dbexception.istransient).
- The npm survey: Kysely's `SELECT 1/0` rejected with `number` 8134, `class` 16 and `state` 1, so tedious's error carries the fields (report `sqlserver-client-npm-verdict.md`, R7).
- The tests to write: one statement for each kind (a duplicate key, a missing table, a deadlock between two connections, a lock timeout under `SET LOCK_TIMEOUT 0`) rejects with its class and its number; `SELECT 1/0` rejects with the base class and `number` 8134.
