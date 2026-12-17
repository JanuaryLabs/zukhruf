# A commit runs in a transaction of the database, and its write gets that transaction

Status: Proposed 2026-12-17 (backlog #9064).

> **Design for review.** No code yet. The paper is [docs/paper/README.md](../paper/README.md). This record differs from root ADR 0016, point 5, which says that `store.in(transaction)` replaces "the write callback of checkpoint". Ezz rules on the difference (paper, question 1).

Decision-makers: the session a9043e99, for Ezz's review.

[ADR 0007](./0007-a-commit-saves-the-position-the-state-changes-and-the-next-checkpoint-id-together-and-can-write-the-output-in-the-same-transaction.md) lets a reader commit its output with its checkpoint: the store owns the transaction, checks the epoch, runs the `write`, then saves the changes and the position. Today the `write` gets a different object on each engine: a `DatabaseSync` that it must use synchronously (`SqliteWrite`), or the transaction as a `PostgresQueryable` or a `SqlServerQueryable`. `@zukhruf/database` gives one form for each engine: `database.transaction(work)` gives `work` a database of the same class, bound to the transaction, and another store joins it with `in` ([database ADR 0003](../../../database/docs/adr/0003-a-transaction-gives-its-work-a-database-bound-to-it-and-a-store-joins-it-with-in.md)).

Root ADR 0016 proposes the other direction for checkpoint: the host opens the transaction, and the commit joins it.

```ts
await database.transaction(async (transaction) => {
  await insertRows(transaction, page.rows);
  await checkpoints.in(transaction).commit(…);
});
```

That form breaks a rule of the context. `PartitionContext.commit` clears its changes and raises its checkpoint id when the store's commit resolves (`src/partition-context.ts:80` to `:93`). Inside a host's transaction, the commit resolves before the transaction commits. When the host's work throws after the commit, the transaction rolls back, but the context has already dropped its changes and counted the commit. Its next commit then loses those changes, and writes checkpoint id n + 2 after n. ADR 0007, point 6 says the opposite: "A commit that throws leaves the checkpoint and the map states of the store as they were, and keeps the changes of the context." Only the owner of the transaction knows whether it committed.

## Decision

1. **The store owns the transaction of a commit, as ADR 0007 says.** `commit` runs `database.transaction(async (transaction) => …)` on the database of the store. In it, the driver locks and reads the epoch, the store compares it and throws `CheckpointFencedError`, the store runs `write`, and the driver saves the changes and the position. The context clears its changes and raises its checkpoint id only after `database.transaction` resolves, which is after the commit of the engine (sql ADR 0017).
2. **The `write` gets that transaction, a database of the store's engine: `write?: (transaction: D) => Promise<void>`.** The package exports `type Write<D extends Database> = (transaction: D) => Promise<void>`. In the write, the host runs its own SQL on `transaction.connection` (SQLite) or `transaction.queryable` (Postgres, SQL Server), and joins its other stores with `otherStore.in(transaction)`. The three types `SqliteWrite`, `PostgresWrite` and `SqlServerWrite` go.
3. **The write is async on every engine.** A SQLite transaction of `@zukhruf/database` is async (`BEGIN IMMEDIATE`, `await work`, `COMMIT`, under the lock of the connection), so the rule of ADR 0007 that a SQLite write returns `undefined` goes.
4. **On SQLite, `claim` and `reset` also run in `database.transaction`.** They then wait for the lock of the connection, and cannot run inside an open commit while its write awaits. A statement that the host runs on the root connection during a commit still runs in that commit (database ADR 0003, point 3).
5. **`CheckpointStore` has no `in`.** A commit, a claim or a reset in the host's transaction has no caller, and a commit there breaks point 1.

## Considered Options

- **`store.in(transaction)`, as root ADR 0016, point 5.** See above: the context cannot know whether the host's transaction committed. Kafka's `sendOffsetsToTransaction` has this form, and puts the cost on the host: after `abortTransaction`, the application must move the consumer back to the last committed offsets (Kafka's example `ExactlyOnceMessageProcessor` calls `resetToLastCommittedPositions`; recalled, not read for this record). Here the cost would be a new rule, "after a rollback, claim the partition again", and the end of ADR 0007, point 6. No caller needs the host's transaction: elt, `@zukhruf/sqlite-changefeed` and the proactive app each give a `write` or commit alone.
- **`store.in(transaction)` with a check at the next commit.** The fence would also read the stored checkpoint id, and a context whose last commit did not land would merge its old changes again. The reads of a map state between the two commits would miss those changes. It moves the bug, and does not remove it.
- **Keep the three write types.** Each engine then gives its write a different object, and the host's other stores cannot join the transaction with `in`.
- **A write that gets the bound database, in the store's transaction.** Kafka Streams and Kafka Connect own the transaction and run the output in it, which is why ADR 0007 picked this form. This option was selected.

## Consequences

- A host writes `context.commit(position, { write: async (transaction) => { … } })`. The body that used the old argument uses `transaction.connection` or `transaction.queryable`.
- A commit inside another transaction of the same `SqliteDatabase` waits for that transaction forever: the store's transaction waits for the lock that the host's transaction holds. A host gives its output as the `write`, not around the commit.
- On SQLite, the write can now await. While it awaits, a statement that other code runs on the same connection, outside a transaction of the database, runs inside the commit. elt's SQLite stage runs its own `transaction()` of `@zukhruf/sqlite-transaction` on the connection (elt `packages/destinations/sqlite/src/sqlite-writer.ts:753`); after this change, each transaction on that connection must go through the one `SqliteDatabase` of the connection.
- The write contract (`src/testing/contract/checkpoint-store-write.ts`) runs on each engine with a `write` that writes through the transaction, as today.

## Confirmation

- `src/partition-context.ts:80` to `:93` at zukhruf 73f2e6e4: the context raises `#checkpointId` and clears `#pending` after `store.commit` resolves.
- `packages/database/src/sqlite/sqlite-database.ts` (the transaction of a SQLite database is async and takes the lock of the connection) and `postgres-database.ts` (the bound database shares the provisions of its root), as of 2026-12-17.
- To prove when built: the contract case "a write that throws after its output rolls back the output, the checkpoint and the map states, and a retry commits them" on each engine, and a new case "a write that joins another store with in commits that store's rows with the checkpoint".
