# The CREATE DATABASE statements of a SQL Server wait for each other on an application lock in master

Status: Accepted 2026-12-02 (backlog #6997).

Amended on 2026-12-10 (3e5b445d, ADR 0052): the burst test that the text below names (a CREATE of a burst of 5 waiting on model past mssql's 15 s) is gone with the CREATE path it measured; a `database()` takes a database from the stock, and the test 'a burst of database() calls while a session holds model all resolve' replaces it.

Changed in part on 2026-12-05 (#7297; Ezz approved the error text): the batch also turns AUTO_CLOSE off after the CREATE (#7143, 716a5747). A CREATE that failed with 1807 lets the batch go on: the ALTER fails on a database that does not exist, and the call rejected with 5069 "ALTER DATABASE statement failed", the last error. Now `database()` rejects with the first error of the batch: SQL Server sends 1807, then 1802 "CREATE DATABASE failed", then the ALTER's errors, and mssql rejects with the last one and keeps the earlier ones in `precedingErrors`. Stopping the batch at the first error (TRY/CATCH with THROW) changes nothing that a caller sees, because the release of the application lock waits for the end of the session either way, so the batch stays as it is. The wait for `model` was measured at 20.66 s at least (20 trials on devbox, idle or with the CPU starved).

Decision-makers: the zukhruf session of #6997 decided from the evidence below; the brief of #6997 asked for the fix that is correct by construction over one that absorbs the failure.

SQL Server copies `model` into each new database (CREATE DATABASE, "The model database and creating new databases"), and takes an exclusive lock on `model` for it. A CREATE DATABASE that waits for that lock waits about 20 s, and then fails with error 1807, "Could not obtain exclusive lock on database 'model'. Retry the operation later.", under error 1802. mssql cuts each request at 15 s by default (`requestTimeout`), with "Timeout: Request failed to complete in 15000ms".

The CI of deepagents (runs 46865527151 and 46866241452) failed 93 tests, with 95 × error 1807 and many 15 s timeouts, on one shared server that its test processes used at once. Its runner was starved: one test took 232 s.

Probes on devbox, SQL Server 2022 CU28 (`~/.claude/scratch/6997/`):

- A session in `model` blocks a CREATE DATABASE. With a request time limit of 180 s, the CREATE fails after 20.4 s with 1802, which follows 1807.
- SQL Server already makes concurrent CREATE DATABASE statements wait in one queue: during a burst, one CREATE waits on the session in `model`, and each other CREATE waits on that CREATE (`sys.dm_exec_requests.blocking_session_id`). So a CREATE fails when the creates ahead of it in the queue take more than about 20 s, or 15 s for the client. A fast server finishes 30 creates in about 1 to 6 s; a starved server does not.
- A burst of 30 or 40 `database()` calls on devbox did not fail: the queue stayed short. A burst of 80 failed with error 5149 when the server's 2 GiB tmpfs filled, which is a different limit.

## Decision

`#createDatabase` of `SqlServer` runs one batch in master:

1. `sp_getapplock` of `@zukhruf/testing CREATE DATABASE`, `Exclusive`, owned by the session, with no time limit (`@LockTimeout = -1`). A result below 0 throws.
2. `CREATE DATABASE`, when the database does not exist.
3. `sp_releaseapplock`. When the CREATE fails, the end of the session releases the lock: the pool closes in a `finally`.

The request has no time limit (`Request Timeout=0` in its connection string). The test's own time limit bounds the wait.

So at most one CREATE of the fixture waits for `model` at a time, and it waits only for the CREATE before it, not for the whole queue. The others wait on the application lock, which has no limit. The lock is in master, so every process that uses the server through this version or a later one shares it. `start()` takes the same path; its server has one CREATE.

## Why not a retry of 1807

A retry absorbs the error, as its message asks: each failed CREATE has waited about 20 s, then waits in the queue again, and a 15 s client timeout needs a retry of its own. The queue stays as long as it was. The lock removes the wait that fails. EF Core takes a session lock with `sp_getapplock` for the same kind of exclusive step (`SqlServerHistoryRepository.cs`, `__EFMigrationsLock`), and this package's Postgres templates build under an advisory lock (ADR 0038).

## Consequences

- A burst on a fast server costs more: 30 creates on Docker Desktop took 1.8 s with the lock against 0.8 to 1.2 s without it, because SQL Server overlaps the work of a CREATE that does not hold `model`.
- A client that does not take the lock, such as an older version of this package or a test's own CREATE DATABASE, still waits in SQL Server's queue with its limit of about 20 s.
- The test `while a session holds model past mssql's 15 s request timeout, …` of `sqlserver.integration.test.ts` holds `model` from a session of its own for 17.5 s from the moment the first CREATE of a burst of 5 waits on `model` (since 35d77b5c, #7297: inside SQL Server's wait of about 20.6 s), checks at the release that exactly one session waits on `model` and at least one more waits behind it, and that each database is created. The test `a SQL Server database whose CREATE DATABASE waits on model past SQL Server's 20.6 s …` checks that such a create rejects with 1807.
