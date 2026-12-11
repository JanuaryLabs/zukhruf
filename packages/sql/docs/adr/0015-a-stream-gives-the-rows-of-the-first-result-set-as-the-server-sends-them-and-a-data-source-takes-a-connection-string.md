# A stream gives the rows of the first result set as the server sends them, and a data source takes a connection string

Status: Accepted 2026-12-11 (elt backlog #7826).

Decision-makers: Ezz, on 2026-12-11: "gaps first". He chose to close the two gaps of the SQL Server side that elt's move onto the data source found, before elt moves.

elt's SQL Server SDK and source are the first consumers that ask for two things that the package did not give:

- **A row stream.** The README said that the package "does not ... stream rows ... yet. Each waits for a consumer that asks first". elt reads every row of a table with no key in one `SELECT` (`packages/sdks/microsoft/sql-server/src/sql-server-session.ts:387`), and reads `CHANGETABLE` in one `SNAPSHOT` transaction that stays open across an async generator (`sql-server-session.ts:407-505`). On `query`, each read holds the whole result in memory. That is the class of the heap crash of 2026-12-09. Its own stream (`sql-server-request.ts:169-224`) reads through mssql's `request.toReadableStream()`, and cancels the statement when the reader stops early.
- **A connection string.** elt's `SqlServerDatabase` takes an ADO.NET connection string and reads it with mssql's parser (`sql-server-database.ts:44`). The constructor of the data source took only the object form, so the SDK would have to write its own parser.

## Decision

### The stream

`SqlServerDataSource` and `SqlServerTransaction` get `stream(sql, parameters, { signal })`. It gives an `AsyncGenerator<SqlServerRow>`: the rows of the statement, as the server sends them, in the shape that `query` gives.

- **Bounded memory.** The package sends the statement through mssql's `request.toReadableStream()` (mssql 12.8.4 `lib/base/request.js:444-480`; README "Streaming"). mssql pauses the request when the buffer of the stream is full, and tedious then stops reading the socket, so the server waits. A probe of 200,000 rows of 250 characters, each run in a worker with an old space of 48 MB: `stream` read them all with a peak heap of 32.8 MB (32.4 MB with no limit); `query` ran out of memory, and needed 106.3 MB with no limit.
- **A reader that leaves early cancels.** When the reader leaves the loop before the end (`break`, `return`, or a throw in the loop), the package calls `request.cancel()`, and the server stops the statement. mssql alone does not cancel: its stream lets the request run to its end and drops the rows (`lib/base/request.js:455-461`). Go's `Rows.Close` and .NET's `DbDataReader.Close` also read the rest. A cancel is the right choice for the reads of elt, which are as big as a table. elt's own stream cancels too.
- **A signal cancels.** An abort ends the read with `signal.reason`, and the package cancels the statement. An abort while the stream waits for a connection or a login ends the read at once, as for `query` ([ADR 0008](./0008-every-call-and-every-borrow-takes-a-signal-and-no-request-has-a-time-limit.md)).
- **The first result set only.** The rule of the README stays: no consumer asks for more than one result set. `stream` gives the rows of the first result set, as `query` does. The statement runs to its end, and the rows of a later result set are dropped. A failure after the first result set rejects the read, as it rejects `query`. Go's `Rows` reads one result set until `NextResultSet`; .NET's `DbDataReader` reads one until `NextResult`.
- **In a transaction, on its session.** `SqlServerTransaction.stream` runs in the line of the transaction ([ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md)), on its connection, so it sees the rows that the transaction did not commit yet. The line holds until mssql ends the request.
- **A call inside the loop of a stream of the same transaction is a TypeError.** SQL Server runs one request at a time on a session, and the stream holds the session until its reader leaves the loop. A call that waited in the line would wait for the stream, and the stream for the call: it would never end. SqlClient refuses such a call too ("There is already an open DataReader associated with this Connection which must be closed first").
- **A stream that a transaction leaves early ends the transaction.** Every session runs with `XACT_ABORT ON` ([ADR 0007](./0007-every-session-runs-with-xact-abort-on.md)). Under it, the attention of a cancel rolls back the transaction (probed on SQL Server 2025: the next request of mssql rejects with `ENOTBEGUN`). mssql reports the rollback with its `rollback(aborted)` event. When the request of the stream ends after such a rollback, the transaction is doomed: each later call and the commit reject with the first failure of the statement, or, after a cancel, with a TypeError that says so. `transaction()` then rejects. No mssql error reaches the caller.
- **Not on the port.** `SqlServerQueryable` stays `query` and `transaction`. The port is what a store calls ([ADR 0002](./0002-a-store-takes-a-queryable-port-of-query-and-transaction-and-a-store-that-only-reads-picks-query.md)), and no store streams. A new method on the port would break every adapter that a host writes over it (checkpoint ADR 0011), and the test doubles of the stores. A host that streams takes `SqlServerDataSource` or `SqlServerTransaction`, or `Pick<SqlServerDataSource, 'stream'>`, which both classes meet.

### The connection string

The constructor takes `SqlServerDataSourceOptions | string`. The string is an ADO.NET connection string. mssql's own parser reads it, `ConnectionPool.parseConnectionString` (`lib/base/connection-pool.js:111-113`, `:138-402`), as mssql's `ConnectionPool` reads a string (`:59-61`). The settings that the package forces are set over the parsed config, as over the object, so they win over the string: `Request Timeout`, the one forced setting that the parser reads (`:380-384`), gives no limit.

## Considered Options

- **A stream over mssql's `toReadableStream`, with a cancel when the reader leaves early.** Chosen. mssql owns the back pressure; the package adds what mssql lacks, as [ADR 0013](./0013-the-sql-server-client-is-built-on-mssql-and-the-package-owns-only-what-mssql-lacks.md) rules: the cancel, the signal, the first result set and the error classes.
- **The source pages every read by its key, and drops the full read of a table with no key.** It changes what elt reads, and a table with no key has no page order. Rejected.
- **A stream that reads the rest when the reader leaves early, as Go's `Rows.Close`, .NET's `DbDataReader.Close` and mssql's stream do.** It keeps a transaction open after an early leave, but it reads the whole rest of a table that elt stopped reading, and a throw in the loop waits for it before the rollback. Rejected.
- **A call inside the loop of a stream waits in the line.** It never ends. Rejected.
- **`stream` on the port `SqlServerQueryable`.** It breaks every adapter of the port for a method that no store calls. Rejected; the port can grow when a store asks.
- **The rows of every result set in one stream.** The rows of two result sets have two shapes, and no consumer asks for them. Rejected.
- **A connection string as `{ connectionString }`.** mssql takes `config | string`, and a string cannot be mistaken for the object. Rejected.
- **A parser of the package, or the export of one.** mssql already has a parser and uses it for its own `ConnectionPool` (house rule: a maintained tool before own code). Rejected.

## Consequences

- elt's SDK and source move their reads onto `stream`, and their connection strings onto the constructor (elt #7826, step B).
- A read in a transaction that stops early ends the transaction. elt's `changes()` already rolls back its snapshot after an early stop.
- The README's list of what the package does not do drops "stream rows". "More than one result set" stays.

## Confirmation

- mssql 12.8.4: `lib/base/request.js:444-480` (`toReadableStream`), `:455-461` (destroy resumes the request), `:566-574` (in stream mode every failure is an `'error'`, and `'done'` ends every request); `lib/tedious/request.js:521-527` (in stream mode a failure is emitted when it comes), `:659-675` (`'recordset'` before the first row of each result set); `lib/base/connection-pool.js:59-61`, `:111-113`, `:138-402`.
- postgres.js 4.3.0 `src/query.js:169-213`: `cursor()` gives an async iterator whose `return()` closes the cursor.
- The tests (`src/sqlserver/sqlserver-stream.test.ts`, `src/sqlserver/sqlserver-data-source.test.ts`), each on the real SQL Server: a stream gives the rows that `query` gives; a failure after the first result set rejects both; 200,000 rows in a worker with a heap of 48 MB; a reader that leaves early, and an abort, stop a statement that would reach an `INSERT` after 30 s, and the only connection comes back; a stream in a transaction sees its rows that are not committed yet; a stream that a transaction leaves early rolls the transaction back and `transaction()` rejects with a TypeError; a call inside the loop is a TypeError; an abort while a stream waits for the only connection or for the login rejects with the reason; a connection string with `Request Timeout=1000` runs a `WAITFOR` of 2 s with `XACT_ABORT ON`.
