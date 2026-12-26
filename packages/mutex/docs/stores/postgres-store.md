# PostgresStore

A network lock store that uses a Postgres advisory lock as the lock. Each process on each machine that reaches one Postgres database shares the locks. The server releases the lock when the session of the holder ends.

| Reach   | Order                                                                                        | Holder stops                   | Token source        |
| ------- | -------------------------------------------------------------------------------------------- | ------------------------------ | ------------------- |
| Network | First come, first served in one process; the order of Postgres' lock queue between processes | Released when its session ends | A Postgres sequence |

## What

Each held key has one session: one connection to the Postgres server. The session holds a session-level advisory lock on a number that the store makes from the key. To release the key, the session unlocks that number. The store does not import a Postgres driver. You give it a `PostgresDatabase` of [`@zukhruf/database`](../../../database/README.md) over a data source, and the store reserves each session from it ([ADR 0049](../adr/0049-a-postgres-lock-store-takes-the-session-of-each-key-from-its-database.md)).

The store keeps one object in the database: the sequence `<schema>.zukhruf_mutex_tokens` of its fencing tokens, in the schema of the database. The store makes it at its first operation through the database, and every later operation finds it ([ADR 0048](../adr/0048-a-database-lock-store-takes-a-database-that-the-host-built-and-provisions-its-objects-at-its-first-operation.md)).

```ts
import pg from 'pg';

import { PostgresDatabase } from '@zukhruf/database/postgres';
import { Mutex } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});
const database = new PostgresDatabase(
  new NodePostgresQueryable(pool, globalThis),
  {
    schema: 'public',
  },
);

const mutex = new Mutex(
  new PostgresStore(database, { heartbeatInterval: 5_000, clock: globalThis }),
);
```

The database must be a `PostgresDatabase<PostgresDataSource>`: its queryable is a pool that lends one connection with `reserve()`, such as `NodePostgresQueryable` of `@zukhruf/sql/pg` or `PostgresJsQueryable` of `@zukhruf/sql/postgres-js`. The second argument of `NodePostgresQueryable` is the clock, `globalThis` in an app. A database over one reserved connection has no second session to lend, and the database that a transaction's work gets (`PostgresDatabaseTransaction`) is another type: neither compiles as the store's database.

## Why

The host lock stores share a lock only between processes on one machine. When your app runs on many machines, they must ask one place for each key. Many apps already have a Postgres database, and Postgres has advisory locks. The server keeps each advisory lock while its session lasts, and it releases the lock when the session ends, also when the client disconnects without a goodbye. Thus no caller must find or remove a holder that stopped. See [ADR 0021](../adr/0021-a-lock-store-can-reach-every-machine-that-reaches-one-server.md).

## When

- Processes on more than one machine write to the resource.
- These processes already reach one Postgres database.
- Holder processes can crash, and you want no manual cleanup.

## When not

