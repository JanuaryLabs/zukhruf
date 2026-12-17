# A commit runs in a transaction of the database, and its write gets that transaction

Status: Accepted 2026-12-17 (backlog #9064). Proposed earlier that day; Ezz kept `write` (question 1 of the design) and ruled that SQLite follows its nature, synchronous (question 3).

This record differs from root ADR 0016, point 5, which says that `store.in(transaction)` replaces "the write callback of checkpoint".

Decision-makers: Ezz (the rulings), the session a9043e99 (the design).

[ADR 0007](./0007-a-commit-saves-the-position-the-state-changes-and-the-next-checkpoint-id-together-and-can-write-the-output-in-the-same-transaction.md) lets a reader commit its output with its checkpoint: the store owns the transaction, checks the epoch, runs the `write`, then saves the changes and the position. Today the `write` gets a different object on each engine: a `DatabaseSync` that it must use synchronously (`SqliteWrite`), or the transaction as a `PostgresQueryable` or a `SqlServerQueryable`. `@zukhruf/database` gives one form for each engine: `database.transaction(work)` gives `work` a database of the same class, bound to the transaction, and another store joins it with `in` ([database ADR 0003](../../../database/docs/adr/0003-a-transaction-gives-its-work-a-database-bound-to-it-and-a-store-joins-it-with-in.md)).

Root ADR 0016 proposes the other direction for checkpoint: the host opens the transaction, and the commit joins it. On Postgres:

```ts
await database.transaction(async (transaction) => {
  await insertRows(transaction, page.rows);
  await checkpoints.in(transaction).commit(…);
});
```

That form breaks a rule of the context. `PartitionContext.commit` clears its changes and raises its checkpoint id when the store's commit resolves (`PartitionContext.commit` of `src/partition-context.ts`). Inside a host's transaction, the commit resolves before the transaction commits. When the host's work throws after the commit, the transaction rolls back, but the context has already dropped its changes and counted the commit. Its next commit then loses those changes, and writes checkpoint id n + 2 after n. ADR 0007, point 6 says the opposite: "A commit that throws leaves the checkpoint and the map states of the store as they were, and keeps the changes of the context." Only the owner of the transaction knows whether it committed.

## Decision

1. **The store owns the transaction of a commit, as ADR 0007 says.** `commit` runs `database.transaction(work)` on the database of the store. In it, the driver locks and reads the epoch, the store compares it and throws `CheckpointFencedError`, the store runs `write`, and the driver saves the changes and the position. The context clears its changes and raises its checkpoint id only after the transaction commits (sql ADR 0017).
2. **The `write` gets that transaction, a database of the store's engine, and it has the nature of that engine.** The package exports `type Write<E extends Engine> = (transaction: Engines[E]) => E extends 'sqlite' ? undefined : Promise<void>`. A SQLite write gets the `SqliteDatabase` bound to the transaction and returns `undefined`; a Postgres or SQL Server write gets the bound `PostgresDatabase` or `SqlServerDatabase` and returns a promise. In the write, the host runs its own SQL on `transaction.connection` (SQLite) or `transaction.queryable` (Postgres, SQL Server), and joins its other stores with `otherStore.in(transaction)`. The three types `SqliteWrite`, `PostgresWrite` and `SqlServerWrite` go.
3. **On SQLite, the whole commit is synchronous, as node:sqlite is.** `SqliteDatabase.transaction` runs its work synchronously and refuses a work that returns a promise (database ADR 0003, amended in 1a1a3577), so the commit's `BEGIN IMMEDIATE`, fence, write, save and `COMMIT` all run before `commit` returns. No other code of the process runs inside the commit, and none waits for a lock. An async SQLite write does not compile, and a JavaScript caller's write that returns anything but `undefined` throws a `TypeError` and rolls back, as ADR 0007 says. `claim` and `reset` run to their end before they return too.
4. **On Postgres and SQL Server, the commit awaits each step.** The bound database is the transaction of the queryable (sql ADR 0006). The driver of each engine says how a step follows the last (ADR 0019): on SQLite at once, on the server engines when the promise resolves.
5. **`CheckpointStore` has no `in`.** Ezz kept `write` on 2026-12-17 (question 1 of the design): a commit, a claim or a reset in the host's transaction has no caller, and a commit there breaks point 1.

## Considered Options

- **`store.in(transaction)`, as root ADR 0016, point 5.** See above: the context cannot know whether the host's transaction committed. Kafka's `sendOffsetsToTransaction` has this form, and puts the cost on the host: after `abortTransaction`, the application must move the consumer back to the last committed offsets (Kafka's example `ExactlyOnceMessageProcessor` calls `resetToLastCommittedPositions`; recalled, not read for this record). Here the cost would be a new rule, "after a rollback, claim the partition again", and the end of ADR 0007, point 6. No caller needs the host's transaction: elt, `@zukhruf/sqlite-changefeed` and the proactive app each give a `write` or commit alone.
- **`store.in(transaction)` with a check at the next commit.** The fence would also read the stored checkpoint id, and a context whose last commit did not land would merge its old changes again. The reads of a map state between the two commits would miss those changes. It moves the bug, and does not remove it.
- **Keep the three write types.** Each engine then gives its write a different object, and the host's other stores cannot join the transaction with `in`.
- **An async write on every engine.** While a SQLite write awaits, a statement that other code runs on the connection runs inside the commit, and elt's SQLite stage runs its own transactions on that connection. Ezz ruled on 2026-12-17 to follow the nature of each engine (question 3 of the design): SQLite stays synchronous.
- **A write that gets the bound database, in the store's transaction.** Kafka Streams and Kafka Connect own the transaction and run the output in it, which is why ADR 0007 picked this form. This option was selected.

## Consequences

- A host writes `context.commit(position, { write: (transaction) => { …; return undefined; } })` on SQLite, and `{ write: async (transaction) => { … } }` on Postgres and SQL Server. The body that used the old argument uses `transaction.connection` or `transaction.queryable`.
- A root transaction of a `SqliteDatabase` opened while another transaction of the connection is open throws the engine's error ("cannot start a transaction within a transaction"); a transaction of a bound database joins the open one (database ADR 0003). A host gives its output as the `write`, not around the commit, and runs every transaction of a connection through the one `SqliteDatabase` of that connection.
- The write contract (`src/testing/contract/checkpoint-store-write.ts`) runs on SQLite in memory and in a file, on Postgres and on SQL Server, with a `write` that writes through the transaction.

## Confirmation

- `src/partition-context.ts` `PartitionContext.commit`: the context raises `#checkpointId` and clears `#pending` after the store's commit resolves.
- `packages/database/src/sqlite/sqlite-database.ts` `SqliteDatabase.transaction` (synchronous, a bound transaction joins, a work that returns a promise is refused) at 1a1a3577, and `postgres-database.ts` (the bound database shares the provisions of its root).
- `src/checkpoint-store.sqlite.test.ts`: "a commit on SQLite runs its write and saves the checkpoint in its transaction before the call returns" and "a SQLite write that gives a promise is refused, and the commit writes nothing"; `src/engines.test.ts`: an async SQLite write and a Postgres or SQL Server write that gives no promise do not compile; the write contract on each engine.
