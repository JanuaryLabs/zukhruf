# A database handle owns its pools, and its disposal ends them before it drops the database

Superseded in part on 2026-12-10 by [ADR 0052](./0052-a-sql-server-keeps-a-stock-of-databases-made-ahead-and-database-takes-one-by-a-rename.md) for SQL Server (decision 9). A `SqlServer` handle gives `config`, the options that `new SqlServerDataSource(config)` of `@zukhruf/sql` and `new sql.ConnectionPool(config)` take as they are, and no `pool()`; `SqlServerPoolOptions` and the handle's owned pools are gone. The test owns each client it builds, and the drop ends a session that it left open (`ROLLBACK IMMEDIATE`). Postgres, MySQL and MariaDB keep their pools.

Status: Accepted 2026-11-19 (Ezz). Built for `Postgres` (backlog #3759, step 1), for `Mysql` and `Mariadb` (step 2, decision 8), and for `SqlServer` (step 3, decision 9). The list of pools and the order of the disposal are one module, `owned-pools.ts` (decision 10).

Amended on 2026-12-10 by [ADR 0051](./0051-a-sql-server-runs-one-image-sql-server-2025-cu11-by-digest-with-full-text-search-as-express.md): the SQL Server 2022 of the tests below is gone. Every `SqlServer` runs SQL Server 2025 CU11 by digest with Full-Text Search, and decision 9 holds for it.

A test makes a database with `database()` of `Postgres`, `Mysql`, `Mariadb` or `SqlServer`, and builds a pool of the driver from the handle's `connectionString`. The test ends the pool, and then the handle's disposal drops the database. Two things go wrong:

- **The pool ends early.** `await pool.end()` of pg-pool resolves before the sockets of its clients close. The disposal then runs `DROP DATABASE … WITH (FORCE)` ([postgres-collector.ts](../../src/databases/postgres-collector.ts)), Postgres sends FATAL 57P01 to a backend that is still ending, and the pool's unhandled `error` fails the running test. The zukhruf replica proved it (#3305): `pool.end()` resolved with 300 of 300 sockets still open, and a drop right after it gave an uncaught 57P01 in 278 of 300 cycles.
- **A client never comes back.** A broken store under test keeps a client of the pool. `pool.end()` waits for that client, so the disposal hangs until the runner ends the process. In the step-1 mutation proof of #3737 (finding P1), the `pools` claim of mutex failed as it should, and then its teardown hung about 180 s more.

The same race is in three repositories: mutex (`postgresPool` in `packages/mutex/src/testing/subjects/postgres.ts`, `poolTo` and `mysql.createPool` in `subjects/mysql.ts`, `mariadb.createPool` in `subjects/mariadb.ts`), deepagents (#3369, 207 places) and factory (#3370). By [ADR 0016](./0016-a-test-helper-goes-into-an-area-when-three-repositories-have-its-knowledge-and-it-does-not-use-mock.md), the knowledge now goes into the areas.

The owner asked on 2026-10-30, about a bare `new pg.Pool`: "how can we make this illegal state unrepresented?". On 2026-11-03 he decided the shape:

> I recall we agreed with different session that pool returns from the db. that talk was about pg but this applies everywhere. we wanted not to represent illegal state so the choice was ... to return it from the db function itself to avoid anyone constructing pool themselves

On 2026-11-19 he decided how a test gives the pool to a store:

> why not just to give a pool to the store instead of connection string

Each Postgres store of deepagents (`PostgresStore`, `PostgresStreamStore`, `PostgresNotifyChangeSource`, text2sql's `PostgresFs`) tests `options.pool instanceof pg.Pool`, and leaves a pool that it was given alone. Thus a test gives the store `database.pool()`, and the handle owns the end of the pool. The product does not change.

## What each driver gives

The versions are the ones in `node_modules` on 2026-11-19. The disposal uses only the members and events that the types or the README of the driver name. It reads no private field and polls nothing.

| Engine     | Driver                                    | `end` resolves when                                                                                                                                                                                                                                                                                                            | Signal: a client's socket closed                                                                                                                                                                                                                | Forced close of a checked-out client                                                                                                                                                                                                                                                                                     |
| ---------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PostgreSQL | pg 8.23.1, pg-pool 3.14.0                 | The pool's list of clients is empty (`pg-pool/index.js:133-143`). `_remove` takes a client off the list, and only then calls the async `client.end()` (`:172-188`). Thus `end` resolves before the sockets close. It also waits for each checked-out client: `_clients` holds it until a release.                              | The pool's `remove` event (`pg-pool/index.js:181-182`), in the callback of `client.end()`. That callback waits for the connection's `end` (`pg/lib/client.js:829-833`), which is the socket's `close` (`pg/lib/connection.js:63-64`).           | `client.release(error)` (`@types/pg/index.d.ts:321`). A release with an error removes the client (`pg-pool/index.js:384-397`), and `client.end()` destroys the socket when a query is active (`pg/lib/client.js:822-824`), else it sends Terminate (`:826`).                                                             |
| MySQL      | mysql2 3.24.5 (`mysql2/promise`)          | Each connection's Quit command has started: `Quit.start` calls the callback before it writes the packet (`mysql2/lib/commands/quit.js:13-24`; `lib/base/pool.js:195-230`). Thus `end` also resolves before the sockets close. Quit waits behind the active command of a connection (`lib/base/connection.js:1167`).            | The connection's `end` event, emitted on the socket's `end` (`lib/base/connection.js:158-161`). The types do not name it (`typings/mysql/lib/Connection.d.ts:430` has only `on(event: string)`).                                                | `connection.destroy()` (`promise.d.ts:72`). It removes the connection from the pool while the pool is open (`lib/pool_connection.js:57-69`), and then ends the socket with a FIN (`lib/base/connection.js:1015-1026`). Destroy it before `end`: after `end`, the pool no longer removes it (`pool_connection.js:62-65`). |
| MariaDB    | mariadb 3.5.4                             | Each idle connection has sent COM_QUIT and destroyed its socket (`lib/pool.js:830-833`; `lib/cmd/quit.js:18-24`; `lib/connection.js:697-709`). Then it waits up to 10 s, every 100 ms, for the active connections, and destroys the rest (`lib/pool.js:852-866`). `end` removes all listeners of the pool (`lib/pool.js:851`). | None for one connection. For an idle connection, the end of `pool.end()` is the signal: its socket is destroyed before the promise resolves.                                                                                                    | `connection.destroy()` (`types/index.d.ts:142`). With no command in flight, it destroys the socket at once. With a command in flight, it sends `KILL <threadId>` on a second connection and then destroys the socket, with no event at the end (`lib/connection.js:731-800`).                                            |
| SQL Server | mssql 12.7.14, tedious 20.3.3, tarn 3.1.2 | `close()` destroys the tarn pool (`mssql/lib/base/connection-pool.js:602-644`). tarn waits for every used resource, with no limit (`tarn/dist/Pool.js:206-209`), and then destroys the free ones. mssql's destroyer resolves on the tedious `end` (`mssql/lib/tedious/connection-pool.js:159-191`).                            | The tedious `end` event (`tedious/lib/connection.d.ts:986-991`). `close()` destroys the socket at once (`tedious/lib/connection.js:1329-1333`) and emits `end` on the next tick (`:1195-1201`). Thus `close()` of mssql does not resolve early. | `connection.close()` of tedious on the resource that tarn's `acquireSuccess` gave, then `release(resource)` of the tarn pool (`tarn/README.md:106` and `:130-134`; `tarn/dist/Pool.js:132-144`). The tarn pool is `ConnectionPool.pool` (`@types/mssql/index.d.ts:258`).                                                 |

The pool events that the disposal reads:

- pg: `connect`, `acquire`, `release`, `remove` (`@types/pg/index.d.ts:238-242`; emitted at `pg-pool/index.js:337`, `:340`, `:389`, `:182`). The README of pg-pool documents only `error`, `connect` and `acquire` (`pg-pool/README.md:220-300`).
- mysql2: `connection`, `acquire`, `release` on the callback pool `pool.pool` (`typings/mysql/lib/Pool.d.ts:66-69`; emitted at `lib/base/pool.js:81`, `:102-103`, `:185`). The promise pool relays the same events with the same callback `PoolConnection` (`lib/promise/inherit_events.js`), although `promise.d.ts:97-99` types it as the promise `PoolConnection`, so the disposal listens on `pool.pool`, whose types are right. Each connection emits `end` and `error` (`lib/base/connection.js:158-161`), and its `state` is `'disconnected'` once `destroy()` ran (`typings/mysql/lib/Connection.d.ts:375`, `lib/base/connection.js:521-530`). `release` is emitted only when a connection goes back to the free list, not when a waiter takes it at once (`lib/base/pool.js:174-186`), and `destroy()` emits nothing.
- mariadb: `acquire`, `release` (`mariadb/types/index.d.ts:278-281`; relayed at `lib/pool-promise.js:18-28`), with the inner connection, which has `isValid()`, `threadId` and the `end` event (`types/index.d.ts:53`, `:127`, `:186`). A connection emits `end` only when its socket closed unexpectedly (`lib/connection.js:1573-1640`): for example when the server ended its session.
- mssql: tarn's `acquireSuccess`, `release` and `destroySuccess` (`tarn/README.md:130-145`), on `ConnectionPool.pool`, which exists only after `connect()` (`mssql/lib/base/connection-pool.js:521`).

A test can end a pool itself. pg-pool sets `ending` when `end()` starts and `ended` when its last client is gone (`@types/pg/index.d.ts:197-198`), and it rejects a second `end()` with "Called end on pool more than once" (`pg-pool/index.js:489-493`). A connection string overrides the `host` and the `port` of a pg config (`pg/lib/connection-parameters.js:57-61`), so a pool that goes through a proxy gets the handle's fields, not its connection string.

## Decision

1. **Each database handle gives `pool(options)`, typed as the driver's pool class.** `database()` and `start()` both return such a handle. The type does not hide `end`: the disposal waits for every client whatever the test does, so a test that ends a pool itself does no harm. The store of a product that tests `instanceof pg.Pool` takes the pool as it is.

   ```ts
   // @zukhruf/testing/postgres (pg)
   export type PostgresPoolOptions = Omit<
     pg.PoolConfig,
     'connectionString' | 'database' | 'user' | 'password'
   >;
   export interface PostgresDatabase extends Database {
     pool(options?: PostgresPoolOptions): pg.Pool;
   }
   // Postgres#database(): Promise<PostgresDatabase>; Postgres#start(): Promise<PostgresDatabase>
   ```

   The handle sets the database, the user and the password. The options cannot name another database or another user, so a pool of a handle is always a pool of that handle's database. The options set the rest, also the host and the port. Thus a test routes a pool through a proxy. `pool()` is synchronous. A call to `pool()` after the disposal started throws.

2. **`postgresPool(config)` of the `postgres` area builds one such pool for a test that has no handle**: a pool of another role, or a pool over a location that a test support receives as a string (mutex's subjects). It returns `{ pool: pg.Pool }` and the pool's disposal, which the test owns. The handle's `pool()` builds on it. The copy of mutex goes.

3. **The disposal of a pool ends the pool fully.** It tracks each client of the pool: the clients that connected (`connect`) and have not closed (`remove`), and the clients that are checked out now (`acquire`, `release`). It runs these steps:
   1. End the pool with `end()`, unless the pool is ending already (`pool.ending`). The idle clients close.
   2. Destroy each client that is checked out now, with `client.release(error)`. Count them.
   3. Wait until each client of the pool has sent `remove`.
   4. When step 2 destroyed a client, reject with an error that gives the count. A pool of `postgresPool` rejects from its own disposal.

4. **The disposal of the handle ends every pool of the handle, and only then drops the database.** `cleanup()` and `[Symbol.asyncDispose]` run the same steps:
   1. Stop new pools: `pool()` throws from now on.
   2. Dispose every pool of the handle at the same time.
   3. Drop the database (`database()`), or remove the container (`start()`), as before.
   4. When step 2 destroyed a client, throw an error that gives the count: "The disposal destroyed 1 client of a pool of this database that was still checked out." The database is dropped first, so a leak leaves no database for the run's reaper.

5. **The disposal does not wait for a checked-out client.** It has no grace period, no timer and no number. When a handle's disposal starts, each scope that the test opened after the handle has closed, because `await using` disposes in reverse order. No running code of the test holds a client then. A checked-out client is a leak: a broken store, or work that the test did not await. The disposal destroys it at once, so a broken store fails at its own claim's limit, the test's signal (`t.signal`, [ADR 0021](./0021-a-test-helper-in-the-test-support-of-three-packages-goes-into-an-area-when-no-public-package-does-its-work.md)), and the teardown adds no wait of its own. pg's `release()` is synchronous, so a correct store has given its client back when its own disposal resolved.

6. **`connectionString` stays on the handle**, with `host`, `port`, `user` and `password`. A child process or a worker thread opens its own pool from it, and never ends that pool: the pool ends with its process. The test declares the handle of the child after the database, so the child ends before the drop. A test of a store's own string path gives the store the string, and the store ends its own pool.

7. **The driver is an optional peer dependency of its area, with a static import**, as `mssql` already is of `sqlserver`: `pg` of `postgres`, `mysql2` of `mysql`, `mariadb` of `mariadb`. A project that imports an area installs its driver.

8. **MySQL and MariaDB (step 2) follow decisions 1 to 7, with three differences.** Their handles come from the template `MysqlFamilyServer`, which owns the list of pools and the order of the disposal; each subclass builds the pool of its driver.

   ```ts
   // @zukhruf/testing/mysql (mysql2/promise)
   export type MysqlPoolOptions = Omit<
     mysql.PoolOptions,
     'uri' | 'database' | 'user' | 'password'
   >;
   export type MysqlPool = Omit<
     mysql.Pool,
     'end' | 'pool' | typeof Symbol.asyncDispose
   >;
   export type MysqlDatabase = MysqlFamilyDatabase<MysqlPool, MysqlPoolOptions>;
   export function mysqlPool(
     options: mysql.PoolOptions,
   ): AsyncDisposable & { readonly pool: MysqlPool };

   // @zukhruf/testing/mariadb (mariadb)
   export type MariadbPoolOptions = Omit<
     PoolConfig,
     'database' | 'user' | 'password'
   >;
   export type MariadbPool = Omit<Pool, 'end' | typeof Symbol.asyncDispose>;
   export type MariadbDatabase = MysqlFamilyDatabase<
     MariadbPool,
     MariadbPoolOptions
   >;
   export function mariadbPool(
     config: PoolConfig,
   ): AsyncDisposable & { readonly pool: MariadbPool };
   ```

   1. **The pool type has no end.** Unlike pg (decision 1), neither driver can take a pool that the test ended: mysql2 has no public sign that a pool is ending (its own `[Symbol.asyncDispose]` reads the private `_closed`, `lib/promise/pool.js:95-99`), and a second `end()` rejects with "Can't add new command when connection is in closed state" once it has connections; mariadb's second `end()` rejects with "pool is already closed" (`lib/pool.js:811-813`), and its first one removes every listener of the pool (`:851`) and waits up to 10 s for a checked-out connection (`:852-866`). So `MysqlPool` omits `end`, `[Symbol.asyncDispose]` and the callback `pool`, and `MariadbPool` omits `end` and `[Symbol.asyncDispose]`: `await using pool = database.pool()` and `pool.end()` do not compile. No product of the three repositories tests `instanceof` on these pools; mutex's stores take a `connect` function. `Omit` keeps the polymorphic `this` of the driver's `on()`, so `pool.on(…).end()` still compiles; that end then fails loudly in the disposal.
   2. **The forced close and the signal differ by driver.**
      - mysql2: the disposal destroys each checked-out connection first, then ends the pool, then waits for the `end` (or `error`) of every connection that the pool created. `destroy()` must come before `end()`: after `end()`, a destroyed connection stays in the pool's list (`lib/pool_connection.js:62-65`), and `end()` queues its Quit behind the running statement, so it waits for a `GET_LOCK` without end (the mutation proof of the order hung). `destroy()` ends the socket with a FIN. Open question 2 is answered: MySQL 8.4 (`mysql:lts`) ends a session that waits in `GET_LOCK(name, 600)` 0.4 to 1.0 s after the FIN (six runs), and one in `SLEEP(600)` within 5 s, so the FIN is the forced close and the disposal runs no KILL. A statement that never looks at its connection runs to its end before the server closes the session.
      - mariadb: `destroy()` of a connection with a command in flight sends `KILL` on a second connection and gives no sign when its socket closes (`lib/connection.js:731-800`). So the disposal kills each checked-out session itself, with `KILL CONNECTION <threadId>` on a connection of the same config, tolerates only `ER_NO_SUCH_THREAD` (1094, a session that ended meanwhile), and waits for each connection's `end`, which comes 1 to 2 ms after the KILL. Then it ends the pool, which no longer waits: no connection is active. The idle connections close in `end()`: mariadb destroys the socket right after COM_QUIT (`lib/connection.js:697-709`, `lib/cmd/quit.js`), so the client cannot see when the server ends those sessions; the drop needs no wait for them, because MySQL and MariaDB do not end a session at the drop.
   3. **A connection that the test destroyed is not a leak.** The leak count takes the checked-out connections whose mysql2 `state` is not `'disconnected'`, or whose mariadb `isValid()` is true. mysql2 still waits for the `end` of a destroyed connection. mariadb's destroy of a busy connection sends its own KILL, which the disposal does not wait for.

   The leak error says "connection", the word of both drivers. Step 2 copied the list of pools and the order of the disposal from `postgres.ts` into `mysql-family-server.ts` (#4874); step 3 extracted them (decision 10).

9. **SQL Server (step 3) follows decisions 1 to 7, with two differences.**

   ```ts
   // @zukhruf/testing/sqlserver (mssql)
   export type SqlServerPoolOptions = Omit<
     sql.config,
     | 'server'
     | 'database'
     | 'user'
     | 'password'
     | 'domain'
     | 'authentication'
     | 'options'
   > & { server?: string; options?: Omit<sql.IOptions, 'database'> };
   export interface SqlServerDatabase extends Database {
     pool(options?: SqlServerPoolOptions): Promise<sql.ConnectionPool>;
   }
   // SqlServer#database(): Promise<SqlServerDatabase>; SqlServer#start(): Promise<SqlServerDatabase>
   ```

   1. **`pool()` returns a promise, which resolves once the pool is connected.** mssql makes the tarn pool, whose events the disposal reads, only in `connect()` (`mssql/lib/base/connection-pool.js:521`), and it rejects `close()` while it connects ("Cannot close a pool while it is connecting", `:604-608`). The handle keeps the pool before it connects, so a disposal that starts during `connect()` waits for it, and a pool that did not connect has nothing to close. Once the disposal started, the promise rejects. The tedious `options` cannot name the database either: mssql takes `options.database` before `database` (`mssql/lib/tedious/connection-pool.js:40`). The handle sets `encrypt: false` and `trustServerCertificate: true`, as its connection string does.
   2. **The type is the driver's class, as in decision 1, not a type without `close`.** The disposal can meet a pool that the test closed: `close()` resolves at once when the pool has no tarn pool any more, and joins the running close when it has one (`_closeStack`, `connection-pool.js:610-617`). Probed on 2026-11-19 on `DOCKER_CONTEXT=mac-mini`: two concurrent `close()` calls and a third after them all resolve. deepagents' `SqlServerContextStore` takes `config | string | ConnectionPool` and leaves a pool alone when it is `instanceof mssql.ConnectionPool` (`packages/context/src/lib/store/sqlserver.store.ts:159`, `:191-196`), so a type without `close` would not reach it. `ConnectionPool` has no `[Symbol.asyncDispose]`, so `await using pool = await database.pool()` does not compile. Open question 4 is answered: mssql needs no "already ending" sign.

   The forced close is the one of the table: for each connection that tarn gave out (`acquireSuccess`) and did not get back (`release`), tedious `close()`, then a wait for its `end`, then `release(connection)` on the tarn pool, and then `close()` of the pool. The same probe: a pool with a begun transaction did not close in 2 s, and closed once its connection was closed and given back; the transaction's later `rollback()` fails with "Requests can only be made in the LoggedIn state, not the Final state". tedious emits `end` once, in `cleanupConnection`, only when the connection is not closed (`tedious/lib/connection.js:1195-1201`), so the disposal waits for `end` only of a connection that is still open, and gives back a closed one at once. tarn puts a connection into its used list before mssql validates it (`tarn/dist/Pool.js:284-287`; mssql validates with `SELECT 1` unless `validateConnection` is false, `mssql/lib/base/connection-pool.js:73`), and emits `acquireSuccess` only after the validation. So a connection that a test asks for just before the disposal is used but not yet reported, and a disposal that closed only the connections it knew when it started let `close()` wait for it forever: the first run of the leak test hung to the runner's 240 s limit, with its `WAITFOR` still running on the server (reproduced in a probe: `borrowed` was 2 while `acquireSuccess` had fired once, and fired 24 ms later). Thus once the disposal started, the disposal also closes each connection that tarn reports from then on, before `close()` can get past it (tarn's `destroy()` waits for the validations, then for the used connections, `:206-209`). Every connection that the disposal closed while it was checked out counts as a leak: unlike mysql2's `destroy()`, tarn has no call by which a test gives up a connection without its release. A test that closes a pool and connects it again gets a new tarn pool, which the disposal still closes, but whose checked-out connections it does not see.

   The tests run on `DOCKER_CONTEXT=mac-mini` (Apple M1, SQL Server 2022 under QEMU): on this machine's M4 Pro, SQL Server 2022 aborts at its start under both Rosetta and QEMU (#4579, part 1).

10. **One module holds the pools of a handle.** `OwnedPools<Pool>` of `src/databases/owned-pools.ts` is the shared part of the three copies (`postgres.ts`, `mysql-family-server.ts`, `sqlserver.ts`): `add(build)` keeps the pool that `build` makes, and throws once the disposal started; `dispose(release)` ends every pool at the same time, then runs `release` (the drop, or the removal of the container), then throws the leak count. Its constructor takes the word of the driver, `'client'` (pg) or `'connection'`. `disposablePool(owned, member)` is the disposal of `postgresPool`, `mysqlPool` and `mariadbPool`, the same knowledge in three places. Each driver's `OwnedPool` (its tracking, forced close and signal) stays in its area. The module imports no driver.

## Considered Options

- **Keep the pool in each repository's test support** (mutex's `postgresPool`, with the lint ban on `new pg.Pool`: #3305, C4 and C5). Each repository keeps a copy of the same knowledge, three today, and a forgotten `await using` still compiles (#3305 review).
- **A pool typed without `end`** (`Omit<pg.Pool, 'end'>`, and the members that end the pools of the other drivers). It is not assignable to `pg.Pool`, so a product that tests `instanceof pg.Pool` cannot take it, and the disposal waits for every client anyway.
- **A listener that ignores the pool's errors** (`pool.on('error', () => {})`). It hides real errors, and it does not end the race (#3369).
- **A fixed grace period before the forced close**, for example 1 s, or the 10 s of mariadb's own `end()`. It is a wait with a number of its own, which [ADR 0021](./0021-a-test-helper-in-the-test-support-of-three-packages-goes-into-an-area-when-no-public-package-does-its-work.md) and [root ADR 0004](../../../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md) rule out for tests. By decision 5, no correct test needs it: it only makes a broken store fail later.
- **A disposal that only destroys a leaked client, and does not fail.** The leak of a broken store or of work that the test did not await then passes.
- **A signal for the wait**, `database({ signal: t.signal })`. When the test's signal aborts, the claim has already failed, so the forced close comes at the same time as with no wait. The signal adds an input for a wait that no correct test has.
- **End the sessions from the server**: `pg_terminate_backend` or `KILL` for each session of the pool before the drop. This is what `DROP … WITH (FORCE)` already does. The client then gets the error that this record removes.
- **Remove `connectionString`, or rename it.** A child process, a worker thread and a test of a store's string path need it.
- **A dynamic `import('pg')` in `pool()`.** It keeps the area free of `pg`, but `pool()` then returns a promise. No other area does it: `sqlserver` imports `mssql` statically.

## Consequences

- The race of #3305 cannot happen through a pool of a handle or of `postgresPool`. The drop runs only after each socket of each pool closed.
- A broken store that keeps a client fails at the claim's limit, and its teardown no longer hangs to the runner's limit (#3737 P1).
- A test that leaks a client now fails, also when its own assertions pass. When the test body threw too, the error of the test is the `suppressed` of a `SuppressedError`.
- After a forced close, a later `release()` of that client by the broken store throws "Release called on client which has already been released to the pool." in pg (`pg-pool/index.js:26-27`, `:373-375`).
- A project that imports `@zukhruf/testing/postgres` installs `pg`; one that imports `mysql` installs `mysql2`, and one that imports `mariadb` installs `mariadb`.
- A string still reaches `new pg.Pool` in a test's own process, and no type stops that. The lint ban on `new pg.Pool` in mutex's tests (`eslint.config.mjs`) stays, and points at `postgresPool` and `database.pool()`.
- MySQL and MariaDB do not end a session when its database is dropped (the drop has no FORCE: [mysql-family-collector.ts](../../src/databases/mysql-family-collector.ts)), so they have no 57P01. Their risk is a session that outlives its pool: a drop that waits for its metadata lock, or a waiter in `GET_LOCK` that stays on the server. The tests of step 2 prove the wait by the server's `PROCESSLIST` after the disposal: through a proxy that forwards a client's bytes 1 s late, a disposal that does not wait leaves the sessions of the pool on the server. SQL Server ends the other sessions with `ROLLBACK IMMEDIATE` ([sqlserver-collector.ts](../../src/databases/sqlserver-collector.ts)). mssql's `close()` already waits for each socket of an idle connection, so its risk is only the checked-out connection, which makes `close()` wait with no limit.
- Then, in this order (#3759): a release. deepagents #3369 then moves its `pool: <db>.connectionString` places to `pool: <db>.pool()`, factory #3370 moves, and #3305 closes.

## Open questions for the next steps

1. **Single connections.** A test also builds a `pg.Client`, a connection of `mysql.createConnection` or `mariadb.createConnection`, or a tedious `Connection`, for an admin session, an observer, or a store that opens one connection for each session. mutex's `SqlServerStore` subject builds no pool: it opens one tedious `Connection` for each session (`packages/mutex/src/testing/subjects/sqlserver.ts:33-74`). Does the handle own these connections too, for example with `connection(options)`?
2. **The forced close of mysql2.** Answered in decision 8: MySQL ends a session in `GET_LOCK` within about 1 s of the client's FIN, so `destroy()` is the forced close.
3. **The flavor of mysql2.** Only `mysql2/promise`, which mutex uses; no consumer needs the callback pool, and `MysqlPool` hides it.
4. **A pool that the test ended itself.** mysql2 has no public signal, so decision 8 removes `end` from the types of both MySQL-family pools. mssql needs none: a second `close()` is safe (decision 9).