- All callers are on one host. A [host lock store](../concepts/reach.md) needs no server and no round trip.
- Your sessions go through PgBouncer in transaction pooling or statement pooling. See [Failure modes](#failure-modes).
- You cannot let the store hold one session for each key that is held or waited for. See [Sessions and the pool](#sessions-and-the-pool).
- You want a `Semaphore`. Only the first waiter of each process waits in Postgres' lock queue; the waiters behind it wait in memory. Thus a waiter of another process that asks later can pass the second waiter of a process, and a semaphore does not take this store ([ADR 0041](../adr/0041-a-semaphore-takes-only-a-mutex-over-a-lock-store-that-grants-in-first-come-order.md), #6941).

## How it works

**The number of a key.** An advisory lock takes a 64-bit integer, not a text. The store calculates the SHA-256 digest of the UTF-16 code units of the key (`Buffer.from(key, 'utf16le')`). Thus two keys that differ only in a lone surrogate get two numbers. UTF-8 would change a lone surrogate to U+FFFD, and the two keys would get one number. The store reads the first 8 bytes of the digest as a signed 64-bit big-endian integer (`readBigInt64BE(0)` of Node.js). It hashes the key alone, with no prefix. It sends that integer as text and casts it in SQL (`$1::bigint`), because a JavaScript `number` cannot hold 64 bits. The store does not use `hashtextextended`: it is an internal Postgres function, and its result can change between major versions. DistributedLock also hashes on the client: its `allowHashing` option cuts a SHA-1 digest to 8 bytes.

Two keys can get the same number. Then they are one lock: one key waits for the other. This is false contention, not two holders, because two keys never share a session. Other software that uses advisory locks in the same database uses the same numbers.

**One session for each held key.** Postgres grants a lock again to a session that already holds it. The locks stack, and each lock needs its own unlock. Thus a session that holds a key never asks for a second key, and a second caller of a key never uses the session of the holder.

1. Callers in one process first line up in a queue in memory, in the order of their calls. Only the first caller in that queue continues to the next step. Thus one process uses at most one session for each key, however many callers wait.
2. That caller provisions the sequence (a settled provision runs no query), then reserves a session with `database.reserve({ signal })`. The store listens to the session's `ended` signal at once.
3. The session sets `statement_timeout` and `lock_timeout` to `0`. Thus a timeout of the pool does not stop the wait.
4. The session runs `SELECT pg_advisory_lock($1::bigint)`. The query waits in Postgres' lock queue until the server grants the lock. The store does not poll.
5. After the grant, the session runs `SELECT nextval(<sequence>)`. The store reads the result with `BigInt` and makes the fencing token from it. A later grant always runs `nextval` later, so it gets a larger number.
6. While the key is held, the session asks `pg_locks` each `heartbeatInterval` milliseconds whether it still holds the lock. See [The heartbeat](#the-heartbeat).
7. To release the key, the session runs `SELECT pg_advisory_unlock($1::bigint)`. If the result is `true`, the session resets `statement_timeout` and `lock_timeout`, and the store gives it back to the pool with `release()`. Thus the pool gets its own settings back. Then the next caller in the in-process queue continues.

**A cancel.** A caller cancels its wait with a signal. The store then destroys the waiting session with `destroy()`, and the call rejects with `signal.reason` at once ([ADR 0023](../adr/0023-a-postgres-waiter-is-cancelled-by-closing-its-session.md)). If the server grants the lock just before the close, the end of the session releases it.

The server does not see a closed connection while its process waits in the lock queue. So the data source of `@zukhruf/sql` ends the process of a session that it destroys while a statement runs: `NodePostgresQueryable` runs `pg_terminate_backend` on another connection of the pool ([sql ADR 0019](../../../sql/docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md)). The destroyed connection gave its slot back first, so a pool of one session can run it. A data source that only closes the socket leaves a phantom waiter in the lock queue until the key is free; the server setting `client_connection_check_interval` ends it sooner.

### The heartbeat

A holder must know when its session ends. A session that ends with a reset or a close aborts its `ended` signal. But a network that stops silently sends nothing. TCP keep-alive with `keepAlive: true` of node-postgres waits for the idle time of the operating system first, approximately 2 hours on Linux. Thus the session of each holder sends a heartbeat each `heartbeatInterval` milliseconds. The heartbeat reads `pg_locks` for the lock of the key, granted to `pg_backend_pid()`: the session itself. It asks about the lock, not about the connection. A session that connects again by itself answers a query, but it does not hold the lock. If the query fails, if it finds no lock, or if no answer arrives within `heartbeatInterval`, the store aborts the signal of the lease with `LeaseLostError` and destroys the session. A session whose `ended` signal aborts loses the lease at once. The heartbeat runs no advisory lock function, so it acquires nothing, and a heartbeat that timed out leaves no lock behind.

`heartbeatInterval` is the longest time that a holder can work after its session ended, before its signal aborts. Until then, only the [fencing token](../concepts/fencing-tokens.md) protects the resource.

**The token.** The tokens come from the sequence `<schema>.zukhruf_mutex_tokens`. The name is fixed; the schema is the schema of the database.

### The provision

The constructor runs no query. The first `acquire`, `tryAcquire` or `isHeld` gives the declaration of the store to `database.provision`, with `rows: 'keep'` and the signal of the call; every later operation finds the provision settled ([ADR 0048](../adr/0048-a-database-lock-store-takes-a-database-that-the-host-built-and-provisions-its-objects-at-its-first-operation.md)). The declaration is named `'@zukhruf/mutex/postgres-store'` and has one statement:

```sql
CREATE SEQUENCE "<schema>".zukhruf_mutex_tokens AS bigint CACHE 1
```

On a database built with `migrate` (the default), [`@zukhruf/schema-drift`](../../../schema-drift/README.md) applies it: it makes the sequence and its row in the ledger `<schema>.zukhruf_schema_drift`, under schema-drift's lock, in one transaction, or finds both and runs nothing. On a database built with `migrate: false`, it only checks, and the first operation throws `SchemaDriftError` of `@zukhruf/schema-drift` when the sequence is missing or stale; `objects` names it, for example `{ name: 'public.zukhruf_mutex_tokens', kind: 'sequence', drift: 'missing' }`. A provision that rejects is not kept, so the next operation runs it again. A `Mutex` or a `LeaderSelector` sees the error as a failed acquire.

The rows are always `'keep'`. A stale sequence, such as one that a host made by hand before 0.8, has no ledger row; the provision makes it again and sets its last value back, so the next token is larger than each token that it gave. `rows: 'replace'` would start the sequence again at 1, and a fenced resource would then refuse every new token, or take a token that it saw before. Thus the declaration is not exported, and no host can provision it with `replace`. The name and the statement are those of the `install` of 0.8.x, so a database where `install` ran has the same ledger row, and the provision only checks it.

A host whose tokens came from a sequence of another name sets the new sequence past the last token of the old one before the first operation: `SELECT setval('<schema>.zukhruf_mutex_tokens', <last token>)`. A host that moves from objects of other names must not run an old build and a new build at the same time: the old build locks the old objects and the new build locks these, so for that time two holders can hold one key. Stop every old build before the first new one runs an operation of the store, as in a slot swap or a rolling deploy (found by datahub, whose staging and production slots share one warehouse).

### The grants

The role of the app needs `CREATE` on the schema at the first operation, unless the database is built with `migrate: false`. A host that keeps DDL at deploy builds a database over a role that may create in the schema there and runs one `isHeld`; its app builds its database with `migrate: false`, and the role of the app needs only:

```sql
GRANT USAGE ON SCHEMA public TO app_role;
GRANT USAGE ON SEQUENCE public.zukhruf_mutex_tokens TO app_role;
GRANT SELECT ON public.zukhruf_schema_drift TO app_role;
```

`USAGE` on the sequence is for `nextval`. `SELECT` on the ledger is for the check of the provision, which reads the checksum of the sequence there. A `CREATE SEQUENCE IF NOT EXISTS` in the store would fail for a role without `CREATE` on the schema, also when the sequence exists (see [Evidence](#evidence)). `nextval` gives each session a different number, also when many sessions call it at the same time. A sequence with `CACHE 1` gives the numbers in the order of the calls. A sequence with a larger cache does not, so do not create the sequence with a larger cache. A sequence never gives a number again, and `pg_dump` keeps its last number. The tokens thus increase across all machines and across a restore of a dump. Gaps between tokens are normal.

### Sessions and the pool

The store keeps a session for each key that this process holds or waits for (#4904). A holder check and the provision run one statement on the database's queryable, which borrows a connection of the same pool for that statement. If the pool has no free session, `reserve` waits.

A session that holds nothing goes back to the pool with `release()`, and the store first stops listening to its `ended` signal. A session whose lock state is not known is destroyed with `destroy()`, because a plain release keeps the lock on the session. The next caller that borrows that session would then get the key at once (see [Evidence](#evidence)).

### Pool size

Each key that this process holds or waits for takes one client of the pool for as long as it is held or waited for. A second caller of the same key in this process waits in memory and takes no client. `isHeld` and the provision of the first operation each borrow one more client for one statement, and give it back after it ([ADR 0049](../adr/0049-a-postgres-lock-store-takes-the-session-of-each-key-from-its-database.md), amendment of 2026-12-18). Thus a pool of `max: N` holds at most N - 1 keys while a holder check or a provision runs:

| Pool     | Held keys | `isHeld`                                                  |
| -------- | --------- | --------------------------------------------------------- |
| `max: 2` | 1         | Answers at once on the free client.                       |
| `max: 2` | 2         | Waits for a client until a key is released, then answers. |
| `max: 1` | 1         | Waits until the key is released, then answers `false`.    |

A wait for a client has no end of its own: node-postgres waits as long as `connectionTimeoutMillis` allows, and its default `0` waits forever. A holder that calls `isHeld`, or runs its own queries on the same pool, while every client holds a key thus waits for itself. Give the store a pool of its own, with `max` at least the number of keys that this process holds or waits for at one time, plus one. A host that shares its pool with the store adds that number to the pool's own need.

## Acquire modes

`tryAcquire` gives up at once if another caller in this process holds or waits for the key. Otherwise it gets a session and runs `SELECT pg_try_advisory_lock($1::bigint)` once. If the result is `false`, the session holds nothing, so the store gives it back with `release()`. A waiter that gives up closes its session as a cancel does, or leaves the in-process queue. See [acquire modes](../concepts/acquire-modes.md).

## Holder check

`isHeld(key)` reads `pg_locks` with one `query` of the database's queryable: any session can read it, and the query filters by the database, not by the session. It never runs an advisory lock function, so it never makes a key busy ([ADR 0015](../adr/0015-a-holder-check-never-acquires-the-key.md)). `pg_locks` shows a 64-bit number in two columns: the high half in `classid` and the low half in `objid`, with `objsubid` equal to 1. Advisory locks belong to one database, so the query reads only the rows of the current database:

```sql
SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_locks
  WHERE locktype = 'advisory'
    AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
    AND objsubid = 1
    AND ((classid::bigint << 32) | objid::bigint) = $1::bigint
    AND granted
) AS held
```

A waiter has a row with `granted` equal to `false`, so it does not count as a holder. The Postgres documentation says that `pg_locks` is not always fully consistent. The holder can also change before the answer arrives. Show the answer, but do not acquire a key because of it.

## Failure modes

- **A holder process stops:** its kernel closes the connection. The server ends the session and releases the key. The next waiter gets the key.
- **A session ends while the holder runs:** the server releases the key at once, and another holder can get it. Causes: the network drops the connection, `pg_terminate_backend`, `idle_session_timeout`, and a restart of the server. The `ended` signal of the session aborts with `PostgresConnectionClosedError` of `@zukhruf/sql`. The store then aborts the signal of the lease with `LeaseLostError` ([ADR 0013](../adr/0013-a-lost-lease-aborts-the-signal-of-the-lease.md)), once.
- **The server restarts, or a standby is promoted:** each session ends, so each key is released and each holder gets a lost lease. Postgres does not write advisory locks to the WAL, so a promoted standby holds none of the locks of the old primary.
- **A silent partition:** the network stops and sends no reset. The server can release the key, and the holder does not see the end of its session. The [heartbeat](#the-heartbeat) finds it within `heartbeatInterval`, and the signal of the lease aborts. Until then, only the [fencing token](../concepts/fencing-tokens.md) protects the resource. A waiting session has no heartbeat: set `keepAlive: true` and `keepAliveInitialDelayMillis` on the pool (the example uses `10_000`), so that TCP keep-alive finds a dead connection of a waiter within seconds. With `keepAliveInitialDelayMillis` equal to `0`, Node.js keeps the idle time of the operating system, approximately 2 hours on Linux.
- **A holder machine stops with no reset:** the server sees the end of the session only through its own TCP keep-alive (`tcp_keepalives_idle`, `tcp_keepalives_interval`, `tcp_keepalives_count`). Until then, the key stays held, and waiters wait.
- **A cancelled waiter on a data source that only closes its socket:** its process waits in the lock queue as a phantom waiter until the key is free, and uses one connection slot of the server. `NodePostgresQueryable` ends it with `pg_terminate_backend`; for another data source, set `client_connection_check_interval`. See [A cancel](#how-it-works).
- **A holder freezes:** waiters wait. If the server ends the session meanwhile, another holder can get the key. The frozen holder sees the lost lease only when it runs again. A [fenced resource](../concepts/fencing-tokens.md) refuses its late writes.
- **PgBouncer in transaction pooling or statement pooling:** not supported. PgBouncer gives the server connection to another client after each transaction or statement. That client then holds the lock of the holder, and Postgres grants the key to it at once. The unlock of the holder can run on another server connection. Use PgBouncer in session pooling, or connect to Postgres directly.
- **A reset of a session:** `DISCARD ALL` releases each advisory lock of the session. `RESET ALL` does not. Do not run `DISCARD ALL` on a session that the store holds.
- **Timeouts on the session:** do not set `query_timeout` on the pool of the database. It is a setting of node-postgres on the client, so the store cannot change it. When it fires, node-postgres rejects the query, but the server continues to wait and later grants the lock to a session that nobody uses (see [Evidence](#evidence)). The store sets `statement_timeout` and `lock_timeout` to `0` before it waits, and resets them before it gives the session back.
- **A database built with `migrate: false` where the sequence is missing or stale:** the first operation throws `SchemaDriftError` that names `<schema>.zukhruf_mutex_tokens` as missing, or as stale when the sequence has no ledger row. Provision it at deploy (see [The provision](#the-provision)).
- **The role of the app has no `CREATE` on the schema, on a database built with `migrate`:** the first operation fails with the error of Postgres, and the next operation tries the provision again. See [The grants](#the-grants).
- **The role of the app has no `SELECT` on the ledger:** the first operation fails with the error of Postgres, `permission denied for table zukhruf_schema_drift` (`42501`). See [The grants](#the-grants).
- **The sequence is dropped after the provision:** the next grant fails with the error of Postgres (`relation "<schema>.zukhruf_mutex_tokens" does not exist`), and the call rejects. The store releases the key when it cannot make the token. A new store over a new database object provisions it again.
- **The tokens after a promotion:** a sequence writes its numbers to the WAL in blocks ahead of use. A standby that was promoted with asynchronous replication could perhaps give a token again that the old primary gave. We did not test this. Use synchronous replication if your fenced resource must never see a token two times.

See [failure modes](../concepts/failure-modes.md).

## Options

`new PostgresStore(database, options)` takes a `PostgresDatabase<PostgresDataSource>` of `@zukhruf/database/postgres`, whose `schema` holds the sequence and the ledger of schema-drift, and these options. Both are required.

| Option              | Description                                                                                                                                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `heartbeatInterval` | Milliseconds between two heartbeats of a holder, and the time limit of each heartbeat. It is the longest time that a holder can work after its session ended, before its signal aborts.                                                                                                    |
| `clock`             | The clock of the heartbeat: the wait between two heartbeats, and the time limit of each heartbeat. Give `globalThis` in production; a test gives a fake clock, for example `createClock()` of `@sinonjs/fake-timers` ([`@zukhruf/async`](../../../async/README.md#run-a-wait-on-a-clock)). |

## Evidence

`PostgresStore` is a row of the group test files of the lock-store contract in [`src/lock-stores/`](../../src/lock-stores/): the tests in one process, across processes, across threads, and the tests of a session and of a pool. Each test gets a new database. Its subject is [`src/testing/subjects/postgres.ts`](../../src/testing/subjects/postgres.ts).

Each design error that the review found has a test in [`src/lock-stores/postgres/postgres-store.test.ts`](../../src/lock-stores/postgres/postgres-store.test.ts). The name of the test says what the wrong design broke:

- **A held key is lost within heartbeatInterval when the server stops answering.** A TCP proxy stops forwarding and closes no socket. The signal of the lease aborts with `LeaseLostError` within two intervals. Wrong design: no heartbeat.
- **A session that reconnects silently loses its lease.** The session of the holder hides the end of its connection, and connects again. The server ended the old connection, so the key is free. The signal of the lease aborts within two intervals. Wrong design: a heartbeat that asks about the connection (`SELECT 1`), not the lock.
- **The next acquire after a cancel gets the only session of the pool at once.** The pool of the waiter has one session. After the cancel and the release of the holder, the next acquire of the waiter's store gets the key within 300 ms. Wrong design: a cancel that gets a second session from the pool.
- **A cancelled waiter that the server grants later gives the key to the next waiter.** After the holder releases, a caller in another pool gets the key. Wrong design: a cancel that does not close the waiting session.
- **A role with USAGE on the schema and the sequence, and SELECT on the ledger, can acquire on a database built with migrate: false.** The role has no `CREATE` on the schema. Wrong design: `CREATE SEQUENCE IF NOT EXISTS` in the store.
- **The first acquire on a database built with migrate: false where nothing was made throws SchemaDriftError that names the sequence as missing, and makes nothing.** Wrong design: a store that makes the sequence on its own, or skips the check.
- **The first acquire on a fresh database makes the sequence and its ledger, and a store over another database object of the same server database finds them and mints the next token.** Wrong design: a store that needs a step of the host before its first operation, or a provision that starts the sequence again.
- **The first acquire over the sequence that a host made by hand keeps its value.** The sequence gave tokens up to 41 and has no ledger row; after the first acquire, the next token is 42. Wrong design: a provision with `rows: 'replace'`, which starts the sequence again at 1.
- **The first acquire on a database with a schema makes the sequence and the ledger in that schema, and mints from it.** Wrong design: a declaration, a ledger or a `nextval` that names another schema.
- **Each key that a store holds holds its lock on a connection of its own, which no other key of the store shares.** `pg_locks` shows two backends for two held keys. Wrong design: one session for every key, which Postgres would grant a key again.
- **A cancelled acquire that waits on the server ends its connection, so the server no longer lists the waiting backend.** Wrong design: a cancel that leaves the waiting session lent, or gives it back to the pool.
- **A released key leaves no lock on the session that goes back to the pool.** The next borrower of the one session of the pool holds no advisory lock. Wrong design: a plain `release()` of a session that can still hold the lock.

These facts come from probes before the design. Each probe used `pg` (node-postgres) 8.23.1. The server was PostgreSQL 18.3, except where the item says `postgres:18-alpine`:

- **Locks stack in one session.** One session ran `pg_advisory_lock(-2)` two times. Then `pg_advisory_unlock(-2)` three times returned `true`, `true`, `false`, with the warning `you don't own a lock of type ExclusiveLock`. `pg_locks` showed one row for the number. Thus one session never excludes itself.
- **A plain pool release gives the lock to the next borrower.** In a `pg.Pool` with `max: 1`, client A locked 11 and called `release()`. Client B got the same server process, `pg_locks` still showed 11 as held, and B's `pg_try_advisory_lock(11)` returned `true`. After `release(true)`, `pg_locks` showed no holder.
- **`query_timeout` leaves the lock on the server.** A waiter with `query_timeout: 300` ran `pg_advisory_lock(9)` while another session held 9. The query rejected with `Query read timeout`. When the holder disconnected, `pg_locks` showed the waiter's process holding 9 with `granted` equal to `true`. The client still answered later queries, so nothing told it that it held the lock.
- **The holder check gives back each number.** For the numbers −2, −2⁶³, 2⁶³−1 and 1, the `pg_locks` query found the number that was locked. It answered `false` for 2 and −1. A number sent as the text `'-2'` with `$1::bigint` also matched.
- **`RESET ALL` keeps the locks, and `DISCARD ALL` releases them.** After `RESET ALL`, a session still held its 3 advisory locks. After `DISCARD ALL`, it held 0.
- **`nextval` follows the order of the calls.** With `CACHE 1`, two sessions called `nextval` in turn and got 1, 2, 3, 4, 5, 6. node-postgres returned each number as a string.
- **A closed waiter becomes a phantom waiter, and the key still goes to the next waiter** (`postgres:18-alpine` in Docker). A waiter in `pg_advisory_lock(33)` was destroyed with `release(true)`. Its query rejected at once with `Connection terminated`. While the holder held the key, `pg_stat_activity` still showed the waiter's process as `active`, with `wait_event_type` equal to `Lock`. When the holder released the key, the next waiter got it 2 ms later, and the phantom process was gone.
- **An ended session releases its locks and emits its events.** After `pg_terminate_backend`, the client emitted `error` two times and then `end`. Its lock was gone at once.
- **A role without `CREATE` fails `CREATE SEQUENCE IF NOT EXISTS`, also when the sequence exists** (`postgres:18-alpine` in Docker). The owner created `app_lock_tokens` and gave a new login role `USAGE` on it. That role ran `CREATE SEQUENCE IF NOT EXISTS app_lock_tokens` and got `42501 permission denied for schema public`. Its `nextval('app_lock_tokens')` returned 1. Thus the store runs no DDL.
- The test `Semaphore order across processes` of `src/lock-stores/semaphore.test.ts`, run with a `PostgresStore` row on Postgres over Docker on 2026-12-02 (#6940), gave the permits in the order first, third, second, fourth: the child's waiter, third, passed the second waiter of this process, which waited in memory behind the first. So `PostgresStore` is not a `FifoLockStore` (ADR 0041).
