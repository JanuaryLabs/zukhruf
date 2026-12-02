# Recipe: Make your own retriever, store or session stop when the signal aborts

**Use case.** You give the package a part of your own: a retriever over a web search, a `PostgresSession` over node-postgres, or a `SqlServerSession` over mssql. A composite of the package (`FusionRetriever`, `MultiQueryRetriever`, `EmbeddingRerankRetriever`) runs its parts under one signal. On the first failure and on the caller's abort, it aborts that signal, and it rejects only when every part has settled, as Go's `errgroup` and .NET's `Parallel.ForEachAsync` do ([ADR 0029](../adr/0029-a-fan-out-rejects-only-when-every-search-has-settled.md)). So a part that ignores its signal keeps the call pending until it ends by itself.

**What you need.** The port that you write, with its optional `signal`: `Retriever.retrieve(query, { signal })`, `PassageStore.get(ids, { signal })` and `neighbours({ signal })`, and the session's `query(sql, parameters, { signal })` ([ADR 0017](../adr/0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md)).

## The rules

1. **Pass the signal to every async call that you make.** `fetch` takes it as `signal`, and the AI SDK as `abortSignal`.
2. **When your driver takes no signal, cancel the work on the server when the signal aborts.** node-postgres has no signal: cancel with `pg_cancel_backend` from a second connection. mssql has no signal: call `request.cancel()`.
3. **Reject with `signal.reason`.** Call `signal.throwIfAborted()` after the work, in the success path and in the error path. Then the caller gets its own reason, not the driver's error ("canceling statement due to user request", `ECANCEL`).
4. **Settle only when the work has stopped.** Do not return a connection to its pool before its cancel ended: the cancel can then stop the query of the next borrower.

## Example 1: a retriever over a web search

The retriever passes the signal of the call to `fetch`. It prints when its call settles.

```ts title="web-search.ts"
import type { Passage, RetrievalResult, Retriever } from '@zukhruf/retrieval';
import { RetrieverUnavailableError } from '@zukhruf/retrieval';

/**
 * A host retriever over a web search. It passes the signal of the call to
 * fetch, so an abort closes the request and the call rejects with the
 * signal's reason.
 */
export class WebSearch implements Retriever<string, Passage> {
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
      if (!response.ok)
        throw new RetrieverUnavailableError(`HTTP ${response.status}`);
      const hits = (await response.json()) as { id: string; text: string }[];
      return {
        passages: hits
          .slice(0, topK)
          .map(({ id, text }) => ({ passage: { id, text, metadata: {} } })),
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

## Example 2: a Postgres session

The session cancels its query on the server with `pg_cancel_backend`. The program holds a lock on the table in another transaction, so the read of the store waits until the session cancels it. Start a server and give its URL:

```sh
docker run -d --rm -p 5432:5432 -e POSTGRES_PASSWORD=recipe postgres:latest
DATABASE_URL=postgres://postgres:recipe@localhost:5432/postgres node cancel-a-postgres-query.ts
```

```ts title="cancel-a-postgres-query.ts"
import { addAbortListener } from 'node:events';

import pg from 'pg';

import {
  PostgresPassageStore,
  type PostgresSession,
} from '@zukhruf/retrieval/postgres';

const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });

// node-postgres takes no signal, so the session cancels its query on the
// server with pg_cancel_backend, from a second connection.
const cancelling: PostgresSession = {
  async query(sql, parameters, { signal } = {}) {
    const client = await pool.connect();
    let cancelled: Promise<unknown> | undefined;
    try {
      const [backend] = (await client.query('SELECT pg_backend_pid() AS pid'))
        .rows;
      using _listening =
        signal === undefined
          ? undefined
          : addAbortListener(signal, () => {
              cancelled = pool.query('SELECT pg_cancel_backend($1)', [
                backend?.pid,
              ]);
            });
      try {
        const { rows } = await client.query(sql, [...parameters]);
        signal?.throwIfAborted(); // an abort the cancel came too late for
        return rows;
      } catch (error) {
        const code = Error.isError(error) && 'code' in error ? error.code : '';
        console.log(`session: the query ended with SQLSTATE ${String(code)}`);
        signal?.throwIfAborted(); // the reason, not "canceling statement due to user request"
        throw error;
      }
    } finally {
      // The cancel ends before the client goes back to the pool, so it
      // cannot cancel the query of the next borrower of this backend.
      try {
        await cancelled;
      } finally {
        client.release();
      }
    }
  },
};

await pool.query(`
  CREATE TABLE docs_passages (id text PRIMARY KEY, source text NOT NULL, seq integer NOT NULL, start integer NOT NULL, "end" integer NOT NULL, text text NOT NULL);
  INSERT INTO docs_passages VALUES ('vault-guide#0', 'vault-guide', 0, 0, 14, 'rotate the key');
`);
const store = new PostgresPassageStore({
  session: cancelling,
  passages: 'docs_passages',
  metadata: (columns) => columns,
});

