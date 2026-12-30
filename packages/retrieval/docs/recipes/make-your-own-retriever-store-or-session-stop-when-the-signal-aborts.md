# Recipe: Make your own retriever, store or queryable stop when the signal aborts

**Use case.** You give the package a part of your own: a retriever over a web search, a store, or a queryable, the port of `@zukhruf/sql` that the SQL stores send their SQL through (`Pick<PostgresQueryable, 'query'>` or `Pick<SqlServerQueryable, 'query'>`). A composite of the package (`FusionRetriever`, `MultiQueryRetriever`, `EmbeddingRerankRetriever`) runs its parts under one signal. On the first failure and on the caller's abort, it aborts that signal, and it rejects only when every part has settled, as Go's `errgroup` and .NET's `Parallel.ForEachAsync` do ([ADR 0029](../adr/0029-a-fan-out-rejects-only-when-every-search-has-settled.md)). So a part that ignores its signal keeps the call pending until it ends by itself.

**What you need.** The port that you write, with its optional `signal`: `Retriever.retrieve(query, { signal })`, `PassageStore.get(ids, { signal })` and `neighbours({ signal })`, and the queryable's `query(sql, parameters, { signal })` ([ADR 0017](../adr/0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md)).

A retriever, a store and a postprocessor of your own also list in `unavailable` the errors that mean that they did not answer ([ADR 0037](../adr/0037-a-retriever-declares-the-error-classes-that-mean-its-source-did-not-answer.md)).

## The rules

1. **Pass the signal to every async call that you make.** `fetch` takes it as `signal`, and the AI SDK as `abortSignal`.
2. **When your driver takes no signal, cancel the work on the server when the signal aborts.** The adapters of `@zukhruf/sql` do it for you: `NodePostgresQueryable` and `PostgresJsQueryable` cancel the query, and `MssqlDataSource` calls mssql's `request.cancel()`. A queryable that you write over your own driver must do the same: node-postgres has no signal, so cancel with `pg_cancel_backend` from a second connection.
3. **Reject with `signal.reason`.** Call `signal.throwIfAborted()` after the work, in the success path and in the error path. Then the caller gets its own reason, not the driver's error ("canceling statement due to user request", `ECANCEL`).
4. **Settle only when the work has stopped.** Do not return a connection to its pool before its cancel ended: the cancel can then stop the query of the next borrower.

## Example 1: a retriever over a web search

The retriever passes the signal of the call to `fetch`. It prints when its call settles.

```ts title="web-search.ts"
import type { Passage, RetrievalResult, Retriever } from '@zukhruf/retrieval';

/** The web search refused the call, such as with HTTP 503. */
class WebSearchRefusedError extends Error {
  override readonly name = 'WebSearchRefusedError';
  readonly status: number;

  constructor(status: number) {
    super(`The web search answered HTTP ${status}`);
    this.status = status;
  }
}

/**
 * A host retriever over a web search. It passes the signal of the call to
 * fetch, so an abort closes the request and the call rejects with the
 * signal's reason.
 */
export class WebSearch implements Retriever<string, Passage> {
  // A fusion goes on without this search on these errors, and on no other.
  readonly unavailable = [WebSearchRefusedError];
  readonly #name: string;
  readonly #url: URL;

  constructor(name: string, url: URL) {
    this.#name = name;
    this.#url = url;
  }

  async retrieve(
    query: string,
    { topK = 10, signal }: { topK?: number; signal?: AbortSignal } = {},
  ): Promise<RetrievalResult<Passage>> {
    const started = performance.now();
    try {
      const url = new URL(this.#url);
      url.searchParams.set('q', query);
      const response = await fetch(url, { signal });
      if (!response.ok) throw new WebSearchRefusedError(response.status);
      const hits = (await response.json()) as { id: string; text: string }[];
      return {
        passages: hits.slice(0, topK).map(({ id, text }) => ({
          passage: { id, source: id, text, metadata: {} },
        })),
        failures: new Map(),
      };
    } finally {
      const ms = Math.round(performance.now() - started);
      console.log(`${this.#name}: settled after ${ms} ms`);
    }
  }
}
```

The program fuses two slow web searches, and aborts the call after 200 ms. Each search answers after 5 seconds.

```ts title="stop-a-fused-search.ts"
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { FusionRetriever } from '@zukhruf/retrieval';

