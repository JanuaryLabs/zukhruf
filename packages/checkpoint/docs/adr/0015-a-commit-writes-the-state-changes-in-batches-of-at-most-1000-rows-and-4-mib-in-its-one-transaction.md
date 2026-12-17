# A commit writes the state changes in batches of at most 1000 rows and 4 MiB, in its one transaction

Superseded in part on 2026-12-17 (#9085) for the read side. The batches of a commit keep 1000 rows, but 1000 rows are no longer the page of a read: `scan` of the Postgres and SQL Server stores reads pages of at most 20,000 rows and 4 MiB ([ADR 0017](./0017-a-scan-of-the-postgres-and-sql-server-stores-reads-pages-of-at-most-20000-rows-and-4-mib.md)).

Status: Accepted 2026-12-10 (elt backlog #7611, part b). Amended in part by [ADR 0016](./0016-a-postgres-commit-sends-the-statements-that-need-no-reply-together-and-waits-once-for-each-batch.md) on 2026-12-10: a batch of the Postgres store holds the changes of every map state of the commit, and goes out with the position and the cleared map states.

Decision-makers: Ezz ruled on 2026-12-10 (#7611): every store writes the state changes of a commit in bounded batches, by rows and by bytes, inside its one transaction, so that no statement and no parameter grows with the state. A store must not need memory in proportion to its whole state to commit it. The implementer session of 2026-12-10 chose the bounds from the measures below.

Up to this decision, the Postgres store wrote the values of one map state in one `INSERT … SELECT FROM unnest($3::bytea[], $4::text[], $5::integer[], $6::text[])`. It made the four arrays of every changed value, with the JSON text of each value, and the driver then wrote each array as one escaped array literal. The DELETE of the deleted keys took one array of every key. The SQL Server store sent every changed value in one JSON parameter for `OPENJSON`, and every deleted key in another.

The cost grows with the state. On 2026-12-10 a first load of Mail in context-compiler changed every group of its snapshot in one commit. The heap rose from 245 MB to 1,012 MB in 46 minutes, then went to the limit of 4,057 MB in less than 30 seconds, and V8 stopped the process. The native stack of the report was `String.prototype.replace` in `Array.prototype.map`: `serializeArray` of postgres.js (`types.js:395-406`), which escaped the array of the JSON texts of every value of the snapshot.

## Decision

1. The Postgres and SQL Server stores write the set values and the deleted keys of each map state in batches. A batch holds at most 1000 rows, and it ends once its rows hold 4 MiB of key and value text. A row larger than 4 MiB is a batch of its own.
2. A store encodes the rows of one batch only. The JSON text of a value is made when its batch fills, and the batch goes after its statement runs. The arrays or the JSON of every value never exist at the same time.
3. The batches run in order, in the transaction of the commit, after the check of the epoch and the `write`. The commit stays all or nothing ([ADR 0007](./0007-a-commit-saves-the-position-the-state-changes-and-the-next-checkpoint-id-together-and-can-write-the-output-in-the-same-transaction.md)), and a fenced claim still writes nothing ([ADR 0008](./0008-a-newer-claim-fences-an-older-one-and-a-commit-of-a-fenced-claim-throws-and-writes-nothing.md)). A batch that the database refuses rolls back the batches before it.
4. The SQLite store keeps its statement for each row, with seven parameters. No statement and no parameter of it grows with the state, so it already holds the bound. SQLite's limit of host parameters (32766) is far away.
5. The DELETE of the cleared map states stays one statement. It holds the names of the cleared map states, not their keys, so it does not grow with the state.
6. The API does not change. A caller gives the same `StateChanges`, and the bounds are constants of the package.

## The bounds

- **1000 rows.** It is the page of each read of the stores. On 2026-12-10 a commit of 100,000 values of 64 bytes into a local Postgres took 2,132 ms in batches of 100 rows, 1,360 ms of 250, 1,209 ms of 1000, 1,155 ms of 4000, and 1,145 ms in one statement. 1000 rows cost about 5 % against one statement.
- **4 MiB.** A row count alone lets a batch of large values grow without a limit. 1000 values of 4 KiB fill 4 MiB. A commit of 20,000 values of 4 KiB took 930 ms in batches of 3.9 MiB, 983 ms in batches of 15.7 MiB, and 838 ms in one statement of 78 MiB. A larger batch gained nothing. A driver holds a few copies of a batch (the JSON texts, the escaped literal or the JSON parameter), and SQL Server sends `nvarchar` as UTF-16, at twice the bytes.

## Considered Options

- **One statement for each map state.** This was the shape before this decision. Its memory grows with the state, and a first load of a large snapshot stops the process.
- **One statement for each row.** It is bounded, and the SQLite store does it, because a statement of `node:sqlite` is a call in the same process. On Postgres and SQL Server each row is a round trip: in the measure above, batches of 100 rows already took twice the time of batches of 1000.
- **A transaction for each batch.** A crash between two batches would leave part of the state with the old position, and a fenced claim could write its first batches. ADR 0007 and ADR 0008 do not allow this.
- **Batches by rows and by bytes in the one transaction.** This option was selected.

## Consequences

- A commit needs memory for one batch, not for the state. In the tests, the Postgres store committed 24 values of 1 MiB (one shared string) in a heap of 24 MB, and the SQL Server store in a heap of 48 MB. The commit of the same values in one statement ran out of the same heap.
- A commit of a large state is several statements in one transaction. The transaction is a little longer than before, by the round trips of the batches.
- The read side is not part of this decision: `scan` reads pages of 1000 rows, with no bound of bytes.

## Confirmation

- Tests in `src/postgres/postgres-checkpoint-store.contract.test.ts`, `src/sqlserver/sqlserver-checkpoint-store.contract.test.ts` and `src/sqlite/sqlite-checkpoint-store.test.ts`: "a commit of a map state larger than the heap commits in a heap of … MB, and every value reads back" runs the commit in a child Node.js process with a small `--max-old-space-size` (`NodeCommand` of `@zukhruf/process`), so a fatal out-of-memory error fails only that test; "a commit whose last batch the table refuses writes none of its batches, and keeps the checkpoint and the map state as they were" (SQLite: "last value") makes the last batch fail on a version that the column refuses.
- Mutation proof (write-test `mutate.mjs`, mutants in memory, 2026-12-10): the commit of every value in one statement, and batches bounded by rows only, ran out of the heap on Postgres and SQL Server; the batches on a session outside the transaction, on Postgres and SQL Server, and a SQLite commit outside its transaction, left rows that the atomicity test found; a SQLite commit that encodes every value first ran out of the heap.
- The Mail report of 2026-12-10: `report.20261210.010611.88853.0.001.json` (elt backlog #7611).
