# A reset can write in its own transaction, as a commit does

Status: Accepted 2026-12-23 (elt #9700).

Decision-makers: Ezz, on 2026-12-23: "Build it as shown".

A reader that starts over must often drop its output too: the Clear of Airbyte, the reset tool of Kafka Streams. When the output is in the database of the store, the two changes were two transactions. A reader that stops between them has no checkpoint and all its old rows, and a reader that appends then writes every row a second time. elt's `pipeline.clear()` does this on each of its destinations.

`commit(position, { write })` has the answer for the other direction: the output and the position go out in one transaction, and `write` gets it (ADRs [0007](./0007-a-commit-saves-the-position-the-state-changes-and-the-next-checkpoint-id-together-and-can-write-the-output-in-the-same-transaction.md) and [0020](./0020-a-commit-runs-in-a-transaction-of-the-database-and-its-write-gets-that-transaction.md)).

## Decision

`ConsumerGroup.reset(target, options)` takes the same `write`, of the type `Write<E>`:

```ts
await group.reset(
  { stream: 'orders' },
  {
    write: (transaction) => {
      transaction.connection.exec('DELETE FROM orders');
      return undefined;
    },
  },
);
```

1. The store raises the epoch, removes the checkpoint and the map states, and runs `write`, in one transaction. When `write` throws, nothing changed, and the caller gets that error.
2. The epoch goes first. So a claim that was live before the reset is fenced, also when its commit waited for the lock of the reset ([ADR 0009](./0009-a-consumer-group-lists-and-resets-its-checkpoints-and-a-reset-fences-the-live-owner.md)).
3. `write` runs also when the group has no checkpoint for the stream. The caller asked for both.
4. The signal does what it does in a commit. On Postgres and SQL Server, a signal that aborts while `write` runs rolls the reset back. On SQLite the reset is synchronous, and the store reads the signal only before it starts.
5. **Each stream of a consumer group has one lock on Postgres and SQL Server.** A reset takes it exclusive as the first statement of its transaction, and holds it to the end. A claim takes it shared, for its own transaction only. So a claim that comes during a reset waits, and then reads what the reset left: no checkpoint for a partition that it reset. Two claims never wait for each other because of this lock.
   - Why: a reset raises the epoch of the keys that have a row. A partition that no reader claimed has no row to lock. Without the stream lock, its first claim could commit during the reset. The `write` then removed the rows of that commit, but its checkpoint stayed, so no reader read those rows again.
   - A reset of one partition takes the same lock. So a claim of each other partition of the stream waits too, until that reset ends. A reset is rare, and one lock is one rule.
   - The order of the locks is always the same: the stream, then the checkpoint row, then the output. A commit takes no stream lock: its key has a row, and the epoch fences it.
   - Postgres: `pg_advisory_xact_lock` and `pg_advisory_xact_lock_shared`, on the first 64 bits of the stream id ([ADR 0019](./0019-each-engine-is-a-private-driver-of-the-store-and-the-fence-the-epoch-and-the-commit-order-are-written-once.md)). A claim stays one statement. A `MATERIALIZED` CTE takes the lock, and the `INSERT` gets its one row from that CTE, so it cannot run before the lock is granted. The reset takes the lock in a statement of its own, because the snapshot of the `UPDATE` must be newer than the lock.
   - SQL Server: `sp_getapplock` with `@LockOwner = 'Transaction'`, on the stream id. A negative result code is an error. A claim is one request that holds its whole transaction, with `XACT_ABORT ON`, so a cancel rolls it back.
   - SQLite needs no such lock. Its transaction holds the write lock of the database.

## Considered Options

- **The caller resets first, and then writes** (the state before this record). A crash between them doubles the rows of an append.
- **The caller writes first, and then resets.** A crash between them leaves a checkpoint past rows that are gone, so they are lost. A live owner can also write between the two.
- **A mark that says "a clear is open", which the next claim finishes.** It works over two databases, but the claim must then know how to empty an output that only the caller knows.
- **The write in the transaction of the reset.** This option was selected.

For the first claim during a reset:

- **A warning in the documents.** The host cannot always know that a first reader starts.
- **`HOLDLOCK` on `stream_id` on SQL Server.** The table has no index on that column, so the range is the whole table, and the first claim of every stream waits.
- **A claim on SQL Server in a transaction of the database.** It is three requests in place of one.
- **One lock for each stream.** This option was selected.

## Consequences

- The `reset` of a driver runs in a transaction that the store opened, as `fence` and `save` do. The order of a reset is in `src/checkpoints.ts` once ([ADR 0019](./0019-each-engine-is-a-private-driver-of-the-store-and-the-fence-the-epoch-and-the-commit-order-are-written-once.md)). A reset with no `write` runs the same statements, with the stream lock first.
- Do not wait in the `write` of a reset for a claim of the same stream on Postgres and SQL Server. The claim waits for the reset, and the reset waits for its `write`, so neither ends. The server cannot see this deadlock.
- The lock belongs to the database, not to the schema. Two stores in two schemas of one database, with the same consumer group and stream, share it. Then a claim of one can wait for a reset of the other. Two streams whose first 64 bits are equal on Postgres do the same. The result stays correct.
- On SQL Server, a first claim of another stream can still wait for a reset, as before this record. The `MERGE … WITH (HOLDLOCK)` of a claim locks the range up to the next key, and the reset can hold the row of that key.
- A claim costs a little more. Median of 200 claims, the old and the new SQL in turn, three rounds, on 2026-12-23 on a busy machine: Postgres 0.43 to 0.54 ms before and 0.49 to 0.59 ms after; SQL Server 1.5 to 2.0 ms before and 1.8 to 2.5 ms after.

## Confirmation

- `src/testing/contract/checkpoint-store-write.ts`: five cases of a reset with a `write`, on SQLite in memory and in a file, on Postgres and on SQL Server.
- `src/checkpoint-store.postgres.test.ts`: "a live owner whose commit waits for the lock of a reset is fenced when the reset commits, and its write does not run". A probe on 2026-12-23 gave the same result on SQL Server.
- `src/checkpoint-store.postgres.test.ts` and `src/checkpoint-store.sqlserver.test.ts`: "a signal that aborts while the write of a reset runs rejects the reset with its reason, and the live owner still commits".
- `src/testing/contract/checkpoint-store-reset-lock.ts`, on Postgres and on SQL Server: a first claim during a reset waits, starts with no checkpoint, and its output stays (a stream with no partition, a stream with another partition, and a reset of that partition alone); a claim of another stream does not wait; a claim that waits stops when its signal aborts. Without the lock of the claim, all but the case of another stream fail. With one lock for all streams, that case fails.
- A probe on 2026-12-23 claimed and committed a new partition inside the `write`, which then ran `DELETE` on the output. Before the stream lock, the output was empty and the checkpoint stayed, on both engines. With it, the claim waited, and its row and its checkpoint were both there.
- A probe on 2026-12-23 ran six readers and two resetters for 8 seconds on two streams. No statement failed with a deadlock, and the output of each partition was that of its checkpoint, on both engines.