import { WebSearch } from './web-search.ts';

// Two slow web searches: each answers after 5 seconds, and prints when its
// client closes the request first.
const server = createServer((request, response) => {
  const answer = setTimeout(
    () => response.end(JSON.stringify([{ id: 'a', text: 'rotate the key' }])),
    5_000,
  );
  response.on('close', () => {
    clearTimeout(answer);
    if (!response.writableFinished)
      console.log(`server: the client closed ${request.url}`);
  });
});
server.listen(0, 'localhost');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;

const search = new FusionRetriever({
  retrievers: {
    news: {
      retriever: new WebSearch(
        'news',
        new URL(`http://localhost:${port}/news`),
      ),
    },
    wiki: {
      retriever: new WebSearch(
        'wiki',
        new URL(`http://localhost:${port}/wiki`),
      ),
    },
  },
});

const started = performance.now();
try {
  await search.retrieve('rotate key', { signal: AbortSignal.timeout(200) });
} catch (error) {
  const ms = Math.round(performance.now() - started);
  console.log(`the call: rejected after ${ms} ms with ${String(error)}`);
} finally {
  server.close();
}
```

Output (the times change from run to run):

```
news: settled after 204 ms
wiki: settled after 201 ms
the call: rejected after 211 ms with TimeoutError: The operation was aborted due to timeout
server: the client closed /wiki?q=rotate+key
server: the client closed /news?q=rotate+key
```

## Example 2: a Postgres store over `NodePostgresQueryable`

`NodePostgresQueryable` of `@zukhruf/sql` cancels the query on the server when its signal aborts. The program holds a lock on the table in another transaction, so the read of the store waits until the queryable cancels it. Start a server and give its URL:

```sh
docker run -d --rm -p 5432:5432 -e POSTGRES_PASSWORD=recipe postgres:latest
DATABASE_URL=postgres://postgres:recipe@localhost:5432/postgres node cancel-a-postgres-query.ts
```

```ts title="cancel-a-postgres-query.ts"
import { setTimeout } from 'node:timers/promises';

import pg from 'pg';

import { PostgresPassageStore } from '@zukhruf/retrieval/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });

await pool.query(`
  CREATE TABLE docs_passages (id text PRIMARY KEY, source text NOT NULL, seq integer NOT NULL, start integer NOT NULL, "end" integer NOT NULL, text text NOT NULL);
  INSERT INTO docs_passages VALUES ('vault-guide#0', 'vault-guide', 0, 0, 14, 'rotate the key');
`);
// The port of @zukhruf/sql over the pool: on the abort of a query's signal it
// cancels the query on the server with pg_cancel_backend.
const store = new PostgresPassageStore({
  queryable: new NodePostgresQueryable(pool),
  passages: 'docs_passages',
  metadata: (columns) => columns,
});

