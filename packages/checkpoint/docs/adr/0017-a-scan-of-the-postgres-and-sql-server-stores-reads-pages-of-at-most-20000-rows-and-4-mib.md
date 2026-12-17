# A scan of the Postgres and SQL Server stores reads pages of at most 20,000 rows and 4 MiB

Status: Accepted 2026-12-17 (backlog #9085).

Decision-makers: Ezz asked for a larger page, and for a page of read-ahead only if a measure kept it (context-compiler #7421). The zukhruf session of 2026-12-17 chose the bounds, the byte bound and the end of a page, and dropped the read-ahead, from the measures below.

`scan` reads every value of one map state, in the order of the key hashes. Up to this decision, the Postgres and SQL Server stores read it in pages of 1000 rows, one round trip each, in sequence: the query of a page needs the last key of the page before it (#6514, [ADR 0011](./0011-the-package-has-a-memory-store-and-stores-for-sqlite-postgres-and-sql-server-and-a-host-can-write-its-own.md), #7610). The 1000 rows came from the SQLite store (#6201), where a page costs no round trip. A page had no bound of bytes ([ADR 0015](./0015-a-commit-writes-the-state-changes-in-batches-of-at-most-1000-rows-and-4-mib-in-its-one-transaction.md), Consequences; #7748).

elt reads the whole saved snapshot of a stream through `scan` at each incremental pass. context-compiler's Calendar has about 3.47 million snapshot values, the largest state 2,176,151 rows, and a pass with no change took 615 s at the median on the LAN, and up to 1,894 s off it (#7421). Over the devbox link, the SQL of `scan` took 66.0 ms for each 1000 rows in pages of 1000 rows, 28.5 ms in pages of 20,000 and 27.3 ms in pages of 50,000 (#7421, read-only, on that state).

## Decision

1. The Postgres and SQL Server stores read a page of at most 20,000 rows (`PAGE_ROWS` in `src/pages.ts`).
2. A page also ends after the row that brings its key and value text to 4 MiB (`PAGE_BYTES`), as a batch of a commit does (ADR 0015). The server counts the bytes: a running `sum(octet_length(key) + octet_length(value)) OVER (ORDER BY key_id ROWS UNBOUNDED PRECEDING)` over the page of rows, and the query keeps each row that the rows before it leave under 4 MiB. SQL Server counts `DATALENGTH`, the UTF-16 bytes of an `nvarchar`. A value larger than 4 MiB is a page of its own.
3. The client adds up the same bytes of the rows it got: `Buffer.byteLength` of the UTF-8 text on Postgres, two bytes for each UTF-16 code unit on SQL Server. A page that holds fewer than 20,000 rows and less than 4 MiB is the last. A page that ends on its bytes reads on, and the last page of a state that ends exactly on 4 MiB costs one more query, which gives no row.
4. The keyset stays: each page asks for the keys after the last key of the page before it, in one loop (#7610), and holds no rows of an earlier page. The Postgres page starts after the empty `bytea`, which sorts before every key hash, so the first page has no `$3 IS NULL OR` case.
5. The SQLite store keeps its keyset of 1000 rows: a page of `node:sqlite` is a call in the process, not a round trip.

## Considered Options

- **Pages of 1000 rows.** Each page waits for one round trip. Over the link below, a state of 2,176,151 rows took 149.6 s.
- **Pages of 50,000 rows.** 72.5 s against 70.4 s for 20,000 on the link below, and 27.3 against 28.5 ms for each 1000 rows on the devbox link (#7421): past 20,000, the time is the bandwidth of the link.
- **A bound of rows only.** A page of 20,000 values of 1 MiB holds 20 GiB. The values of a map state have no size limit, and a commit writes values of many MiB (ADR 0015).
- **The running bytes as a column of each row.** The client then reads the end of a page from the last row. The column added 3.2 s on the link below (73.4 s against 70.2 s): it crossed the link in each of the 2,176,151 rows. The client counts the same bytes from the rows it holds, at no cost (70.4 s).
- **A page of read-ahead: the query of page n + 1 before the rows of page n.** The next query needs the last key of the page before it, so the pages stay in sequence; read-ahead overlaps the link with what the consumer does with a page, and no more. On the link below, `scan` alone read the state in 73.2 to 74.1 s, and `scan` into `SqliteSnapshotIndex.fill`, as elt reads it, in 78.6 s: read-ahead saves at most the 4 to 6 % that the consumer takes. It holds two pages in the heap, and leaves a query in flight when the consumer stops or aborts, which the scan then must wait for or cancel, on a connection of the pool. Not kept.
- **A cursor or a stream of the driver.** `PostgresQueryable` and `SqlServerQueryable` of `@zukhruf/sql` give `query` and `transaction`, no cursor, and a server cursor holds a connection open across each `yield` of the scan.

## Consequences

- A scan of a large state takes about half the time over a link: 2,176,151 rows took 149.6 s in pages of 1000 rows and 70.4 s in pages of 20,000 rows and 4 MiB on the link below.
- The heap holds one page: at most 20,000 rows, or about 4 MiB of key and value text with the copies that the driver and `JSON.parse` make of it.
- On Postgres, the window function runs over at most 20,000 rows of the index in key order, and costs no measurable time.
- A caller sees no change in the API or in the order of the values.
- The pass still downloads the whole saved snapshot at each pass. elt #7741 can remove that.
- #7748 stays open for the SQLite store, whose page of 1000 rows has no byte bound.

## Confirmation

- Measures of 2026-12-17 on devbox, Postgres 18.7 in Docker, the scan's SQL over postgres.js named prepared statements (`prepare: true`, as `PostgresJsQueryable` sends it), a state of 2,176,151 rows of the shape of a Calendar snapshot. With no link, the pages cost 2.0 to 2.6 ms each from the first to the 2000th, so Postgres kept the index range in each plan. The link was `tc netem delay 38ms rate 60mbit` on the container: it gave 68.7 ms and 32.2 ms for each 1000 rows in pages of 1000 and 20,000 rows, against the 66.0 and 28.5 ms of the devbox link (#7421).
- Tests in `src/postgres/postgres-checkpoint-store.contract.test.ts` and `src/sqlserver/sqlserver-checkpoint-store.contract.test.ts`: "a scan of 40001 values of 8 characters reads them in pages of 20000, 20000, 1 rows"; "a scan of 9 values of 1048576 characters reads them in pages of 4, 4, 1 rows" (SQL Server: 2, 2, 2, 2, 1, as UTF-16); "a scan of a map state larger than the heap reads every value in a heap of 48 MB", 1024 values of 64 KiB; and "a scan of many pages sends the query of each page after the first from the same stack depth", now with 80,001 keys.
- Mutation proof (write-test `mutate.mjs`, mutants in memory, 2026-12-17), each caught: pages of 1000 rows; no byte bound (both heap tests run out of the heap, and both page tests fail); a Postgres scan and a SQL Server scan that end at a page that its bytes ended; SQL Server bytes counted as one for each code unit.
- The heap test first used values of 1 MiB, and a page with no byte bound passed it: Node keeps a string that it decodes from a buffer of about 1 MB or more outside the heap (64 such strings: 3 MB of heap, 66 MB external), so `--max-old-space-size` does not see them. Values of 64 KiB are in the heap.