// Another transaction holds the table, so the read waits on its lock until
// the session cancels it.
const locker = await pool.connect();
await locker.query('BEGIN; LOCK TABLE docs_passages IN ACCESS EXCLUSIVE MODE');
const started = performance.now();
try {
  await store.get(['vault-guide#0'], { signal: AbortSignal.timeout(200) });
} catch (error) {
  const ms = Math.round(performance.now() - started);
  console.log(`store.get: rejected after ${ms} ms with ${String(error)}`);
} finally {
  await locker.query('ROLLBACK');
  locker.release();
  await pool.query('DROP TABLE docs_passages');
  await pool.end();
}
```

Output against Postgres 19.0 on another machine, through an SSH tunnel, with pg 8.23.1 (the cancel opens a new connection through the tunnel, so the time changes from run to run):

```
session: the query ended with SQLSTATE 57014
store.get: rejected after 891 ms with TimeoutError: The operation was aborted due to timeout
```

## Example 3: a SQL Server session

The session cancels its request with mssql's `request.cancel()`. The program holds a table lock in another transaction, as in Example 2.

```sh
docker run -d --rm -p 1433:1433 -e ACCEPT_EULA=Y -e 'MSSQL_SA_PASSWORD=Recipe-6960!' mcr.microsoft.com/mssql/server:2025-latest
SQLSERVER_URL='Server=localhost,1433;User Id=sa;Password=Recipe-6960!;Encrypt=true;TrustServerCertificate=true' node cancel-a-sql-server-query.ts
```

```ts title="cancel-a-sql-server-query.ts"
import { addAbortListener } from 'node:events';

import sql from 'mssql';

import {
  SqlServerPassageStore,
  type SqlServerSession,
} from '@zukhruf/retrieval/sqlserver';

const pool = await sql.connect(process.env['SQLSERVER_URL'] ?? '');

// mssql takes no signal, so the session cancels its request with
// request.cancel().
const cancelling: SqlServerSession = {
  async query(text, parameters, { signal } = {}) {
    const request = pool.request();
    for (const [name, value] of Object.entries(parameters))
      request.input(name, value);
    using _listening =
      signal === undefined
        ? undefined
        : addAbortListener(signal, () => request.cancel());
    try {
      const { recordset } = await request.query(text);
      signal?.throwIfAborted(); // an abort the cancel came too late for
      return recordset;
    } catch (error) {
      const code = Error.isError(error) && 'code' in error ? error.code : '';
      console.log(`session: the request ended with ${String(code)}`);
      signal?.throwIfAborted(); // the reason, not "Canceled."
      throw error;
    }
  },
};

await pool.query(`
  CREATE TABLE docs_passages (id nvarchar(200) PRIMARY KEY, source nvarchar(200) NOT NULL, seq int NOT NULL, start int NOT NULL, [end] int NOT NULL, text nvarchar(max) NOT NULL);
  INSERT INTO docs_passages VALUES (N'vault-guide#0', N'vault-guide', 0, 0, 14, N'rotate the key');
`);
const store = new SqlServerPassageStore({
  session: cancelling,
  passages: 'docs_passages',
  metadata: (columns) => columns,
});

// Another transaction holds the table, so the read waits on its lock until
// the session cancels it.
const locker = new sql.Transaction(pool);
await locker.begin();
await new sql.Request(locker).query(
  'SELECT * FROM docs_passages WITH (TABLOCKX, HOLDLOCK)',
);
const started = performance.now();
try {
  await store.get(['vault-guide#0'], { signal: AbortSignal.timeout(200) });
} catch (error) {
  const ms = Math.round(performance.now() - started);
  console.log(`store.get: rejected after ${ms} ms with ${String(error)}`);
} finally {
  await locker.rollback();
  await pool.query('DROP TABLE docs_passages');
  await pool.close();
}
```

Output against SQL Server 17.0.5065.9 on another machine, through an SSH tunnel, with mssql 12.8.0 (the time changes from run to run):

```
session: the request ended with ECANCEL
store.get: rejected after 641 ms with TimeoutError: The operation was aborted due to timeout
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

For a session, hold a lock in another transaction, as Examples 2 and 3 do, and assert that the call rejects with the reason. The package's own test of a cancelling Postgres session does this against a real server (`src/postgres/pgvector-keyword-retriever.test.ts`).

## Why it works

Both searches print `settled` before the call prints `rejected`: `FusionRetriever` aborted their signal at 200 ms, and it rejected only when both had settled. `fetch` closed each request, and the server saw each client leave. The sessions stop the query on the server: Postgres ends it with SQLSTATE 57014 (`query_canceled`), and mssql ends the request with `ECANCEL`. Each session then rejects with the signal's reason, a `TimeoutError` of `AbortSignal.timeout`.

## Things to know

- **A part that ignores its signal keeps the composite's call pending until the part ends.** Go's `errgroup` and Java's `StructuredTaskScope` accept the same risk ([async ADR 0020](../../../async/docs/adr/0020-an-error-group-runs-inside-one-call-that-settles-only-when-every-work-has-settled.md)). A caller that must not wait wraps its own call: `untilAborted(retriever.retrieve(query, { signal }), signal)` of `@zukhruf/async` rejects at once, and the part goes on after the call rejected.
- **A composite that calls one part waits for it too.** `HydeRetriever`, `RerankRetriever`, `PostprocessingRetriever`, the model call of `MultiQueryRetriever` and the retriever call of `EmbeddingRerankRetriever` reject with the reason only once the part has settled, so a part that ignores its signal keeps their call pending as well ([ADR 0030](../adr/0030-a-call-settles-only-after-the-work-it-started-has-settled.md)).
- **An abort is never a failure.** The call rejects with `signal.reason`, never with the error that a part gave on its abort, and the abort is not in `failures` ([ADR 0014](../adr/0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)).
- **SQLite needs nothing.** Its statements are synchronous, so the package's SQLite store and retrievers check the signal before each statement ([ADR 0017](../adr/0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md)).