// The queries of this database that wait on a lock.
const waiting = async (): Promise<number> => {
  const { rows } = await pool.query(
    `SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
  );
  return rows.length;
};

// Another transaction holds the table, so the read waits on its lock until
// the queryable cancels it.
const locker = await pool.connect();
await locker.query('BEGIN; LOCK TABLE docs_passages IN ACCESS EXCLUSIVE MODE');
const started = performance.now();
const read = store.get(['vault-guide#0'], { signal: AbortSignal.timeout(200) });
await setTimeout(100);
console.log(`queries waiting on the lock at 100 ms: ${await waiting()}`);
try {
  await read;
} catch (error) {
  const ms = Math.round(performance.now() - started);
  console.log(`store.get: rejected after ${ms} ms with ${String(error)}`);
  // The lock is still held: only the cancel ends the waiting read.
  for (let check = 0; check < 50 && (await waiting()) > 0; check++)
    await setTimeout(20);
  console.log(
    `queries waiting on the lock, before the rollback: ${await waiting()}`,
  );
} finally {
  await locker.query('ROLLBACK');
  locker.release();
  await pool.query('DROP TABLE docs_passages');
  await pool.end();
}
```

Output against Postgres 18.7 in a container on the same machine, with pg 8.23.1 (the times change from run to run):

```
queries waiting on the lock at 100 ms: 1
store.get: rejected after 201 ms with TimeoutError: The operation was aborted due to timeout
queries waiting on the lock, before the rollback: 0
```

## Example 3: a SQL Server store over `MssqlDataSource`

`MssqlDataSource` of `@zukhruf/sql` cancels the request with mssql's `request.cancel()` when its signal aborts. The program holds a table lock in a transaction of the data source, as in Example 2.

```sh
docker run -d --rm -p 1433:1433 -e ACCEPT_EULA=Y -e 'MSSQL_SA_PASSWORD=Recipe-6960!' mcr.microsoft.com/mssql/server:2025-latest
SQLSERVER_HOST=localhost SQLSERVER_PORT=1433 SQLSERVER_USER=sa 'SQLSERVER_PASSWORD=Recipe-6960!' SQLSERVER_DATABASE=master node cancel-a-sql-server-query.ts
```

```ts title="cancel-a-sql-server-query.ts"
import { setTimeout } from 'node:timers/promises';

import { SqlServerPassageStore } from '@zukhruf/retrieval/sqlserver';
import { MssqlDataSource } from '@zukhruf/sql/mssql';

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined) throw new Error(`Set ${name}`);
  return value;
};

// The data source of @zukhruf/sql: on the abort of a query's signal it
// cancels the request with mssql's request.cancel().
await using dataSource = new MssqlDataSource({
  server: required('SQLSERVER_HOST'),
  port: Number(required('SQLSERVER_PORT')),
  user: required('SQLSERVER_USER'),
  password: required('SQLSERVER_PASSWORD'),
  database: required('SQLSERVER_DATABASE'),
  options: { encrypt: true, trustServerCertificate: true },
});

await dataSource.query(
  `CREATE TABLE docs_passages (id nvarchar(200) PRIMARY KEY, source nvarchar(200) NOT NULL, seq int NOT NULL, start int NOT NULL, [end] int NOT NULL, text nvarchar(max) NOT NULL);
   INSERT INTO docs_passages VALUES (N'vault-guide#0', N'vault-guide', 0, 0, 14, N'rotate the key');`,
  {},
);
const store = new SqlServerPassageStore({
  queryable: dataSource,
  passages: 'docs_passages',
  metadata: (columns) => columns,
});

// Another transaction holds the table, so the read waits on its lock until
// the data source cancels it. The work throws, so the transaction rolls back.
const done = new Error('the program rolls the lock back');
await dataSource
  .transaction(async (locker) => {
    await locker.query(
      'SELECT * FROM docs_passages WITH (TABLOCKX, HOLDLOCK)',
      {},
    );
    // The reads of this database that wait on a lock.
    const waiting = async (): Promise<number> =>
      (
        await locker.query(
          `SELECT r.session_id FROM sys.dm_exec_requests r WHERE r.database_id = DB_ID() AND r.wait_type LIKE N'LCK%'`,
          {},
        )
      ).length;
    const started = performance.now();
    const read = store.get(['vault-guide#0'], {
      signal: AbortSignal.timeout(200),
    });
    await setTimeout(100);
    console.log(`requests waiting on the lock at 100 ms: ${await waiting()}`);
    try {
      await read;
    } catch (error) {
      const ms = Math.round(performance.now() - started);
      console.log(`store.get: rejected after ${ms} ms with ${String(error)}`);
      // The lock is still held: only the cancel ends the waiting read.
      for (let check = 0; check < 50 && (await waiting()) > 0; check++)
        await setTimeout(20);
      console.log(
        `requests waiting on the lock, before the rollback: ${await waiting()}`,
      );
    }
    throw done;
  })
  .catch((error: unknown) => {
    if (error !== done) throw error;
  });
await dataSource.query('DROP TABLE docs_passages', {});
```

Output against SQL Server 17.0.5075.4 in a container on the same machine, with mssql 12.8.4 (the times change from run to run):

```
requests waiting on the lock at 100 ms: 1
store.get: rejected after 201 ms with TimeoutError: The operation was aborted due to timeout
requests waiting on the lock, before the rollback: 0
```

## Test your part

Abort the signal while the work runs, and assert that the call settles with the reason. Give the test a timeout: a part that ignores its signal never settles, so the test fails at its timeout and does not hang. This test runs the retriever of Example 1 against a server that never answers:

```ts title="web-search.test.ts"
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import { WebSearch } from './web-search.ts';

test(
  'the web search settles with the reason when its signal aborts, while the server never answers',
  { timeout: 2_000 },
  async () => {
    // Arrange: a server that never answers.
    const server = createServer(() => {});
    server.listen(0, 'localhost');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const search = new WebSearch(
        'news',
        new URL(`http://localhost:${port}/news`),
      );
      const controller = new AbortController();
      const reason = new Error('the caller left');

      // Act
      const call = search.retrieve('rotate key', { signal: controller.signal });
      controller.abort(reason);

      // Assert: a search that ignores its signal never settles, and the test
      // fails at its timeout.
      await assert.rejects(call, (error) => error === reason);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  },
);
```

Run it with `node --test web-search.test.ts`. Output:

```
news: settled after 6 ms
✔ the web search settles with the reason when its signal aborts, while the server never answers (23.922208ms)
ℹ tests 1
ℹ suites 0
ℹ pass 1
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 503.798708
```

For a queryable of your own, hold a lock in another transaction, as Examples 2 and 3 do, and assert that the call rejects with the reason. The package's own test of a cancelling Postgres queryable over pg does this against a real server (`src/postgres/pgvector-keyword-retriever.test.ts`).

## Why it works

Both searches print `settled` before the call prints `rejected`: `FusionRetriever` aborted their signal at 200 ms, and it rejected only when both had settled. `fetch` closed each request, and the server saw each client leave. The queryables stop the query on the server: at 100 ms one read waits on the lock, and after the rejection none does, while the lock is still held, so only the cancel ended it. Each store call rejects with the signal's reason, a `TimeoutError` of `AbortSignal.timeout`, not the driver's error ("canceling statement due to user request", `ECANCEL`).

## Things to know

- **A part that ignores its signal keeps the composite's call pending until the part ends.** Go's `errgroup` and Java's `StructuredTaskScope` accept the same risk ([async ADR 0020](../../../async/docs/adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md)). A caller that must not wait wraps its own call: `untilAborted(retriever.retrieve(query, { signal }), signal)` of `@zukhruf/async` rejects at once, and the part goes on after the call rejected.
- **A composite that calls one part waits for it too.** `HydeRetriever`, `RerankRetriever`, `PostprocessingRetriever`, the model call of `MultiQueryRetriever` and the retriever call of `EmbeddingRerankRetriever` reject with the reason only once the part has settled, so a part that ignores its signal keeps their call pending as well ([ADR 0030](../adr/0030-a-call-settles-only-after-the-work-it-started-has-settled.md)).
- **An abort is never a failure.** The call rejects with `signal.reason`, never with the error that a part gave on its abort, and the abort is not in `failures` ([ADR 0014](../adr/0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)).
- **SQLite needs nothing.** Its statements are synchronous, so the package's SQLite store and retrievers check the signal before each statement ([ADR 0017](../adr/0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md)).
