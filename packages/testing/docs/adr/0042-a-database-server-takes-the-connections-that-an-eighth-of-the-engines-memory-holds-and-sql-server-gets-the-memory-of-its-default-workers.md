# A database server takes the connections that an eighth of the engine's memory holds, and SQL Server gets the memory of its default workers

Tests changed on 2026-12-29 (#11961): each test that the Confirmation names is deleted. No test of this package shows the connection limits any more.

Superseded in part on 2026-12-10 by [ADR 0052](./0052-a-sql-server-keeps-a-stock-of-databases-made-ahead-and-database-takes-one-by-a-rename.md) for SQL Server's disk. The data directory of a SQL Server is an eighth of the engine's memory, at least 2 GiB (7728 MiB on devbox), and a quarter of it holds the stock of databases made ahead. The consequence "SQL Server's 2 GiB disk stays fixed" no longer holds: 120 databases at once filled it with 1802 (#7159).

Superseded in part on 2026-12-04 (#7036) for the memory limits of the containers. No container has a memory limit; the connections, the disks and SQL Server's `MSSQL_MEMORY_LIMIT_MB` stay as this ADR decides ([ADR 0047](./0047-a-test-container-gets-no-memory-limit-cpu-weight-or-cpu-quota-from-the-testbed.md)).

Status: Accepted 2026-12-02 (backlog #6893).

Decision-makers: the zukhruf subagent of #6893 measured each engine and chose each number from the measurements and the engines' documentation. Ezz set the rule that it follows: a test that fails under load gets a larger resource, never fewer tests at a time (#6729, #6308).

Since 54d56c96 the runner starts every test of a file at once (`@zukhruf/nx` ADR 0026), and each test opens its own pool, so the connections of a file add up on one shared server. Each server ran with its engine's default limit:

- **Postgres: 100 connections.** `postgres.ts` passed only `-c max_wal_size`. The 30 tests of the Semaphore contract with `PostgresStore` (`packages/mutex/src/lock-stores/semaphore.test.ts`) failed 4 tests with `sorry, too many clients already` (53300) on devbox, and passed in two batches of 15 (#6848).
- **MySQL and MariaDB: 151 connections, a 512 MiB disk and the testbed's 1 GiB of memory.** The 30 tests with `MariadbStore` failed 3 tests with `Too many connections` (1040). With 1000 connections allowed, 60 tests of 10 connections that each made a table filled the 512 MiB tmpfs, and MySQL stopped itself on `Error writing file 'binlog' (errno: 28 - No space left on device)`, since its `binlog_error_action` is `ABORT_SERVER`. Its container then used 1623 MB, more than the 1 GiB limit.
- **SQL Server: `MSSQL_MEMORY_LIMIT_MB=2048`, so 256 workers.** Microsoft halves the default `max worker threads` "for machines with less than 2 GB of memory" ([max worker threads](https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/configure-the-max-worker-threads-server-configuration-option)). Each login and each running statement takes a worker. 20 deepagents files at once peaked at 150 sessions, and 79 connects failed with `Failed to connect ... in 15000ms`; a `sqlcmd` inside the container also timed out, and the error log had 27 `There is insufficient system memory in resource pool 'internal'` (#6864).

## Decision

1. **Postgres.** `max_connections` is an eighth of the engine's memory over 8 MiB, at least 100: 966 on devbox (64 GB). The memory limit grows by 8 MiB for each connection: 1 GiB plus the data directory plus the connections. 8 MiB is twice the default `work_mem` of 4 MB, the limit of one hash (`hash_mem_multiplier` 2).
2. **MySQL and MariaDB.** `--max-connections` is an eighth of the engine's memory over 4 MiB, at least 151: 1932 on devbox. The data directory follows Postgres's rule of ADR 0037, an eighth of the engine's memory, at least 512 MiB. The memory limit is 1 GiB plus the disk plus 4 MiB for each connection. 4 MiB is the buffers of one MariaDB thread (2.9 MiB) rounded up; a MySQL thread has 1.9 MiB.
3. **SQL Server.** `MSSQL_MEMORY_LIMIT_MB` is 1024 plus 4 MiB for each worker that SQL Server gives itself on the engine's CPUs: 512 on 4 CPUs or fewer, 512 + 16 for each CPU past 4 up to 64, and 32 past 64. On devbox (32 CPUs) that is 960 workers and 4864 MB. The container's limit is that limit plus 1 GiB of headroom plus the 2 GiB disk, because the pages of a tmpfs count in it. The edition stays Express.
4. **One share.** `engineShare()` (`src/databases/engine-share.ts`) gives the eighth of `MemTotal` that both Postgres and the MySQL family size from. An engine that reports no memory gets each minimum: the engine's default connections and a 512 MiB disk.

The limits are part of the request, so each engine gets new shared servers once, and the old ones go at their TTL (ADR 0019).

## Considered Options

- **Fewer tests at a time against one server.** The servers had memory and CPU to spare; the limit was a number in their configuration. Ezz's rule rejects it (#6729).
- **A fixed larger `max_connections`, such as 500.** It is too many for a 4 GB Docker Desktop, and too few for a 64 GB engine that runs many files at once. The engine knows its memory, as ADR 0037 found for the disk.
- **SQL Server: a larger `MSSQL_MEMORY_LIMIT_MB` from an eighth of the engine's memory.** It gives 2048 MB on a 16 GB engine, which halves the workers again. The workers bound what the server runs at once, so the memory follows them: past the last worker a request waits in the server's queue and no new memory is needed.
- **SQL Server: Developer edition.** Developer at 2048 MB also had 256 workers, so the edition does not fix the failure. Express keeps Full-Text Search (ADR 0027), and its cap of 1410 MB for the buffer pool was not reached: 900 sessions committed 1151 MB. Express schedules on 8 CPUs of devbox and Developer on 32; that was not the limit here.
- **Postgres: a larger memory limit with the same 100 connections.** The connections, not the memory, were the limit: the server refused the 101st client.

## Consequences

- A Postgres server on devbox may use up to 1 GiB + 7.5 GiB of disk + 7.5 GiB of connections, a MySQL or MariaDB server the same, and a SQL Server 7.75 GiB. Each is a limit, not a reservation: a tmpfs takes memory only for what is written, and a connection only while it lives.
- A Postgres `tmpFs` that names the data directory still gets its connections from the engine, so the constructor reads the engine on the first acquisition, as it did without `tmpFs`.
- SQL Server's 2 GiB disk stays fixed: a database the fixture creates takes about 17 MB, so about 120 databases at once fill it. No load has shown that yet.
- Connections that wait for the run's SSH connection (ADR 0024, ADR 0041) are not a resource of the server: in 2 of 3 runs of 11 mutex files with `SqlServerStore` at once, 55 and 140 connects timed out while the server had at most 23 sessions, 402 of 960 workers and more than 1.3 GB free, and logged no error. That path stays open.

## Confirmation

Measured on devbox (Docker 29.9.3, x86_64, 32 CPUs, 64 GB) with `postgres:18-alpine`, `mariadb:lts` (12.3.4), `mysql:lts` (9.7.4) and `mcr.microsoft.com/mssql/server:2022-latest` (16.0.4325.4). Each load ran in a container in the network namespace of its server, as TESTS tests at once that each created a database and ran 10 connections at once.

- Postgres at `max_connections=1000`: 600 clients at once passed; the container's anon memory was 1277 MB, 2.1 MiB a client, and 2935 MB, 4.9 MiB a client, when each sort filled `work_mem`. `shared_memory_size` was 150MB at 100 connections and 197MB at 1000.
- MariaDB and MySQL at 1000: 600 connections at once used 0.45 MiB (MariaDB) and 1.1 MiB (MySQL) of anon memory each. MySQL idle used 434 MB of anon memory and 208 MB of its tmpfs.
- SQL Server workers: 256 at a limit of 2048 MB, 960 at 2049, 2100, 2200, 2304, 2560, 3072, 3584, 4096 and 8192 MB; Developer 256 at 2048 MB and 960 at 8192 MB.
- SQL Server under 60 tests of 10 connections, each statement holding its worker for 5 s: at 2048 MB, 37 of 60 tests failed with `Failed to connect to 127.0.0.1:1433 in 15000ms`, workers at 254 of 256. At 4096 MB, 60 of 60 passed. On the fixture's own server (4864 MB), 60 of 60 and 90 of 90 passed; at 90, 963 workers ran and 1301 MB stayed free.
- The Semaphore contract with every test of a store at once on devbox: 29 of 29 with `PostgresStore` and 29 of 29 with `MariadbStore` passed; before, 26 of 30 and 27 of 30.
- Tests: `postgres.integration.test.ts` ("a shared server takes an eighth of the engine's memory over 8 MiB as max_connections …", and the memory limits of the four resource tests), `mariadb.integration.test.ts` and `mysql.integration.test.ts` ("a shared server takes an eighth of the engine's memory as its data directory …"), `sqlserver.integration.test.ts` ("a shared server keeps the default workers of the engine's CPUs …"). `sqlserver-full-text-search.integration.test.ts` passed 8 of 8 on the new SQL Server limits.
