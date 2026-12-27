# @zukhruf/sql

Each host wrote the mssql code behind the driver-free ports of the zukhruf stores: 11 adapters, 12 pools, 9 timeout settings, 7 error classifiers and 5 cancel paths in 4 repos. A fix reached some copies only, such as the rule that a rollback after `XACT_ABORT` checks `@@TRANCOUNT` first. This package owns the ports and the client, so no host writes one.

`./sqlserver` gives the ports, which name no driver: `SqlServerQueryable`, which the stores call, `SqlServerDataSource`, which also lends one connection to one caller with `reserve()`, the `SqlServerConnection` it lends, with `batch`, and the `SqlServerTransaction` that the work of a transaction of that connection gets; and a class per SQL Server error kind and `quoteIdentifier`. `./mssql` gives a SQL Server client built on mssql that implements them: `MssqlDataSource` and `MssqlTransaction`. mssql owns the pool, the transaction and the parameter types. The package forces the mssql settings that the stores need, and adds what mssql lacks: a signal on each call, the error classes, a transaction that is over when its work settles, and a session reset when a reserved connection goes back ([ADR 0013](./docs/adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md), [ADR 0019](./docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md)). `./postgres` gives the same ports for Postgres (`PostgresQueryable`, `PostgresDataSource`, `PostgresConnection`), its error classes and `quoteIdentifier`; `./postgres-js` gives `PostgresJsQueryable` and `PostgresJsReservedQueryable` over the host's postgres.js, and `./pg` gives `NodePostgresQueryable` over its pg. `./sqlite` gives SQLite's `quoteIdentifier` and imports nothing ([ADR 0016](./docs/adr/0016-the-sqlite-subpath-gives-quoteidentifier-which-refuses-a-nul-and-mssql-becomes-an-optional-peer-as-pg-and-postgres-are.md)). The name follows Go's `database/sql`.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/sql mssql
```

The package installs no driver. `./mssql` runs on the host's mssql, `./postgres-js` on its postgres.js and `./pg` on its pg. `./sqlserver`, `./postgres` and `./sqlite` need none, and their declarations name no driver type, so a host type-checks them with no driver installed ([ADR 0020](./docs/adr/0020-each-driver-has-its-own-subpath-and-the-engine-subpaths-name-no-driver-type.md)).

This program makes a data source and gives it to a database of [`@zukhruf/database`](../database/README.md), and the checkpoint store takes the database. The database takes the port, `SqlServerQueryable`, and the data source implements it. The options are mssql's config. `await using` closes every connection at the end of the block.

```ts title="checkpoints.ts"
import { CheckpointStore } from '@zukhruf/checkpoint';
import { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import { MssqlDataSource } from '@zukhruf/sql/mssql';

await using dataSource = new MssqlDataSource({
  server: 'localhost',
  database: 'app',
  user: 'app',
  password: process.env.SQLSERVER_PASSWORD,
});

const database = new SqlServerDatabase(dataSource, { schema: 'dbo' });
const store = new CheckpointStore(database);
```

The constructor does not log in. The first call connects. A database takes the port as it is, and every store over the database runs its statements on it.

The constructor also takes an ADO.NET connection string, as `connectionString`, with the settings of the pool beside it: mssql's parser reads `Max Pool Size` and `Min Pool Size` from a string, but no idle time. mssql's own parser reads the string. The `pool` settings win over those of the string, and the settings that the package forces win over both ([ADR 0015](./docs/adr/0015-a-stream-gives-the-rows-of-the-first-result-set-as-the-server-sends-them-and-a-data-source-takes-a-connection-string.md)):

```ts
await using dataSource = new MssqlDataSource({
  connectionString: `Server=localhost,1433;Database=app;User Id=app;Password=${password}`,
  pool: { max: 4, idleTimeoutMillis: 300_000 },
});
```

## Run a query

`query` sends one statement with named parameters, and gives the rows. On the data source, mssql borrows a connection for the statement.

```ts
const rows = await dataSource.query(
  'SELECT id, name FROM dbo.customers WHERE region = @region AND active = @active',
  { region: 'EU', active: true },
);
```

A parameter takes its SQL Server type from its JavaScript type, as mssql gives it ([ADR 0009](./docs/adr/0009-parameters-are-named-and-take-their-sql-server-type-from-their-javascript-type-or-from-a-typed-value.md), [ADR 0013](./docs/adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)):

| JavaScript value                | SQL Server type |
| ------------------------------- | --------------- |
| `string`                        | `NVarChar`      |
| an integer that fits in 32 bits | `Int`           |
| a larger integer                | `BigInt`        |
| another `number`                | `Float`         |
| `boolean`                       | `Bit`           |
| `Date`                          | `DateTime2(7)`  |
| `Buffer`                        | `VarBinary`     |
| `null`                          | `NVarChar`      |

mssql sends a `Date` as `DateTime`, which rounds to 1/300 s. The package gives each `Date` input `DateTime2(7)`, and changes nothing else in mssql's table.

An object or an array is a type error. Stringify JSON first.

Each `query` runs its statement inside `sp_executesql`. A `SET` option or a `#temp` table ends with the statement. One statement text can create a `#temp` table, fill it and read it.

## Run a transaction

`transaction` commits when the work resolves, and gives the work's value; it rolls back when the work throws, and rejects with its error. The work gets a `SqlServerQueryable` whose calls run on the connection of the transaction. A `transaction` inside it joins the outer transaction ([ADR 0006](./docs/adr/0006-a-transaction-is-a-callback-that-commits-or-rolls-back-and-a-nested-transaction-is-a-savepoint.md), [ADR 0013](./docs/adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)).

```ts
await dataSource.transaction(
  async (transaction) => {
    await transaction.query(
      'UPDATE dbo.accounts SET balance = balance - @amount WHERE id = @from',
      { amount: 10, from: 1 },
    );
    await transaction.query(
      'UPDATE dbo.accounts SET balance = balance + @amount WHERE id = @to',
      { amount: 10, to: 2 },
    );
  },
  { signal, isolationLevel: 'serializable' },
);
```

When you give no `isolationLevel`, the transaction runs at `read committed`, mssql's default.

Every session runs with `XACT_ABORT ON`, so a run-time error rolls back the whole transaction ([ADR 0007](./docs/adr/0007-every-session-runs-with-xact-abort-on.md)). A work that catches that error and returns does not commit: `transaction` rejects with the error of the statement that rolled it back. An error that does not roll back, such as one of `RAISERROR`, leaves the transaction open, and a work that catches it commits.

No write is lost in silence. When the work resolves but left a `query` unawaited that failed, the transaction rolls back and rejects with that failure, also when the statement never reached the server because its own signal aborted. Only a statement that nobody read counts: a helper or an inner `transaction` that awaits the statement and is itself not awaited rejects as an unhandled rejection, and when the failure left the transaction open, the rest commits. The rule covers `query`: the loop of a `stream` reads the failure of that stream, and the failure of a stream that the work abandons can be lost (zukhruf #10629).

The transaction is over when its work settles. A `query`, a `stream` or an inner `transaction` after that, such as one from a helper that the work did not wait for, rejects with `SqlServerTransactionAlreadyClosedError` and sends nothing ([ADR 0021](./docs/adr/0021-one-class-owns-the-end-of-a-postgres-transaction-and-commit-is-judged-by-its-command-tag.md)). The package does not read the SQL. A `COMMIT` or `ROLLBACK` that the work sends ends the transaction on the server, and SQL Server fails that `query` with 266, so `transaction` rejects, also when the work catches the 266. After its own `COMMIT` the rows are stored, and a later statement runs outside the transaction. SQL Server does not report `COMMIT; BEGIN TRANSACTION` in one `query`: `transaction` resolves, and what ran before that `COMMIT` stays stored when the work throws later. After `ROLLBACK; BEGIN TRANSACTION` in one `query`, `transaction` rejects, and the session returns to the pool with the new transaction open (zukhruf #10630).

## Hold one session in a transaction

A transaction runs all its calls on one connection. A lock that the transaction owns stays until the transaction ends:

```ts
await dataSource.transaction(
  async (transaction) => {
    await transaction.query(
      "EXEC sp_getapplock @Resource = @resource, @LockMode = 'Exclusive', @LockOwner = 'Transaction'",
      { resource: 'rebuild-marts' },
    );
    await transaction.query('EXEC dbo.rebuild_marts', {});
  },
  { signal },
);
```

A `#temp` table does not stay between two calls, in a transaction too: each call is its own `sp_executesql`.

Decided: the data source and its transactions expose no `batch`. A `#temp` table lives inside one `query` call, in a transaction too: each call is its own `sp_executesql` (probed 2026-12-10 on SQL Server 2025 CU11: a `#temp` table made by `query` is gone at the next call of the same transaction; one made by `batch` outlives the commit and reaches the next borrower, since mssql resets nothing). One statement text can create, fill and read a `#temp` table. Work that stages rows across calls stages them in a real table of its own schema, which also survives a KILL; elt #7707 moves its stage there (elt migration item). Only a connection that `reserve()` lends gets `batch`, since its release resets the session, and a session the server cannot reset ends there ([ADR 0019](./docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md); see [Lend one connection](#lend-one-connection)).

## Stream rows

`stream` sends one statement, as `query` does, and gives its rows as the server sends them. The server sends rows only as fast as the loop takes them, so a read of a whole table holds a few rows in memory, not the table ([ADR 0015](./docs/adr/0015-a-stream-gives-the-rows-of-the-first-result-set-as-the-server-sends-them-and-a-data-source-takes-a-connection-string.md)):

```ts
for await (const row of dataSource.stream(
  'SELECT id, body FROM dbo.messages WHERE sent > @since',
  { since },
  { signal },
)) {
  await write(row);
}
```

- The rows are those of the first result set, in the shape that `query` gives.
- A loop that ends early (`break`, `return`, a throw) cancels the statement, and the server stops it. An abort does the same, and the loop throws `signal.reason`.
- In a transaction, `transaction.stream` runs on the session of the transaction, and sees its rows that are not committed yet. Until the loop ends, another call of the same transaction is a TypeError: the session runs one statement at a time.
- A loop in a transaction that ends early ends the transaction: under `XACT_ABORT ON` the cancel rolls it back, so the next call of the transaction and `transaction()` reject.
- When the server or the network ends the session while the loop reads, the loop throws `SqlServerConnectionClosedError`, also when the server had already sent every row.
- `stream` is not on the port `SqlServerQueryable`. Code that streams takes `Pick<SqlServerTransaction, 'stream'>` of `./sqlserver`, which `MssqlDataSource`, its transactions and a reserved connection all meet.

## Cancel with a signal

Each call takes `{ signal }`. mssql takes no signal, so on an abort the package calls mssql's `request.cancel()` and rejects at once with `signal.reason`. An abort while the call waits for a connection rejects at once. An abort while a statement runs sends a TDS attention, and the server stops the statement. A transaction that aborts rolls back. A call whose signal already aborted rejects with its reason and sends nothing, a statement of a transaction too.

No request has a time limit, and no wait for a connection has one. To bound a call, give it a timeout signal ([ADR 0008](./docs/adr/0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)):

```ts
await dataSource.query(
  'EXEC dbo.rebuild_marts',
  {},
  { signal: AbortSignal.timeout(60_000) },
);
```

A login has mssql's limit of 15 s. mssql's `connectionTimeout` option changes it.

## Read an error

An error that SQL Server sent is a `SqlServerError`, or one of its kinds, except for the numbers that give `SqlServerTransactionAlreadyClosedError` or `SqlServerConnectionClosedError`: these two extend `Error` and have no `number` (see [Errors](#errors)). Catch a kind with `instanceof`. Read `number` on a `SqlServerError`, and `isTransient` to decide whether to run the work again ([ADR 0010](./docs/adr/0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)). The package maps mssql's errors to these classes. An mssql error class never reaches the caller.

```ts
import {
  SqlServerError,
  SqlServerUniqueConstraintViolationError,
} from '@zukhruf/sql/sqlserver';

try {
  await dataSource.query('INSERT INTO dbo.users (email) VALUES (@email)', {
    email,
  });
} catch (error) {
  if (error instanceof SqlServerUniqueConstraintViolationError) {
    return 'taken';
  }
  if (error instanceof SqlServerError && error.isTransient) {
    return 'try again';
  }
  throw error;
}
```

The package never retries and never prints. The data source listens to mssql's `'error'` event, so a failed login cannot end the host's process. The call that failed rejects with the same error.

## Quote an identifier

SQL Server, Postgres and SQLite take no name as a parameter. `quoteIdentifier` of each subpath makes a name safe as one identifier of its engine. On SQL Server it quotes as `QUOTENAME` does ([ADR 0011](./docs/adr/0011-quote-identifier-doubles-each-closing-bracket-as-quotename-does-and-refuses-a-name-over-128-characters.md)).

```ts
import { quoteIdentifier } from '@zukhruf/sql/sqlserver';

const table = `${quoteIdentifier(schema)}.${quoteIdentifier('checkpoints')}`;
// quoteIdentifier('a]b') gives '[a]]b]'
```

On Postgres it quotes as pg's `escapeIdentifier` does, and refuses a name over 63 bytes in UTF-8, which Postgres would cut to 63 bytes with only a NOTICE ([ADR 0012](./docs/adr/0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md)).

```ts
import { quoteIdentifier } from '@zukhruf/sql/postgres';

const table = `${quoteIdentifier(schema)}.${quoteIdentifier('checkpoints')}`;
// quoteIdentifier('a"b') gives '"a""b"'
```

On SQLite it quotes as SQLite reads a quoted identifier, and refuses a name that holds a NUL, which ends SQLite's SQL text. It keeps every other name, the empty one and a name of any length too ([ADR 0016](./docs/adr/0016-the-sqlite-subpath-gives-quoteidentifier-which-refuses-a-nul-and-mssql-becomes-an-optional-peer-as-pg-and-postgres-are.md)). The subpath imports no driver, so it serves `node:sqlite`, better-sqlite3 and DuckDB's SQLite scanner alike.

```ts
import { quoteIdentifier } from '@zukhruf/sql/sqlite';

database.exec(`CREATE TABLE ${quoteIdentifier('a"b')} (v)`);
// quoteIdentifier('a"b') gives '"a""b"'
```

## Use the Postgres ports

`./postgres` gives `PostgresQueryable`, the same port for Postgres. `./postgres-js` and `./pg` each give an adapter over the host's own driver. The host installs `postgres` or `pg` ([ADR 0012](./docs/adr/0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md)).

```ts
import postgres from 'postgres';

import { CheckpointStore } from '@zukhruf/checkpoint';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { PostgresJsQueryable } from '@zukhruf/sql/postgres-js';

const sql = postgres(process.env.DATABASE_URL ?? '');
const database = new PostgresDatabase(new PostgresJsQueryable(sql), {
  schema: 'public',
});
const store = new CheckpointStore(database);
```

With pg, use `new NodePostgresQueryable(pool)` of `@zukhruf/sql/pg` over the host's `Pool`. `postgres`, `pg` and `@types/pg` are optional peers: the host installs the driver it uses, and the adapter imports only its types, so the package and the host share one copy of the driver.

`PostgresJsReservedQueryable` of `@zukhruf/sql/postgres-js` takes a connection that the host reserved with `sql.reserve()`. Every call and every transaction runs on that connection, so each sees its TEMP tables, its settings and its session locks. The host reserves the connection and releases it ([ADR 0014](./docs/adr/0014-postgres-js-queryable-takes-a-reserved-connection-and-runs-each-statement-with-parameters-prepared.md)). It lends no connection: `reserve()` is on `PostgresJsQueryable`, over the pool ([ADR 0019](./docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md)).

```ts
await using reserved = await sql.reserve();
const queryable = new PostgresJsReservedQueryable(reserved);
await queryable.query('CREATE TEMP TABLE staged (id int)', []);
await queryable.transaction(async (transaction) => {
  await transaction.query('INSERT INTO staged (id) VALUES ($1)', [1]);
});
```

A parameter is positional, written `$1`, `$2` and on. It is a `string`, `number`, `bigint`, `boolean`, `Date`, `Uint8Array` or `null`; the driver writes it. An object or an array is a type error. Stringify JSON first.

```ts
const rows = await queryable.query(
  'SELECT id, name FROM customers WHERE region = $1 AND active = $2',
  ['EU', true],
);
```

On postgres.js, a statement with parameters runs as a prepared statement, so a later run of it on the connection sends no Parse. postgres.js keeps at most 1000 of them on a connection and closes the oldest, and a pool that the host made with `prepare: false` prepares none. pg runs each statement unnamed: it keeps a named one with no bound, and it never waits for a Describe.

`transaction` commits when the work resolves, and gives the work's value; it rolls back when the work throws, and rejects with its error, also when the server or the network ends the connection during the ROLLBACK. The work gets a `PostgresQueryable` whose calls run on the connection of the transaction. A `transaction` inside it joins the outer transaction and makes no savepoint, as on SQL Server; an inner `isolationLevel` is a `TypeError`. When you give no `isolationLevel`, the transaction runs at the session's level, `read committed` unless the server or the role sets another.

A transaction resolves only when Postgres committed it ([ADR 0021](./docs/adr/0021-one-class-owns-the-end-of-a-postgres-transaction-and-commit-is-judged-by-its-command-tag.md)). After a statement fails, Postgres refuses the rest of the transaction and answers its COMMIT with ROLLBACK. So a work that catches the failure and returns does not commit: `transaction` rejects with the first failure that Postgres sent, not with the 25P02 of a later statement, also when the work throws that 25P02. This includes a work that only reads: use a savepoint, or read outside the transaction. Any other error that the work throws comes back unchanged. When no statement of the transaction failed, but Postgres still answered ROLLBACK, as after a failed call of the reserved connection itself, it rejects with `PostgresError` 25P02. A work that undoes the failure with `ROLLBACK TO SAVEPOINT` commits, except on a `PostgresJsQueryable` over the pool: postgres.js's `sql.begin` rolls back after any failure.

No write is lost in silence. When the work resolves but left a `query` unawaited that failed, the transaction rolls back and rejects with that failure, also when the statement never reached the server: its value did not serialize, or its own signal aborted. It does the same for a `query` or an inner `transaction` that it refused, as below or for an inner `isolationLevel`, and that nobody awaits. The rule does not cover an inner `transaction` whose own work failed or whose own signal aborted: when nobody awaits it, its failure is an unhandled rejection, and the rest commits unless Postgres saw the failure. A failure that the work awaited is the work's to handle: when it catches one that did not abort the transaction on the server, the transaction commits, except on a `PostgresJsQueryable` over the pool: postgres.js's `sql.begin` rolls back after any failed statement that it got. It never gets a statement whose signal had aborted before the call. On postgres.js, a statement that still waits in the connection's queue when the work resolves can be withdrawn by its own signal after the decision to commit. The rest then commits, `transaction` resolves, and the failure is an unhandled rejection.

Await each helper and each inner `transaction` that you start. When the work resolves and a helper still waits for a statement, the transaction waits for that statement and gives the helper one turn of the event loop. Then it rejects and stores nothing if the statement failed or the helper sent another one, and else it commits. It does not wait for the helper itself, so a helper that never ends does not hold the commit. Two cases stay with you, and the failure of the helper is an unhandled rejection in both: a statement of a helper that failed while the work still ran, without a failure on the server, and a helper that waits for something other than a statement when the work resolves.

The transaction is over when its work settles. A statement or an inner `transaction` after that, such as one from a helper that the work did not wait for, rejects with `PostgresTransactionAlreadyClosedError` and sends nothing. An inner `transaction` is over when its call settles: a call after that on the transaction that its work got rejects with the same error, also while the outer transaction is open.

Await one inner `transaction` before you make the next call on the outer transaction. A `query` or a second inner `transaction`, while the first one still runs, rejects at once with a `TypeError` and sends nothing, and the first one goes on: both would run in the one transaction of the connection, where no lock separates them ([ADR 0024](./docs/adr/0024-of-a-postgres-transaction-and-its-inner-ones-only-the-innermost-that-runs-takes-a-call.md)). In the work of an inner `transaction`, make each call on the transaction that this work gets, also to open another one. While no inner `transaction` runs, statements may go out at once: `Promise.all` of several `query` calls on one transaction runs them in the order sent. In a `Promise.all` of a `query` and an inner `transaction` the order counts: the `query` first runs, and after the `transaction` it is refused. pg 8 gives a deprecation warning when a statement waits for another one of its client, because pg 9 removes its queue.

Do not end the transaction in the work, with `COMMIT`, `ROLLBACK` or `PREPARE TRANSACTION`. At the end the package asks Postgres whether the transaction is still open, in the round trip of its own COMMIT or ROLLBACK. When it is not, `transaction` rejects with `PostgresTransactionAlreadyClosedError`, also when the text of the work then failed, the work threw or the signal aborted, since rows can be stored: those before its own `COMMIT` stay. After a `COMMIT` or `ROLLBACK` that succeeded, each later statement of the work rejects with that error too and sends nothing, except on postgres.js after a text with a COPY, which has no tags: there a later statement runs, outside the transaction. A statement that was sent before the answer to it came still runs, outside the transaction. A `COMMIT` or `ROLLBACK` that you send on the lent connection itself while `connection.transaction(...)` runs makes that transaction reject in the same way. `ROLLBACK TO SAVEPOINT` ends nothing; the package asks Postgres after it, one round trip more. A `BEGIN` in the same text or flight behind a `ROLLBACK TO SAVEPOINT`, which Postgres ignores with a warning, makes `transaction` reject with that error, where it resolved before. On a reserved connection of postgres.js, one awaited `BEGIN` does so too: a `ROLLBACK TO SAVEPOINT` and a statement that fails were in flight together, the work caught the failure, and a text with a `ROLLBACK TO SAVEPOINT` and a COPY came before the `BEGIN`. A mark that only the transaction of the package has would remove both cases. The question is `SAVEPOINT zukhruf_end; RELEASE zukhruf_end`, so a log of all statements shows two more for each transaction.

The package does not see such an end in three cases, and `transaction` can then resolve without a row, or reject with the error of the work or the reason of an abort although rows are stored:

- The work ended the transaction and began another one itself, and nothing that the package reads shows it. Postgres then says that a transaction is open. That is so for a text that failed, with the `BEGIN` in it (`COMMIT; BEGIN; SELECT 1/0`) or after it, for `ROLLBACK AND CHAIN`, for `PREPARE TRANSACTION` and then `BEGIN`, on postgres.js for a text with a COPY (`COMMIT; BEGIN; COPY …`), and for a call on the lent connection itself that sends `COMMIT; BEGIN`.
- The signal aborts a transaction of a `PostgresJsQueryable` over the pool, which rejects at once with the reason.
- Another session cancels the end of the transaction with `pg_cancel_backend`, after the work sent its own `COMMIT`. The transaction then always rejects, but its error can be that of the cancel or of the work.

Over a reserved connection of postgres.js, the transaction sends BEGIN with its first statement, and COMMIT right after the statements that the work left unawaited, as Npgsql and elt's load do: on a warm connection the work below takes 2 flights, where postgres.js's `sql.begin` takes 3. A statement that goes out before the answer to BEGIN has `SAVEPOINT zukhruf_begun` and `RELEASE zukhruf_begun` in front of it, in the same flight. Postgres refuses them outside a transaction and skips the rest, so a BEGIN that it refuses stores nothing. `SAVEPOINT zukhruf_end` and its `RELEASE` go out before the COMMIT, in the same flight. Two works take one flight more than their statements need. After a `ROLLBACK TO SAVEPOINT` the package asks Postgres whether the transaction is still open. And when a helper that the work did not wait for still waits for a statement, COMMIT waits for the answer to that statement.

```ts
await queryable.transaction(async (transaction) => {
  await transaction.query('INSERT INTO staged (id) VALUES ($1)', [1]);
  void transaction.query('INSERT INTO staged (id) VALUES ($1)', [2]);
  void transaction.query('INSERT INTO staged (id) VALUES ($1)', [3]);
});
```

Each call takes `{ signal }`. An abort of a query rejects at once with `signal.reason`:

- `PostgresJsQueryable` passes the signal to postgres.js: a running query gets a cancel request on a connection of its own, and a transaction that waits for a connection leaves the queue.
- `NodePostgresQueryable` runs `pg_cancel_backend` with the backend's process id on another client of the pool, since pg has no cancel in its API. That cancel waits for a free client: in a pool of one, the query runs on until it ends. A cancel that fails, such as one whose connect fails, is dropped, as postgres.js drops its own. So an abort of a query promises only that the call rejects: the statement may still run to its end on the server. The client goes back to the pool when its statement ends.

An abort of a transaction rejects with the reason once the transaction ended, so the next call on that connection runs outside it:

- The reason replaces an error that the work threw, when the abort comes before `transaction` rejected.
- An abort before COMMIT went out rolls the transaction back, also when the work already resolved. When Postgres already committed it, the transaction resolves, since the rows are stored.
- When the connection ends before Postgres answered the COMMIT, the transaction rejects with the error of the connection and not with the reason: the rows can be stored. The same holds for an answer that leaves the outcome open: an error of severity `FATAL` or `PANIC`, which ends the session, such as the 57P01 of a server that shuts down or the error of a pooler that lost the server, and a SQLSTATE of class 08 or 40003. pg gives the severity in the language of the server, so with an `lc_messages` that does not say `ERROR` each error of the COMMIT comes in place of the reason there.
- On `NodePostgresQueryable` and its reserved connection, a transaction also waits until the cancels of its statements landed. A cancel that gets no answer for 5 seconds closes the client, and the transaction rejects. The 5 seconds run on the real clock inside the library, which [root ADR 0004](../../docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md) does not allow, until the class takes the clock as a required input in a later release, together with its hosts (#11409). That includes the cancel of one statement by its own signal: when the work resolved, the transaction then rejects with `PostgresConnectionClosedError` and stores nothing. When the work threw, it rejects with that error, also when the server or the network ends the connection during that wait.
- A `PostgresJsQueryable` over the pool rejects at once, and postgres.js ends the transaction before it lends the connection again. An abort while its COMMIT is on the way can then reject although the rows are stored.

A COMMIT that fails, as at a deferred constraint, is followed by a ROLLBACK, one round trip more, and `transaction` rejects with the error of the COMMIT. When the COMMIT already ended the transaction, Postgres refuses that ROLLBACK, and its log has the error "ROLLBACK AND CHAIN can only be used in transaction blocks". The pool of postgres.js sends no such ROLLBACK. On pg, a work that catches a failure of Postgres and returns takes this round trip too.

A call whose signal already aborted rejects with its reason and sends nothing. In a transaction, the work can catch that rejection and commit without the statement.

An error that Postgres sent is a `PostgresError`, or one of its kinds, with `sqlState` and `isTransient`. A connection that the network ended under a call is `PostgresConnectionClosedError`: pg's `ECONNRESET`, as Prisma's pg adapter maps it, and postgres.js's `CONNECTION_CLOSED`. So is a call after the host ended postgres.js: `CONNECTION_ENDED`, or `CONNECTION_DESTROYED` when `sql.end({ timeout })` ran out. And so is a call of `NodePostgresQueryable` after the host called `pool.end()`, with pg-pool's error as its cause.

## Lend one connection

Some work needs one session between calls: a session advisory lock, a `SET`, a TEMP table, or SQL Server's `EXECUTE AS … WITH NO REVERT`. `reserve()` takes one connection of the pool and lends it to the caller alone, until it releases or destroys it ([ADR 0019](./docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md)). `PostgresJsQueryable` and `NodePostgresQueryable` implement `PostgresDataSource`, the port with `reserve`, which gives a `PostgresConnection`; `MssqlDataSource` implements `SqlServerDataSource`, which gives a `SqlServerConnection`. The ports are on `./postgres` and `./sqlserver` and name no driver, so a host that only borrows types them with no driver installed ([ADR 0020](./docs/adr/0020-each-driver-has-its-own-subpath-and-the-engine-subpaths-name-no-driver-type.md)). `await using` releases the connection:

```ts
{
  await using connection = await dataSource.reserve({ signal });
  await connection.query('SELECT pg_advisory_lock($1::bigint)', [lock]);
  // …
  await connection.query('SELECT pg_advisory_unlock($1::bigint)', [lock]);
} // released: back to the pool as it is
```

- An abort while `reserve` waits for a connection rejects with `signal.reason`; a connection that comes later goes back to the pool.
- Each call and each transaction of the connection runs on its session. A call after `release()` or `destroy()` rejects with `PostgresConnectionClosedError` or `SqlServerConnectionClosedError`. A second `release()` or `destroy()` does nothing.
- A connection runs one transaction at a time. On Postgres, a second `transaction` while the first one runs rejects at once with a `TypeError` and sends nothing, and the first one goes on; so does one on a connection that the host reserved, under `PostgresJsReservedQueryable` ([ADR 0023](./docs/adr/0023-a-postgres-connection-runs-one-transaction-at-a-time-and-refuses-a-second-one.md)). Await the first, or call `transaction` on the data source, which takes another connection for each.
- `ended` aborts, with that error, when the server or the network ends the connection while it is lent. pg tells it at once. postgres.js 4.3.0 gives no event for one connection, so on `PostgresJsQueryable` `ended` aborts at the first call that finds the connection closed.
- `destroy()` ends the connection, also while a statement runs, and the server drops its locks and settings. pg removes the client from its pool, and a backend that runs a statement is ended with `pg_terminate_backend` from another client of the pool. postgres.js has no destroy: the connection's running calls get a cancel, and the connection ends its own backend with `pg_terminate_backend(pg_backend_pid())`, which a role may run on its own backend.
- On Postgres, `release()` gives the connection back as it is, as pg, postgres.js and pgxpool do: a session that still holds a lock or a setting is the borrower's to undo first, or to `destroy()`. A connection with a statement running or a transaction open is destroyed instead.
- On SQL Server, `release()` resets the session first (sp_reset_connection, as tedious's `reset` sends it, which applies the package's login settings, `XACT_ABORT ON`, again), as SqlClient resets each pooled connection. A connection with a call running or a transaction open, or whose session the server cannot reset, as after `EXECUTE AS … WITH NO REVERT`, is destroyed: mssql's pool would lend it again.

A SQL Server connection has `batch(sql)`: one ad hoc batch, with no parameters and not in `sp_executesql`, so a `SET` option, a `#temp` table and `EXECUTE AS` stay on the session until `release()`. It gives the rows of each result set. `query` still runs in `sp_executesql`; `query`, `stream` and `transaction` see the session, and the work of its `transaction` gets a `SqlServerTransaction`, which streams too. The calls run one at a time, in call order. A call while a stream of the connection is open, or while a transaction of the connection runs, is a `TypeError`: run it on the transaction, as SqlClient refuses a command without the transaction of its connection.

```ts
import { MssqlDataSource } from '@zukhruf/sql/mssql';

{
  await using connection = await dataSource.reserve({ signal });
  await connection.batch(`EXECUTE AS USER = N'reader' WITH NO REVERT`);
  await connection.batch('SET SHOWPLAN_XML ON');
  const [plans] = await connection.batch(sql);
} // the reset fails after NO REVERT, so the connection ends
```

The SQL Server connection runs the package's statement and transaction code over mssql's internal parent contract (`acquire`, `release`, `config`, `connected`), as mssql's own `Transaction` does. Its tests run on the mssql that the peer range installs.

`PostgresJsReservedQueryable`, over a connection that the host reserved itself, lends none, and a reserved connection lends none either.

## Errors

| Error                                                                       | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SqlServerUniqueConstraintViolationError`                                   | A duplicate key: 2601, 2627, 1505.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `SqlServerForeignKeyConstraintViolationError`                               | A foreign key refuses the change: 547 whose message names a `FOREIGN KEY` or `REFERENCE` constraint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SqlServerCheckConstraintViolationError`                                    | A `CHECK` constraint refuses the change: 547 whose message names a `CHECK` constraint. A 547 in a session whose language is not English gives `SqlServerError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SqlServerNullConstraintViolationError`                                     | A `NULL` in a `NOT NULL` column: 515.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `SqlServerTableDoesNotExistError`                                           | The table or view is not there: 208.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SqlServerColumnNotFoundError`                                              | The column is not there: 207.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SqlServerTransactionWriteConflictError`                                    | The server chose this transaction as the deadlock victim: 1205.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SqlServerTransactionAlreadyClosedError`                                    | A `query`, a `stream` or an inner `transaction` of a SQL Server transaction after its work settled, or after the work sent `ROLLBACK; BEGIN TRANSACTION` in one `query` (Prisma kind `TransactionAlreadyClosed`): nothing went to the server. Or the server's answer to a commit or a rollback with no open transaction: 3902, 3903, 3971. It extends `Error` and has no `number`; the server's error is its `cause` ([ADR 0021](./docs/adr/0021-one-class-owns-the-end-of-a-postgres-transaction-and-commit-is-judged-by-its-command-tag.md)).                                                                                                                                                                                         |
| `SqlServerAuthenticationFailedError`                                        | The server refused the login: 18456, or the reason of 18470 (the login is disabled), 18486 (locked out), 18487 (its password expired) or 18488 (its password must change).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SqlServerDatabaseDoesNotExistError`                                        | The database cannot be opened: 4060.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SqlServerDatabaseAlreadyExistsError`                                       | `CREATE DATABASE` of a name that exists: 1801.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SqlServerTooManyConnectionsError`                                          | The server has no free connection: 5828.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SqlServerLengthMismatchError`                                              | A value is too long for its column: 2628.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `SqlServerInconsistentColumnDataError`                                      | A value cannot convert to `uniqueidentifier`: 8169.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `SqlServerInvalidInputValueError`                                           | A value does not convert to the type it goes to: 8114, 245, 241 (text that is no date or time). A type with no conversion to another, 206, is a plain `SqlServerError`, as Postgres's 42804 is.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SqlServerValueOutOfRangeError`                                             | A value is out of range for its type, such as an arithmetic overflow: Prisma's 57 numbers, from 108 to 9839 ([ADR 0010](./docs/adr/0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SqlServerLockTimeoutError`                                                 | The lock timeout of the session passed: 1222.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `SqlServerPermissionDeniedError`                                            | The login has no permission: 229, 230, 262, 297 (a permission an action needs, such as ALTER on the schema of a view that `sp_refreshview` refreshes), or 300, which SQL Server 2022 and later send before 297 for a server permission such as `VIEW SERVER PERFORMANCE STATE`.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `SqlServerError`                                                            | Any other number that SQL Server sent. The base class of the kinds above, except `SqlServerTransactionAlreadyClosedError`. When the server sends several errors for one statement, the first gives the class and the number, as SqlClient's `SqlException.Number` does; `cause` is mssql's error of the last one, and its `precedingErrors` holds the earlier ones. A host's own adapter over tedious or mssql gets the same classes from `mapDriverError(error)`.                                                                                                                                                                                                                                                                      |
| `SqlServerConnectionClosedError`                                            | The server or the network ended the session: mssql's or tedious's `ESOCKET`, `ECONNCLOSED`, `ECONNRESET`, `ECLOSE` or `EINVALIDSTATE`, or the server's 596, "the session is in the kill state". Which one comes depends on when a KILL lands. The package does not borrow again. Also a call of a reserved connection after `release()` or `destroy()`, and `ended.reason` of one whose session the server or the network ended.                                                                                                                                                                                                                                                                                                        |
| `SqlServerDatabaseNotReachableError`                                        | A connect reached no server: mssql's `ETIMEOUT`, `EINSTLOOKUP`, `ESOCKET` before the login, or `ELOGIN` with no server number (Prisma kind `DatabaseNotReachable`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TypeError`                                                                 | A call of a reserved SQL Server connection while a stream of it is open or a transaction of it runs. On Postgres, a `transaction` on a lent connection while one of it runs, and a statement or an inner `transaction` beside an inner one that runs in the same transaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `signal.reason`                                                             | The caller's signal aborted the call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `RangeError`                                                                | `quoteIdentifier` got a name longer than 128 characters on SQL Server, longer than 63 bytes in UTF-8 on Postgres, or holding a NUL on SQLite.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PostgresError` and its kinds (`PostgresUniqueConstraintViolationError`, …) | An error that Postgres sent, by SQLSTATE ([ADR 0012](./docs/adr/0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md)). A SQLSTATE with no kind gives `PostgresError`. A COMMIT that Postgres answers with ROLLBACK gives the first failure that Postgres sent, or `PostgresError` 25P02 when no statement of the transaction failed. A host's own adapter over pg or postgres.js gets the same classes from `mapDriverError(error)`.                                                                                                                                                                                                                                             |
| `PostgresConnectionClosedError`                                             | The network ended the connection under a call: pg's `ECONNRESET` (Prisma kind `ConnectionClosed`), or postgres.js's `CONNECTION_CLOSED`. Or the host ended postgres.js: `CONNECTION_ENDED`, or `CONNECTION_DESTROYED` when the timeout of `sql.end` ran out. Or the host ended pg's pool: pg-pool's "Cannot use a pool after calling end on the pool", which carries no code, so `NodePostgresQueryable` maps it by its pool's state. Also a call of a reserved connection after `release()` or `destroy()`, and `ended.reason` of one that the server or the network ended. Or, on pg, a transaction whose work resolved, when the cancel of one of its statements got no answer for 5 seconds, so that the package closed the client. |
| `PostgresTransactionAlreadyClosedError`                                     | A statement or an inner `transaction` of a Postgres transaction after its work settled, also of an inner one whose outer transaction is still open, or after the work sent its own `COMMIT` or `ROLLBACK` (Prisma kind `TransactionAlreadyClosed`). Nothing went to the server. Also `transaction` itself, after such a `COMMIT` or `ROLLBACK`, or when a helper that the work did not wait for sent another statement ([ADR 0022](./docs/adr/0022-a-postgres-transaction-whose-work-lost-a-part-of-itself-rejects.md)).                                                                                                                                                                                                                |

A login that the server refuses carries its number, 18456, or 18470, 18486, 18487 or 18488 when the server names the reason, and gives `SqlServerAuthenticationFailedError`: at the first connect, and at each new connection that a later call needs, as after the login was disabled. A connect that reaches no server (`ETIMEOUT`, `EINSTLOOKUP`, `ESOCKET` before the login, `ELOGIN` with no server number) gives `SqlServerDatabaseNotReachableError` (Prisma kind `DatabaseNotReachable`), a class of its own that extends `Error`, as `SqlServerConnectionClosedError` does: the server sent no number.

## What the package does not do

- **It does not retry.** The caller decides. SqlClient ships its retry off, and EF Core's execution strategy is above the driver ([ADR 0010](./docs/adr/0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md)).
- **It does not reset a Postgres session.** `release()` gives a Postgres connection back as it is; the borrower that changed the session destroys it ([ADR 0019](./docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md)). Only a reserved SQL Server connection resets at release, and only it has `batch`: the data source and its transactions run each statement inside `sp_executesql` ([ADR 0013](./docs/adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)).
- **It does not make savepoints.** No consumer rolls back part of a transaction, and under `XACT_ABORT ON` a SQL error dooms the whole transaction ([ADR 0013](./docs/adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)).
- **It does not take a typed value.** mssql's type for each JavaScript type applies. A typed value waits for a consumer that asks first.
- **It does not do Always Encrypted.** tedious, the driver under mssql, does not support it.
- **It does not read CDC.** CDC is plain T-SQL over `cdc.fn_cdc_get_*`, which `query` runs.
- **It does not build queries and is not an ORM.** A store writes its SQL.
- **It does not bulk copy or take table-valued parameters yet, and `query` gives one result set.** Each waits for a consumer that asks first. `stream` gives the first result set, as `query` does, and only `batch` of a reserved SQL Server connection gives each result set ([ADR 0015](./docs/adr/0015-a-stream-gives-the-rows-of-the-first-result-set-as-the-server-sends-them-and-a-data-source-takes-a-connection-string.md)).
- **It does not set a request time limit.** The caller's signal bounds the work ([ADR 0008](./docs/adr/0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)).

## Who uses it

| Consumer                    | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Record                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@zukhruf/checkpoint`       | Its one `CheckpointStore` takes a `SqlServerDatabase` or `PostgresDatabase` of `@zukhruf/database`, which take these ports (root ADR 0016); its SQL Server driver quotes names with `quoteIdentifier` (#9096).                                                                                                                                                                                                                                                                                                                                                      |
| `@zukhruf/schema-drift`     | Takes the ports in place of its own session types; reads with `Pick<SqlServerQueryable, 'query'>`; knows a missing ledger by `SqlServerTableDoesNotExistError` and `PostgresTableDoesNotExistError`; quotes names with `quoteIdentifier`.                                                                                                                                                                                                                                                                                                                           | #6882; [schema-drift ADR 0015](../schema-drift/docs/adr/0015-the-postgres-and-sql-server-paths-take-a-driver-free-session-a-fourth-copy-of-the-session-ports.md) |
| `@zukhruf/retrieval`        | Takes `Pick<SqlServerQueryable, 'query'>` and `Pick<PostgresQueryable, 'query'>`; quotes names with `quoteIdentifier`.                                                                                                                                                                                                                                                                                                                                                                                                                                              | #6882                                                                                                                                                            |
| `@zukhruf/model-middleware` | Takes `Pick<SqlServerQueryable, 'query'>`; quotes names with `quoteIdentifier` (#9096).                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | #6882                                                                                                                                                            |
| `@zukhruf/database`         | Takes `PostgresQueryable` and `SqlServerQueryable` (and their isolation levels) and runs each database's `transaction(work)` through the queryable's `transaction`; its `reserve()` takes the ports `PostgresDataSource` and `SqlServerDataSource`, which lend a `PostgresConnection` or `SqlServerConnection`.                                                                                                                                                                                                                                                     |
| `@zukhruf/vectors`          | Its tests use `MssqlDataSource` in place of mssql; it takes no port.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | #6882                                                                                                                                                            |
| `@zukhruf/mutex`            | Quotes names with `quoteIdentifier`. `PostgresStore` takes a `PostgresDatabase<PostgresDataSource>` of `@zukhruf/database` and reserves a `PostgresConnection` for each key that it holds or waits for; `SqlServerStore` takes a `SqlServerDatabase` and runs each statement on its `SqlServerQueryable`. The session ports of the stores are gone.                                                                                                                                                                                                                 | mutex ADRs 0049, 0050                                                                                                                                            |
| elt                         | `new MssqlDataSource(…)` in place of the SDK's mssql pools, and `transaction()` in place of its pinned session; `stream` for its reads of whole tables and of `CHANGETABLE`; `PostgresJsQueryable` for its destination, and over the load's reserved connection for its checkpoints, which becomes `PostgresJsReservedQueryable` (#9192). A load stages in a real table of its own schema in place of a `#temp` table (#7707). Quotes Postgres names with `quoteIdentifier` of `./postgres` (#8660); its four hosts of `./sqlserver` list mssql themselves (#8654). | elt #7707, #7665, #5434, #7827, #7826 (elt 54c74a9e), #8660, #8654 (elt d1c0323f)                                                                                |
| deepagents                  | `new MssqlDataSource(…)` in place of `sqlServerSession(pool)`; `NodePostgresQueryable` for its pg store.                                                                                                                                                                                                                                                                                                                                                                                                                                                            | deepagents #7061, #5074                                                                                                                                          |
| datahub                     | `new MssqlDataSource(…)` in place of its 3 mssql pool sites.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | datahub #2320                                                                                                                                                    |
| text2sql                    | `new MssqlDataSource(…)` in place of its pool manager.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | text2sql #134, #552                                                                                                                                              |

The changes that callers see:

| #   | Before                                                                                                                                               | After                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `import type { SqlServerSession } from '@zukhruf/checkpoint/sqlserver'`                                                                              | `import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver'`, in all 4 stores                                                                                                                                                                                                                                                                                                       |
| 2   | A hand-written `sqlServerSession(pool)` over mssql                                                                                                   | `new MssqlDataSource(config)`, with the host's mssql config , passed to the store as it is                                                                                                                                                                                                                                                                                                |
| 3   | Parameters `Record<string, unknown>`                                                                                                                 | `Record<string, SqlServerParameter>`; an object or an array is a type error (stringify JSON)                                                                                                                                                                                                                                                                                              |
| 4   | `transaction(work)` gives `Promise<void>`                                                                                                            | `transaction<T>(work, { signal, isolationLevel })` gives the work's value; the work gets a `SqlServerQueryable`, and a stub returns `work(x)` (ADR 0017)                                                                                                                                                                                                                                  |
| 5   | `Object(error).number`, `mssql.RequestError`                                                                                                         | `error instanceof SqlServerTableDoesNotExistError` (or another kind); `error.number` on a `SqlServerError`                                                                                                                                                                                                                                                                                |
| 6   | mssql's 15 s request limit and tarn's 30 s borrow limit                                                                                              | No limit: pass `AbortSignal.timeout(ms)`                                                                                                                                                                                                                                                                                                                                                  |
| 7   | `XACT_ABORT` as the server default                                                                                                                   | Every session runs `XACT_ABORT ON`                                                                                                                                                                                                                                                                                                                                                        |
| 8   | mssql's `SELECT 1` on each borrow                                                                                                                    | mssql's socket check on each borrow                                                                                                                                                                                                                                                                                                                                                       |
| 9   | An mssql pool of one connection as a pinned session                                                                                                  | `transaction()`                                                                                                                                                                                                                                                                                                                                                                           |
| 10  | A `Date` parameter as `DateTime`                                                                                                                     | A `Date` parameter as `DateTime2(7)`                                                                                                                                                                                                                                                                                                                                                      |
| 11  | `SqlServerDataSource`, `SqlServerTransaction` of `@zukhruf/sql/sqlserver`; `NodePostgresQueryable`, `PostgresJsQueryable` of `@zukhruf/sql/postgres` | Of `@zukhruf/sql/mssql`, `@zukhruf/sql/pg` and `@zukhruf/sql/postgres-js` ([ADR 0020](./docs/adr/0020-each-driver-has-its-own-subpath-and-the-engine-subpaths-name-no-driver-type.md)); an `@zukhruf/nx` migration moves the imports                                                                                                                                                      |
| 12  | The classes `SqlServerDataSource` and `SqlServerTransaction`, and the type `SqlServerConnection`, of `@zukhruf/sql/mssql`                            | `MssqlDataSource` and `MssqlTransaction` of `@zukhruf/sql/mssql`, named for their driver; `SqlServerDataSource`, `SqlServerConnection` and `SqlServerTransaction` are the driver-free ports of `@zukhruf/sql/sqlserver` that they implement (#9192). The `@zukhruf/nx` migration `rename-mssql-classes` renames the imports and their uses, and moves the import of `SqlServerConnection` |

## The same concepts in other systems

| Concept                 | Other systems                                                                                                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Data source             | Go `sql.DB` ([database/sql](https://pkg.go.dev/database/sql)); .NET `DbDataSource` ([docs](https://learn.microsoft.com/en-us/dotnet/api/system.data.common.dbdatasource)); Npgsql `NpgsqlDataSource` (`src/Npgsql/NpgsqlDataSource.cs:19`); pg `Pool`; mssql `ConnectionPool`. |
| Transaction             | Go `sql.Tx`; .NET `DbTransaction`; mssql `Transaction`; Kysely `Transaction`; Prisma `Transaction` (`@prisma/driver-adapter-utils` 7.10.1 `dist/index.d.ts:382`); postgres.js `sql.begin`.                                                                                     |
| Reserved connection     | JDBC `java.sql.Connection`; Npgsql `NpgsqlConnection`; postgres.js `sql.reserve()`; pg `pool.connect()`.                                                                                                                                                                       |
| Queryable               | Prisma `SqlQueryable` (`dist/index.d.ts:357`); sqlc `DBTX`; Drizzle `PgSession`.                                                                                                                                                                                               |
| No query on a borrow    | mssql `validateConnection: 'socket'` (`mssql/lib/tedious/connection-pool.js:139-147`); Go `driver.Validator.IsValid` (a flag); Knex `connection.connected`; SqlClient runs none.                                                                                               |
| Signal                  | Go `context.Context`; .NET `CancellationToken`; Kysely `{ signal }` (`kysely/dist/driver/driver.d.ts:20`); postgres.js `.signal()`. mssql takes none; it has `request.cancel()`.                                                                                               |
| Parameter               | Go `sql.Named`; .NET `SqlParameter`; mssql `getTypeByValue` (`mssql/lib/shared.js:46-98`); Kysely and Knex infer from the JavaScript type.                                                                                                                                     |
| SQL Server error, kinds | Prisma `MappedError` kinds (`@prisma/adapter-mssql` 7.10.1 `dist/index.mjs:468-585`); Go `mssql.Error{Number}`; .NET `SqlException.Number`; Npgsql `PostgresException.SqlState`; mssql `RequestError.number`.                                                                  |
| Transient               | .NET `DbException.IsTransient`; EF Core `SqlServerTransientExceptionDetector` (175 numbers: its case list without 203); SqlClient `BaselineTransientErrors` (20, retry off by default); Npgsql `PostgresException.IsTransient`.                                                |
| Stream                  | Go `Rows` (`DB.QueryContext`, `Tx.QueryContext`); .NET `DbDataReader`; postgres.js `cursor()` (`src/query.js:169-213`); mssql `request.toReadableStream()`.                                                                                                                    |
| Quote identifier        | T-SQL `QUOTENAME`; SqlClient `SqlCommandBuilder.QuoteIdentifier`; Npgsql `NpgsqlCommandBuilder.QuoteIdentifier`; pg and postgres.js `escapeIdentifier`; Kysely `SqliteQueryCompiler` (`src/dialect/sqlite/sqlite-query-compiler.ts`).                                          |

## Built on mssql

mssql owns the pool, the borrow check, the transaction and the parameter types. Each problem that mssql has gets one fix: a forced setting, a default that the package adopts, or code that the package adds ([ADR 0013](./docs/adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)). The line numbers are of mssql 12.8.0.

| mssql problem                                                                                                                                                                  | Fix                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| It runs `SELECT 1` on each borrow, and no signal stops it (`validateConnection` is `true`, `lib/base/connection-pool.js:78`).                                                  | Forced setting: `validateConnection: 'socket'`. It checks the login state and the socket, and runs no SQL (mssql README, "Connection Validation").                                                                                                                             |
| It cuts each request at 15 s (`lib/tedious/connection-pool.js:43`).                                                                                                            | Forced setting: `requestTimeout: 0`.                                                                                                                                                                                                                                           |
| A borrow waits at most 30 s: tarn turns a missing `acquireTimeoutMillis` into 30000 (`tarn/dist/Pool.js:72`).                                                                  | Forced setting: `pool.acquireTimeoutMillis: 2_147_483_647`, so the caller's signal ends a wait first.                                                                                                                                                                          |
| It runs with the server's `XACT_ABORT`, which is `OFF`.                                                                                                                        | Forced setting: `options.abortTransactionOnError: true`.                                                                                                                                                                                                                       |
| It never resets a pooled session ("reset" has 0 hits in `lib`).                                                                                                                | The data source and its transactions run each statement inside `sp_executesql`, so a `SET` option or a `#temp` table ends with it, and they have no `batch`. A reserved connection, which has `batch`, resets its session with tedious's `reset` when it goes back (ADR 0019). |
| It sends a `Date` as `DateTime`, which rounds to 1/300 s (`lib/shared.js:38`).                                                                                                 | The package gives each `Date` input `DateTime2(7)`. It does not call `sql.map.register`, which changes mssql's table for the whole process.                                                                                                                                    |
| It takes no `AbortSignal` ("signal" has 0 hits in `lib`).                                                                                                                      | The package adds `{ signal }`: on an abort it calls `request.cancel()` and rejects at once with `signal.reason`.                                                                                                                                                               |
| It gives one `RequestError` for every server error of a statement, with `number`.                                                                                              | The package adds a class per error kind, and maps `ESOCKET`, `ECONNCLOSED`, `ECONNRESET`, `ECLOSE` and `EINVALIDSTATE` to `SqlServerConnectionClosedError`. `EABORT` never reaches the caller. mssql's classes never leave the package.                                        |
| It wraps the failure of a begin, a commit or a rollback in a `TransactionError` without the server's number (12.8.5 `lib/tedious/transaction.js:102`, `:130`, `:151`).         | The package reads the number from the `originalError` of that error, so the failure gets the class of its number.                                                                                                                                                              |
| It has no callback for the work of a transaction, so it does not know when the work ends, and a failure that nobody read does not stop the commit.                             | The package ends the transaction when its work settles ([Run a transaction](#run-a-transaction), ADR 0021).                                                                                                                                                                    |
| Its pool emits `'error'` (`lib/base/connection-pool.js:418-421`, `lib/tedious/connection-pool.js:108-114`), and with no listener the process ends (elt #3282).                 | The package listens, and drops the event: the call that failed rejects with the same error.                                                                                                                                                                                    |
| Its stream reads the rest of the rows when the reader stops (12.8.4 `lib/base/request.js:455-461`), and gives the rows of every result set in one stream.                      | The package adds `stream`: a reader that stops early, or an abort, cancels the statement; the rows of a later result set are dropped.                                                                                                                                          |
| Its socket check lends a connection that a `KILL` ended when tedious has not read the socket's end yet, and the next call fails with `ECONNRESET`.                             | The package marks a connection that got an error of severity 20 or more with mssql's `hasError`, so the pool destroys it, as SqlClient dooms it.                                                                                                                               |
| At the end of a connection, tedious destroys the network socket only (`tedious/lib/connection.js:1415-1419`). Node collects the TLS socket; Bun keeps one for each connection. | The package destroys the TLS socket when the connection ends, by tedious's public `secure` event.                                                                                                                                                                              |
| It has no `QUOTENAME`.                                                                                                                                                         | The package adds `quoteIdentifier`.                                                                                                                                                                                                                                            |
| A login limit of 15 s, 10 connections, `encrypt` on, `trustServerCertificate` off, `read committed` when no level is given.                                                    | Defaults that the package adopts and does not restate.                                                                                                                                                                                                                         |

A host passes the forced settings to no one: `SqlServerDataSourceOptions` has no key for them.

## API

```ts
// @zukhruf/sql/mssql
import type * as mssql from 'mssql';

export type {
  SqlServerConnection,
  SqlServerDataSource,
  SqlServerIsolationLevel,
  SqlServerParameter,
  SqlServerParameters,
  SqlServerQueryable,
  SqlServerRow,
  SqlServerTransaction,
} from '@zukhruf/sql/sqlserver';

export type SqlServerDataSourceOptions = Omit<
  mssql.config,
  'requestTimeout' | 'validateConnection' | 'options' | 'pool' | 'beforeConnect'
> & {
  readonly options?: Omit<
    mssql.IOptions,
    'requestTimeout' | 'abortTransactionOnError'
  >;
  readonly pool?: SqlServerPoolOptions;
}; // mssql's config without the keys that the package forces, and beforeConnect, which reads a refused login's number, keeps a connection that got a fatal error out of the pool, and ends the TLS socket with its connection

export interface SqlServerConnectionStringOptions {
  readonly connectionString: string; // ADO.NET, read by mssql's parser
  readonly pool?: SqlServerPoolOptions; // wins over Max Pool Size and Min Pool Size of the string
}

export type SqlServerPoolOptions = Omit<
  mssql.PoolOpts<mssql.Connection>,
  'acquireTimeoutMillis'
>; // the caller's signal ends a wait for a connection

export class MssqlDataSource implements SqlServerDataSource, AsyncDisposable {
  constructor(
    connection: SqlServerDataSourceOptions | SqlServerConnectionStringOptions,
  ); // does not log in
  query: SqlServerQueryable['query'];
  transaction<T>(
    work: (transaction: MssqlTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>;
  stream: SqlServerTransaction['stream']; // the first result set; an early leave or an abort cancels
  reserve: SqlServerDataSource['reserve']; // one connection for the caller alone
  [Symbol.asyncDispose](): Promise<void>; // pool.close()
}

export type MssqlModule = typeof mssql; // the module that the data source loads at its first call
export type { OpenTransaction }; // the mssql transaction under a MssqlTransaction; the class itself is not exported

export class MssqlTransaction implements SqlServerTransaction {
  constructor(open: OpenTransaction, signal: AbortSignal | undefined); // a host never makes one: `transaction()` gives it
  query: SqlServerQueryable['query'];
  transaction<T>(
    work: (transaction: MssqlTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>; // joins this transaction; an isolationLevel is a TypeError
  stream: SqlServerTransaction['stream']; // on the session of the transaction; an early leave rolls the transaction back
}
```

```ts
// @zukhruf/sql/sqlserver

export type SqlServerParameter =
  string | number | bigint | boolean | Date | Buffer | null; // a bigint outside the int range binds as BIGINT
export type SqlServerParameters = Readonly<Record<string, SqlServerParameter>>;
export type SqlServerRow = Readonly<Record<string, unknown>>;

export type SqlServerIsolationLevel =
  | 'read uncommitted'
  | 'read committed'
  | 'repeatable read'
  | 'snapshot'
  | 'serializable';

export interface SqlServerQueryable {
  query(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly SqlServerRow[]>;
  transaction<T>(
    work: (transaction: SqlServerQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>; // the value of the work, once the transaction commits
}

export interface SqlServerTransaction extends SqlServerQueryable {
  stream(
    sql: string,
    parameters: SqlServerParameters,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<SqlServerRow, void, undefined>; // on the session of the transaction
  transaction<T>(
    work: (transaction: SqlServerTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>; // joins this transaction; an isolationLevel is a TypeError
}

export interface SqlServerDataSource extends SqlServerQueryable {
  reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<SqlServerConnection>; // one connection for the caller alone
}

export interface SqlServerConnection
  extends SqlServerQueryable, AsyncDisposable {
  query: SqlServerQueryable['query']; // in sp_executesql, on this session
  stream: SqlServerTransaction['stream']; // on this session
  transaction<T>(
    work: (transaction: SqlServerTransaction) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: SqlServerIsolationLevel;
    },
  ): Promise<T>; // on this session
  batch(
    sql: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly (readonly SqlServerRow[])[]>; // an ad hoc batch: SET, #temp and EXECUTE AS stay until release; the rows of each result set
  readonly ended: AbortSignal; // SqlServerConnectionClosedError when the server or the network ends the session
  release(): Promise<void>; // resets the session, then gives it back; destroys it when a call runs, a transaction is open or the reset fails
  destroy(): void; // closes the connection
  [Symbol.asyncDispose](): Promise<void>; // release()
}

export interface SqlServerMessage {
  readonly message: string;
  readonly number: number;
  readonly state: number;
  readonly class: number; // the severity
  readonly procName: string;
  readonly lineNumber: number;
} // a server message, as mssql copies it from tedious

export class SqlServerError extends Error {
  constructor(message: SqlServerMessage, cause: unknown);
  readonly number: number;
  readonly state: number;
  readonly severity: number;
  readonly procedure: string;
  readonly lineNumber: number;
  readonly isTransient: boolean; // EF Core's 175 numbers
  readonly cause: unknown;
}
export class SqlServerUniqueConstraintViolationError extends SqlServerError {} // 2601, 2627, 1505
export class SqlServerForeignKeyConstraintViolationError extends SqlServerError {} // 547 of a FOREIGN KEY or REFERENCE constraint
export class SqlServerCheckConstraintViolationError extends SqlServerError {} // 547 of a CHECK constraint
export class SqlServerNullConstraintViolationError extends SqlServerError {} // 515
export class SqlServerTableDoesNotExistError extends SqlServerError {} // 208
export class SqlServerColumnNotFoundError extends SqlServerError {} // 207
export class SqlServerTransactionWriteConflictError extends SqlServerError {} // 1205
export class SqlServerAuthenticationFailedError extends SqlServerError {} // 18456, 18470, 18486, 18487, 18488
export class SqlServerDatabaseDoesNotExistError extends SqlServerError {} // 4060
export class SqlServerDatabaseAlreadyExistsError extends SqlServerError {} // 1801
export class SqlServerTooManyConnectionsError extends SqlServerError {} // 5828
export class SqlServerLengthMismatchError extends SqlServerError {} // 2628
export class SqlServerInconsistentColumnDataError extends SqlServerError {} // 8169
export class SqlServerInvalidInputValueError extends SqlServerError {} // 8114, 245, 241
export class SqlServerValueOutOfRangeError extends SqlServerError {} // Prisma's 57 numbers, 108 to 9839
export class SqlServerLockTimeoutError extends SqlServerError {} // 1222
export class SqlServerPermissionDeniedError extends SqlServerError {} // 229, 230, 262, 297, 300

export class SqlServerTransactionAlreadyClosedError extends Error {
  readonly cause: unknown;
} // a call of a transaction after its end, and the server got nothing; or 3902, 3903, 3971, with the driver's error as the cause

export class SqlServerConnectionClosedError extends Error {
  readonly cause: unknown; // mssql's or tedious's ESOCKET, ECONNCLOSED, ECONNRESET, ECLOSE or EINVALIDSTATE, or the server's 596
}

export class SqlServerDatabaseNotReachableError extends Error {
  constructor(message: string, options: Required<ErrorOptions>);
  readonly cause: unknown; // mssql's ETIMEOUT, EINSTLOOKUP, ESOCKET before the login, ELOGIN with no number
}

export function quoteIdentifier(name: string): string; // RangeError over 128 characters

/** The package's error of an error that mssql or tedious threw, for a host's own adapter; any other value comes back as it is. */
export function mapDriverError(error: unknown): unknown;
```

The type leaves out every key that the package forces, the nested ones too, because mssql reads options.requestTimeout before the top-level requestTimeout (mssql/lib/tedious/connection-pool.js:43).

mssql's `EABORT` and `ENOTBEGUN` never reach the caller. `transaction()` listens to mssql's documented `rollback(aborted)` event (mssql README, Transaction events) and does not roll back again a transaction that XACT_ABORT already rolled back; the work rejects with the error of the statement that doomed it, which carries its server number. A `ROLLBACK` that the work sends fails with 266, so it dooms the transaction too. Only `ROLLBACK; BEGIN TRANSACTION` in one `query` ends it with no failure, and then the next call and the commit reject with `SqlServerTransactionAlreadyClosedError`.

```ts
// @zukhruf/sql/postgres

export type PostgresParameter = PostgresScalar | readonly PostgresScalar[]; // an array goes as a Postgres array: cast it, as $1::float8[]
export type PostgresScalar =
  string | number | bigint | boolean | Date | Uint8Array | null;
export type PostgresRow = Readonly<Record<string, unknown>>;

export type PostgresIsolationLevel =
  'read committed' | 'repeatable read' | 'serializable';

export interface PostgresQueryable {
  query(
    sql: string,
    parameters: readonly PostgresParameter[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly PostgresRow[]>;
  transaction<T>(
    work: (transaction: PostgresQueryable) => Promise<T>,
    options?: {
      readonly signal?: AbortSignal;
      readonly isolationLevel?: PostgresIsolationLevel;
    },
  ): Promise<T>; // the value of the work, once the transaction commits; an inner transaction joins the outer one
}

export interface PostgresDataSource extends PostgresQueryable {
  reserve(options?: {
    readonly signal?: AbortSignal;
  }): Promise<PostgresConnection>; // one connection for the caller alone
}

export interface PostgresConnection extends PostgresQueryable, AsyncDisposable {
  readonly ended: AbortSignal; // PostgresConnectionClosedError when the server or the network ends the connection
  release(): void; // back to the pool as it is; destroys it when a statement runs or a transaction is open
  destroy(): void; // ends the connection and its backend, also while a statement runs
  [Symbol.asyncDispose](): Promise<void>; // release()
}

export class PostgresError extends Error {
  readonly sqlState: string;
  readonly isTransient: boolean; // Npgsql's list
  readonly cause: unknown;
}
export class PostgresLengthMismatchError extends PostgresError {} // 22001
export class PostgresValueOutOfRangeError extends PostgresError {} // 22003
export class PostgresInvalidInputValueError extends PostgresError {} // 22P02
export class PostgresUniqueConstraintViolationError extends PostgresError {} // 23505
export class PostgresNullConstraintViolationError extends PostgresError {} // 23502
export class PostgresForeignKeyConstraintViolationError extends PostgresError {} // 23503
export class PostgresRestrictViolationError extends PostgresError {} // 23001
export class PostgresDatabaseDoesNotExistError extends PostgresError {} // 3D000
export class PostgresDatabaseAccessDeniedError extends PostgresError {} // 28000
export class PostgresAuthenticationFailedError extends PostgresError {} // 28P01
export class PostgresTransactionWriteConflictError extends PostgresError {} // 40001, 40P01
export class PostgresTableDoesNotExistError extends PostgresError {} // 42P01
export class PostgresColumnNotFoundError extends PostgresError {} // 42703
export class PostgresDatabaseAlreadyExistsError extends PostgresError {} // 42P04
export class PostgresTooManyConnectionsError extends PostgresError {} // 53300

export class PostgresTransactionAlreadyClosedError extends Error {
  readonly cause: unknown;
} // a call of a transaction after its end: the server got nothing. Also transaction() itself, after the work's own COMMIT or ROLLBACK (rows can be stored then), or when a helper that the work did not wait for sent another statement

export class PostgresConnectionClosedError extends Error {
  readonly cause: unknown; // pg's ECONNRESET, pg-pool's error after pool.end(), postgres.js's CONNECTION_CLOSED, CONNECTION_ENDED or CONNECTION_DESTROYED
}

/** The package's error of an error that pg or postgres.js threw, for a host's own adapter; any other value comes back as it is. */
export function mapDriverError(error: unknown): unknown;

export function quoteIdentifier(name: string): string; // RangeError over 63 bytes in UTF-8
```

```ts
// @zukhruf/sql/postgres-js
import type postgres from 'postgres';

export type {
  PostgresConnection,
  PostgresDataSource,
  PostgresIsolationLevel,
  PostgresParameter,
  PostgresQueryable,
  PostgresRow,
  PostgresScalar,
} from '@zukhruf/sql/postgres';

export class PostgresJsQueryable implements PostgresDataSource {
  constructor(sql: postgres.Sql);
  query: PostgresQueryable['query'];
  transaction: PostgresQueryable['transaction'];
  reserve: PostgresDataSource['reserve']; // sql.reserve()
}

export class PostgresJsReservedQueryable implements PostgresQueryable {
  constructor(sql: postgres.ReservedSql); // every call and transaction runs on it; the host releases it
  query: PostgresQueryable['query'];
  transaction: PostgresQueryable['transaction'];
}
```

```ts
// @zukhruf/sql/pg
import type pg from 'pg';

export type {
  PostgresConnection,
  PostgresDataSource,
  PostgresIsolationLevel,
  PostgresParameter,
  PostgresQueryable,
  PostgresRow,
  PostgresScalar,
} from '@zukhruf/sql/postgres';

export class NodePostgresQueryable implements PostgresDataSource {
  constructor(pool: pg.Pool);
  query: PostgresQueryable['query'];
  transaction: PostgresQueryable['transaction'];
  reserve: PostgresDataSource['reserve']; // pool.connect()
}
```

```ts
// @zukhruf/sql/sqlite
export function quoteIdentifier(name: string): string; // RangeError for a name that holds a NUL
```

## Documentation

**Recipes**

- [Share one data source between a store and your own queries](./docs/recipes/share-one-data-source-between-a-store-and-your-own-queries.md)

**Decisions**

- [ADR 0001](./docs/adr/0001-one-package-zukhruf-sql-gives-the-sql-server-and-postgres-ports-and-clients-under-an-engine-subpath.md): one package, @zukhruf/sql, gives the SQL Server and Postgres ports and clients under an engine subpath (superseded in part by ADR 0013 and ADR 0020).
- [ADR 0002](./docs/adr/0002-a-store-takes-a-queryable-port-of-query-and-transaction-and-a-store-that-only-reads-picks-query.md): a store takes a queryable port of query and transaction, and a store that only reads picks query (superseded in part by ADR 0013, amended by ADR 0019).
- [ADR 0003](./docs/adr/0003-a-data-source-pools-tedious-connections-over-tarn-and-pins-one-with-connect.md): a data source pools tedious connections over tarn, and pins one with connect (superseded in part by ADR 0013).
- [ADR 0004](./docs/adr/0004-a-connection-goes-back-to-the-data-source-reset-and-no-query-validates-a-borrow.md): a connection goes back to the data source reset, and no query validates a borrow (superseded in part by ADR 0013).
- [ADR 0005](./docs/adr/0005-a-connection-is-one-session-and-when-the-server-ends-it-the-next-call-rejects-and-it-never-logs-in-again.md): a connection is one session, and when the server ends it, the next call rejects and it never logs in again (superseded by ADR 0013).
- [ADR 0006](./docs/adr/0006-a-transaction-is-a-callback-that-commits-or-rolls-back-and-a-nested-transaction-is-a-savepoint.md): a transaction is a callback that commits or rolls back, and a nested transaction is a savepoint (superseded in part by ADR 0013 and ADR 0017).
- [ADR 0007](./docs/adr/0007-every-session-runs-with-xact-abort-on.md): every session runs with XACT_ABORT ON (superseded in part by ADR 0013).
- [ADR 0008](./docs/adr/0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md): every call and every borrow takes a signal, and no request has a time limit (superseded in part by ADR 0013).
- [ADR 0009](./docs/adr/0009-parameters-are-named-and-take-their-sql-server-type-from-their-javascript-type-or-from-a-typed-value.md): parameters are named, and take their SQL Server type from their JavaScript type or from a typed value (superseded in part by ADR 0013).
- [ADR 0010](./docs/adr/0010-a-sql-server-error-is-a-class-per-kind-under-one-base-class-that-carries-the-server-number.md): a SQL Server error is a class per kind, under one base class that carries the server number (superseded in part by ADR 0013, amended by ADR 0021).
- [ADR 0011](./docs/adr/0011-quote-identifier-doubles-each-closing-bracket-as-quotename-does-and-refuses-a-name-over-128-characters.md): quoteIdentifier doubles each closing bracket, as QUOTENAME does, and refuses a name over 128 characters.
- [ADR 0012](./docs/adr/0012-the-postgres-subpath-gives-the-postgres-port-its-error-classes-and-adapters-for-postgres-js-and-pg.md): the Postgres subpath gives the Postgres port, its error classes, and adapters for postgres.js and pg (amended by ADR 0019 and ADR 0021, superseded in part by ADR 0020).
- [ADR 0013](./docs/adr/0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md): the SQL Server client is built on mssql, and the package owns only what mssql lacks (superseded in part by ADR 0017 and ADR 0019, amended by ADR 0021).
- [ADR 0014](./docs/adr/0014-postgres-js-queryable-takes-a-reserved-connection-and-runs-each-statement-with-parameters-prepared.md): PostgresJsQueryable takes a reserved connection, and runs each statement with parameters prepared (superseded in part by ADR 0019, amended by ADR 0021, and superseded in part by ADR 0022 and ADR 0023).
- [ADR 0015](./docs/adr/0015-a-stream-gives-the-rows-of-the-first-result-set-as-the-server-sends-them-and-a-data-source-takes-a-connection-string.md): a stream gives the rows of the first result set as the server sends them, and a data source takes a connection string.
- [ADR 0016](./docs/adr/0016-the-sqlite-subpath-gives-quoteidentifier-which-refuses-a-nul-and-mssql-becomes-an-optional-peer-as-pg-and-postgres-are.md): the sqlite subpath gives quoteIdentifier, which refuses a NUL, and mssql becomes an optional peer as pg and postgres are.
- [ADR 0017](./docs/adr/0017-a-transaction-gives-the-value-of-its-work-once-it-commits.md): a transaction gives the value of its work once it commits
- [ADR 0018](./docs/adr/0018-the-sqlserver-entry-loads-mssql-at-the-first-connection-not-at-import.md): the sqlserver entry loads mssql at the first connection, not at import (superseded in part by ADR 0020).
- [ADR 0019](./docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md): a data source lends one connection with reserve, which the borrower releases or destroys ([the paper](./docs/paper/README.md); amended on 2026-12-18: the SQL Server ports on `./sqlserver`, the classes `MssqlDataSource` and `MssqlTransaction` on `./mssql`).
- [ADR 0020](./docs/adr/0020-each-driver-has-its-own-subpath-and-the-engine-subpaths-name-no-driver-type.md): each driver has its own subpath, and the engine subpaths name no driver type (amended on 2026-12-18: the classes of `./mssql` take the name of their driver).
- [ADR 0021](./docs/adr/0021-one-class-owns-the-end-of-a-postgres-transaction-and-commit-is-judged-by-its-command-tag.md): one class owns the end of a Postgres transaction, and COMMIT is judged by its command tag (amended on 2026-12-25: the end of a SQL Server transaction; superseded in part by ADR 0022 and ADR 0024).
- [ADR 0022](./docs/adr/0022-a-postgres-transaction-whose-work-lost-a-part-of-itself-rejects.md): a Postgres transaction whose work lost a part of itself rejects (one of its rests closed by ADR 0023).
- [ADR 0023](./docs/adr/0023-a-postgres-connection-runs-one-transaction-at-a-time-and-refuses-a-second-one.md): a Postgres connection runs one transaction at a time, and refuses a second one (superseded in part by ADR 0024).
- [ADR 0024](./docs/adr/0024-of-a-postgres-transaction-and-its-inner-ones-only-the-innermost-that-runs-takes-a-call.md): of a Postgres transaction and its inner ones, only the innermost that runs takes a call (superseded in part by ADR 0025).
- [ADR 0025](./docs/adr/0025-every-call-that-a-postgres-transaction-refuses-ends-the-same-way-and-the-checks-have-one-order.md): every call that a Postgres transaction refuses ends the same way, and the checks have one order.

## Layers

```
hosts (elt, deepagents, datahub, text2sql)
  │
  ├──> stores (checkpoint, schema-drift, retrieval, model-middleware, vectors, mutex,
  │            sqlite-federation, sqlite-changefeed, embeddings)
  │       │
  │       ├──> @zukhruf/sql/sqlserver, @zukhruf/sql/postgres: ports + errors (no driver type)
  │       │
  │       └──> @zukhruf/sql/sqlite: quoteIdentifier (imports nothing)
  │
  ├──> @zukhruf/sql/mssql: MssqlDataSource, MssqlTransaction
  │       │
  │       └──> the host's mssql (optional peer, over tedious and tarn)
  │
  └──> @zukhruf/sql/postgres-js, @zukhruf/sql/pg: PostgresJsQueryable, NodePostgresQueryable
          │
          └──> the host's postgres or pg (optional peers, types only)
```

A store imports the port types, `quoteIdentifier` and the error classes, and these load no driver: on SQL Server, mssql (an optional peer of this package that the host installs) loads at the first connection of a data source ([ADR 0018](./docs/adr/0018-the-sqlserver-entry-loads-mssql-at-the-first-connection-not-at-import.md)). A host builds the data source and passes it to the store. Only this package imports mssql, and the SQL Server fixture of `@zukhruf/testing` (`packages/testing/src/databases`), which cannot import this package without an nx build cycle. The `no-mssql` rule of `@zukhruf/eslint` reports an import of mssql in a host, and the `no-tedious` rule reports tedious everywhere but two test files that drive tedious itself (this package's `sqlserver-data-source.test.ts` and mutex's tedious lease subject); both are errors in `zukhruf/base`, also for a host that has not moved onto `@zukhruf/sql` yet ([eslint ADR 0031](../eslint/docs/adr/0031-every-rule-ships-as-an-error-and-two-stay-warnings-until-zukhruf-has-no-finding-of-theirs.md)). The declarations of `./mssql` name mssql's config type, so `@types/mssql` is an optional peer too, which only a host that imports `./mssql` needs ([ADR 0020](./docs/adr/0020-each-driver-has-its-own-subpath-and-the-engine-subpaths-name-no-driver-type.md)); both are devDependencies for the tests ([ADR 0016](./docs/adr/0016-the-sqlite-subpath-gives-quoteidentifier-which-refuses-a-nul-and-mssql-becomes-an-optional-peer-as-pg-and-postgres-are.md)).
