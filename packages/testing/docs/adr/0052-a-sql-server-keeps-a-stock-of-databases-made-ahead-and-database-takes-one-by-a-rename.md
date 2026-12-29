# A SQL Server keeps a stock of databases made ahead, and `database()` takes one by a rename

Tests changed on 2026-12-29 (#11961): the tests of two processes that take from one stock, of a create with an empty stock, and of the disk of a shared server are deleted. The other tests that the Confirmation names stay.

Superseded in part on 2026-12-23 (#5785): the name of a database is random, and an undo step is recorded before the take, in place of the record ([ADR 0060](./0060-what-a-test-process-creates-on-an-engine-belongs-to-its-docker-owner.md)).

Status: Accepted 2026-12-10. Decided by Ezz's plan "SQL Server, fixed at the root" (step 5, databases made ahead), from the measurement of step 4 (`~/.claude/scratch/research/sqlserver-test-server-measurement.md`). Ezz ruled on 2026-12-10 that a handle gives `config`, the options that `new SqlServerDataSource(config)` of `@zukhruf/sql` takes as they are, and that `pool()` goes. The take by a rename, the refill and the size of the stock were chosen by the session of plan step 5 from the probes below.

Amended on 2026-12-10 (#7868): the readiness turns the snapshot options on in model under the lock of the creates (ADR 0044). A CREATE DATABASE copies model under a lock on it, and the readiness of one process met the refill of another: its `ALTER DATABASE model` failed with 5061, a lock could not be placed on the database, and then 5069, in the test "sqlserver shares across processes". The readiness takes the lock only while model lacks an option, and checks again under it: a readiness that always took it waited behind a refill whose CREATE waited for a session in model, and the five readinesses of the burst test below failed with mssql's 15 s request timeout.

Amended on 2026-12-10 (#7871): a lost take also fails with 5030, so decision 2 names three numbers. Three test processes (mutex, retrieval, schema-drift) took about 40 databases at once from one shared server. Each rename went to the oldest stock database. One rename won, and the 40 others failed with 5030, "The database … could not be exclusively locked to perform the operation". The server's error log has 40 such lines in 18:59:28–31Z, all on that one database. 40 tests failed, and the younger stock databases stayed in the stock. A rename of a database that any other session is in fails with 5030 at once. A test must not get a database that another session uses, so 5030 is a lost take whoever holds the database.

`database()` of `SqlServer` ran one CREATE DATABASE for each test. SQL Server copies model into each new database under an exclusive lock on model, so the creates of a server wait for each other on an application lock in master (ADR 0044). The facts:

- **A CREATE costs seconds in a burst.** The measurement ran 60 tests at once that each created a database and held 5 connections: the CREATE alone took about 34 ms, and its p95 in the queue was 7.3 to 10.1 s (Express with 4 CPUs). The tests queued one behind another while 300 logins competed for workers. Each `database()` paid it (#6620), and a burst past mssql's 15 s or SQL Server's 20.6 s on model failed (#7297, #6928).
- **Databases made ahead cost nothing at the take.** 60 databases made one after another took about 2 s, and the unit p95 fell from 10.5–13.8 s to 7.1–8.0 s, with 0 failures in 6 runs.
- **The disk is the ceiling.** A new database takes 16 MB, 8 MB of data and 8 MB of log copied from model. The fixed 2 GiB tmpfs held about 122 databases; at 120 tests at once Developer failed with 1802, a full tmpfs (#7159). With a larger tmpfs one server held 240 tests at once with 0 failures.
- **The drop ran `sqlcmd` in the server.** The disposal ran `docker exec` of `/opt/mssql-tools18/bin/sqlcmd`, which crashed with 139 (#6803) and aborted with 134 in `malloc_consolidate` (#7475).
- **A handle owned a pool that no host passes on.** `pool()` gave a connected mssql `ConnectionPool` that the handle closed before the drop (ADR 0026). No zukhruf package outside this one called it: 17 sites built the options of `SqlServerDataSource` from the handle's fields by hand.

## Decision

1. **The stock.** A shared server keeps a stock of empty databases named `zukhruf_stock_<uuid>`. `database()` takes the oldest one: it lists the stock (`name LIKE 'zukhruf\_stock\_%'`, oldest `create_date` first) and runs `ALTER DATABASE [stock] MODIFY NAME = [the test's name]`. The name holds the run's id as before (ADR 0011).
2. **The take is a rename, and a lost take tries the next one.** Two sessions that rename one database at once: one wins, and the other fails with 911 ("Database … does not exist") or 1205 (the victim of a deadlock with the winner). A rename of a database that another session is in fails with 5030 ("could not be exclusively locked"). The take catches these three numbers and tries the next database of the stock; it lets every other error reject. With the stock empty, the take runs the CREATE of ADR 0044 under the lock of the creates.
3. **The record is written at the take** (ADR 0032), before the rename, under the database's final name. A process that dies between the record and the rename leaves a record of a database that does not exist, which the reaper's `IF DB_ID(…) IS NOT NULL` drops as nothing, and the stock database stays in the stock.
4. **The refill.** After each `database()`, its process refills the stock in the background, on the connection of the take: one database at a time, each under the lock of the creates (`sp_getapplock` on `@zukhruf/testing CREATE DATABASE`, ADR 0044). Under the lock it counts the stock, and makes one database when the stock holds fewer than its size. The test does not wait for it. A refill that fails ends with a process warning (`ZUKHRUF_TESTING_SQLSERVER_STOCK_REFILL`), never an unhandled rejection: the next take refills the stock, or creates its database when the stock is empty.
5. **A database of the stock is whole when it has its name.** Express turns AUTO_CLOSE on for each new database whatever model says (#7143), so the make runs `CREATE DATABASE [zukhruf_making_<uuid>]`, `SET AUTO_CLOSE OFF`, and then renames it into the stock. A process that ends during a make leaves a database of the making prefix. No make runs beside the one that holds the lock, so each make first drops every database of the making prefix.
6. **New databases have READ_COMMITTED_SNAPSHOT and ALLOW_SNAPSHOT_ISOLATION on**, as an Azure SQL Database has. A new database copies both from model (probed below), so the first readiness of a server turns both on in model, and every later readiness finds them on. Each process runs a readiness before its first create, so no database of a server is made before model has them.
7. **The size.** The data directory is an eighth of the engine's memory, at least 2 GiB, as Postgres sizes its own (ADR 0037, ADR 0042). The stock holds a quarter of the databases that the data directory holds, `floor(MiB / 16 / 4)`. The other three quarters hold the databases that tests took, each with the stock database that replaced it, the system databases (88 MB on an idle Express) and tempdb, which now holds the row versions of READ_COMMITTED_SNAPSHOT.

   | Engine              | Memory      | Data directory       | Databases it holds | Stock |
   | ------------------- | ----------- | -------------------- | ------------------ | ----- |
   | devbox              | 64.8 GB     | 7728 MiB             | 483                | 120   |
   | 16 GB CI runner     | about 16 GB | 2048 MiB (the floor) | 128                | 32    |
   | 8 GB Docker Desktop | 8 GB        | 2048 MiB (the floor) | 128                | 32    |

   The stock of 120 on devbox covers the 60-unit burst of the measurement twice.

8. **The drop is live, through mssql.** The disposal connects to master and runs `IF DB_ID(…) IS NOT NULL BEGIN ALTER DATABASE … SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE … END`, the SQL of the collector. When the connect or the statement fails, it reads the container: a server that is gone or stopped took its databases with it, so that drop resolves; any other failure rejects and keeps the record (ADR 0032). Only the reaper of a dead process keeps `sqlcmd` in the server (ADR 0020 item 8).
9. **A handle gives `config`, not `pool()`.** `config` is `{ server, port, user, password, database, options: { encrypt: false, trustServerCertificate: true } }`: `new SqlServerDataSource(database.config)` of `@zukhruf/sql` and `new sql.ConnectionPool(database.config)` of mssql take it as it is. The test owns each client it builds, and closes it before the handle's disposal: declare the client after the handle, so `await using` closes it first. `pool()`, `SqlServerPoolOptions` and the handle's owned pools are gone; the other fixtures keep theirs (ADR 0026).
10. **The fixture keeps mssql, not `@zukhruf/sql`.** `@zukhruf/sql`'s tests use this fixture, so an import of `@zukhruf/sql` here makes the build cycle `sql:build → testing:build → sql:build` (root ADR 0001; ADR 0038 keeps its own Postgres lock for the same reason). `zukhruf/no-mssql` is off for `packages/testing/src/databases/**` in zukhruf's `eslint.config.mjs`.

## Considered Options

- **A server pool, several servers on one engine.** Rejected by the measurement: more servers on one engine is the co-load that failed (#7394: 68 `sqlservr` processes).
- **A copy of a template** (the Postgres form of ADR 0038). Not measured; a CREATE from model already costs 34 ms alone, and the cost in a burst is the queue, which a copy shares.
- **A take under the lock of the creates.** It puts the take back into the queue that the stock removes. A rename needs no lock but the database's own: it took 2 ms while another session held the lock of the creates, and 2 ms while a session held model.
- **Set the snapshot options on each database of the stock.** It works (probed), but model carries them, so one statement at the first readiness covers every database, the CREATE of an empty stock and `start()` included.
- **Make the stock database under its stock name.** A make whose process ends between the CREATE and the ALTER leaves a stock database with AUTO_CLOSE on, and a take of it waits for its start at every login (#7143).
- **Keep `pool()` beside `config`.** No zukhruf package outside this one called it; the hosts that do (elt 1, deepagents 12, datahub 5) move to `config` in their own repositories.

## Consequences

- A `database()` that finds the stock holds costs a list and a rename, about 2 ms of server work, and no CREATE. A burst larger than the stock runs a CREATE for each test past it, in the queue of ADR 0044.
- A new shared server has no stock: its first `database()` creates its database, and its refill fills the stock, about 34 ms for each database (120 on devbox, about 4 s).
- A stock database holds 16 MB of the tmpfs, so a stock of 120 holds 1.9 GB of the engine's memory while its server runs.
- A `database()` that holds the lock of the creates for its refill keeps its connection to master open until the stock is full; the test does not wait for it.
- A session that the test leaves open in its database ends at the drop (`ROLLBACK IMMEDIATE`), which then takes about 3 s; a drop with no session takes about 10 ms.
- The tests of a dead container's connection through `pool()` (ADR 0046) went with `pool()`; `database()` still wraps the failure of its connection to master.
- The disposal of a SQL Server handle closes no client of the test. A test that leaks a client does not fail at the disposal, as it does with the other fixtures (ADR 0026 decision 4): the drop ends its sessions.
- Hosts that called `pool()` move to `config` when they take this release: elt `packages/vectorizer/src/sqlserver.test.ts:108`; deepagents `packages/text2sql/test/fs/fs-cases.ts:55`, `packages/text2sql/src/lib/adapters/sqlserver/sqlserver-plan.integration.test.ts:60, :67` and `packages/text2sql/test/fs/mssql-fs.integration.test.ts:27, :58, :137, :165, :193, :285, :323, :355, :356`; datahub `packages/semantic-layer/elt/src/trace-sql-server.test.ts:21, :59, :92, :106, :166`.

## Confirmation

Probed on 2026-12-10 on `zukhruf-testing-sqlserver-fts:1ce04b4a9e20` (SQL Server 2025 CU11, 17.0.5065.9, Express, 2 GiB tmpfs) on devbox:

- A rename of a database that another session renamed first fails with 911. Two renames at once, 20 times: 18 times 911 and the other won, 2 times 1205 and the other won. 30 sessions that each took from one stock of 20 at once, 3 rounds: 20 took 20 different databases each round, the rest found none, and the only errors were 911 and 1205.
- A rename took 2 ms while another session held the lock of the creates, and 2 ms while a session held model. A rename of a database with a session in it fails with 5030 at once. A stock database had no session in these probes, but a burst of about 40 takes from three processes met 5030 on one stock database 40 times (#7871).
- `ALTER DATABASE model SET READ_COMMITTED_SNAPSHOT ON` and `SET ALLOW_SNAPSHOT_ISOLATION ON`: a database created after it has both on; one created before it has neither. AUTO_CLOSE OFF on model does not carry: Express turns it on again.
- A make (CREATE, AUTO_CLOSE OFF, rename into the stock) took 33 to 43 ms; a rename 1 to 2 ms. A drop through mssql took 10 ms with no session in the database and 3 s with an idle or a busy session in it.

Tests (`src/databases/sqlserver.integration.test.ts`):

- "while a session holds model, a burst of databases on one shared server takes each from the stock": a CREATE would wait for model and fail with 1807, so each `database()` that resolves took from the stock.
- "two processes that take databases from one stock at once get different databases": two test files take five each at once; the ten databases have ten different ids and create dates.
- "while another session is in the oldest database of the stock, database() takes the next one and leaves the oldest in the stock": a session in the oldest stock database makes its rename fail with 5030, and the take goes on to the next one (#7871).
- "with the stock of its shared server empty, database() creates its database", and "with the stock empty, a database() whose CREATE DATABASE waits on model … rejects with error 1807": both wait until the stock holds `floor(MiB / 16 / 4)`, so they also prove the size.
- "a SQL Server database has READ_COMMITTED_SNAPSHOT and ALLOW_SNAPSHOT_ISOLATION on".
- "the disposal of a SQL Server database ends the sessions in it and drops it: no database and no session of it stays".
- "the disposal of a SQL Server database whose shared server the engine removed resolves, and removes the record of the database".
- "a shared server keeps … an eighth of the engine's memory as its disk, at least 2 GiB".
