# A Postgres commit sends the statements that need no reply together, and waits once for each batch

Amended on 2026-12-10 (#6882): the port of point 6 is `PostgresQueryable` of `@zukhruf/sql/postgres`, in place of `PostgresSession`. Its adapters run the queries of one transaction in the order sent, as pg and postgres.js do on one connection. The arrays of a batch go as Postgres arrays (`bytea[]`, `text[]`, `integer[]`), as before the move: the port takes an array parameter.

Status: Accepted 2026-12-10 (elt backlog #7644, change 1; zukhruf backlog #7652).

Decision-makers: Ezz approved change 1 of elt #7644 on 2026-12-10: the commit transaction of an elt stream goes in three flights, and a large checkpoint state keeps at most one batch in flight (the bound of [ADR 0015](./0015-a-commit-writes-the-state-changes-in-batches-of-at-most-1000-rows-and-4-mib-in-its-one-transaction.md)). This ADR is the part of `@zukhruf/checkpoint`. The implementer session of 2026-12-10 chose the shape below.

Up to this decision, the commit of the Postgres store waited for the reply of each statement before it sent the next: the fence (`SELECT epoch … FOR UPDATE`), the `write` of the caller, the DELETE of the cleared map states, one DELETE and one INSERT for each batch of each map state, and the UPDATE of the position. A round trip is the time from a statement to its reply. Over a network each wait costs one round trip, and only the fence has a reply that the commit reads. On 2026-12-08 the commit transaction of one elt stream waited 18 times (report `elt-pass-round-trips.md` of the #7644 study, section "T3 Commit transaction"); the minimum that keeps each check of the client is 3.

Postgres answers the statements of one connection in the order they arrive, so a client can send a statement before the reply of the one before. That is pipelining: postgres.js does it when a caller sends a query before it awaits the one before, and node-postgres does it in pipeline mode (`pipeline: true`, 8.23).

## Decision

1. The fence goes first, and the commit waits for its reply: the client compares the epoch before the `write` runs ([ADR 0008](./0008-a-newer-claim-fences-an-older-one-and-a-commit-of-a-fenced-claim-throws-and-writes-nothing.md)).
2. The `write` of the caller runs next, as before. The commit waits until it resolves.
3. Then the commit sends the UPDATE of the position, the DELETE of the cleared map states, and the statements of the first batch of key changes, with no wait between them. It waits for their replies before it encodes the next batch, so one batch at a time is in memory and in flight (ADR 0015, decision 2). A commit whose changes fit in one batch waits two times: for the fence and for the rest.
4. A batch holds the deleted keys and the set values of every map state of the commit, at most 1000 rows and 4 MiB (ADR 0015, decision 1). It is at most two statements: one DELETE and one INSERT, each with an array of the map state hashes beside the arrays of the keys, read with `unnest`. The deleted keys go before the set values, and the cleared map states before both.
5. The commit stays all or nothing in its one transaction ([ADR 0007](./0007-a-commit-saves-the-position-the-state-changes-and-the-next-checkpoint-id-together-and-can-write-the-output-in-the-same-transaction.md)). When a statement fails, Postgres refuses each statement after it in the transaction (`25P02`, "current transaction is aborted"). The session answers in the order sent, so `Promise.all` rejects with the error of the first statement that failed, and the commit throws it.
6. The `PostgresSession` port says it: a transaction's session can get a query before the reply of the one before, and it runs the queries in the order sent.

The SQL Server store does not change. tedious, the driver of mssql, runs one request at a time on a connection ("Requests can only be made in the LoggedIn state", `tedious/lib/connection.js:2291`, 20.4.1), and a transaction of mssql refuses a second request while one runs (`EREQINPROG`, `mssql/lib/base/transaction.js:73`, 12.8.0). TDS has no pipelining of requests. A SQL Server commit that waits less needs its statements in one batch of SQL text, which is another decision.

## Considered Options

- **Wait for each statement.** This was the shape before this decision: one wait for each statement, and one for each batch of each map state.
- **Send every statement at once.** It waits two times for any commit, but it encodes every batch before the first reply. That is the memory of the whole state, which ADR 0015 refuses.
- **Keep a batch for each map state, and wait for each batch.** It keeps the statements of ADR 0015 as they were, but a commit that changes three map states waits four or more times. elt changes up to three map states of a snapshot in one commit.
- **A batch that spans the map states, sent with the position, one wait for each batch.** This option was selected.

## Consequences

- A commit of changes that fit in one batch waits two times, whatever the number of map states. A commit of a larger state waits one more time for each further batch, as before.
- The UPDATE of the position goes before the state changes, not after them. In one transaction no reader sees the order, and the fence already holds the lock of the checkpoint row.
- A host session must run the queries of a transaction in the order sent. postgres.js does. node-postgres outside pipeline mode queues them too, but it warns that pg 9 removes that queue; such a host turns on `pipeline: true`.

## Confirmation

- Tests in `src/postgres/postgres-checkpoint-store.contract.test.ts`, through a session that counts the round trips of each transaction and the most rows in flight: "a commit that sets, deletes and clears in three map states waits for two replies…" (6 waits before this decision), "a commit of 2500 values in two map states waits once for each batch of 1000 rows, and never has more than one batch unanswered" (5 waits before, 4 after, at most 1000 rows in flight), and "a commit whose position the table refuses rejects with that error, not with the abort of the statements sent after it…". The tests of ADR 0008 and ADR 0015 pass on a node-postgres pool in pipeline mode.
- Mutation proof (write-test `mutate.mjs`, mutants in memory, 2026-12-10): a wait after the position, a wait between the deletes and the sets of a batch, and a wait after the batches each failed the first two tests; every batch sent before any reply failed the batch test and ran out of the heap of 24 MB; the error of the last failed statement in place of the first failed the third test.
