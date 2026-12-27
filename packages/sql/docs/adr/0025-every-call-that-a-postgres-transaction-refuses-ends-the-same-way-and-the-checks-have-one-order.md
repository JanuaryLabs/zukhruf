# Every call that a Postgres transaction refuses ends the same way, and the checks have one order

Status: Accepted 2026-12-27 (backlog #11570).

Decision-makers: the main session of the item, which applied the rule of [ADR 0022](./0022-a-postgres-transaction-whose-work-lost-a-part-of-itself-rejects.md) and [ADR 0024](./0024-of-a-postgres-transaction-and-its-inner-ones-only-the-innermost-that-runs-takes-a-call.md). This is a consequence of ADR 0024, where Ezz decided on 2026-12-27 that the package refuses a statement beside an inner transaction. He was asked nothing new here.

ADR 0024 says that a refused call counts as a statement that failed: when nobody reads it, the transaction rolls back and rejects with it. It left out one refusal of the same kind. An inner `transaction()` that gives an `isolationLevel` is refused too, since an inner transaction joins one whose level is set. When nobody read that refusal, the outer transaction committed without the rows of the inner work, and the `TypeError` was an unhandled rejection. A review of the change of ADR 0024 found this, and found no reason for it in the records.

The check of the level also came before each other check. So a call that was refused for two reasons got the `TypeError` of the level, also with a signal that already aborted or on a transaction that ended.

## Decision

Every call that the package refuses at once ends the same way, whatever refused it, and a `query` and a `transaction()` have one order of checks.

- **A refused call counts as a statement that failed,** now also an inner `transaction()` that gives an `isolationLevel`. It runs no work and sends nothing. When the work reads the refusal and goes on, the transaction commits. When nobody reads it, the transaction rolls back and rejects with it, and there is no unhandled rejection. The class and the text of the refusal of a level stay.
- **When more than one refusal applies,** the call gets the first of these:
  1. A signal that already aborted: its reason. The caller gave the call up, so no other answer helps it. ADR 0024 has this place.
  2. A call on a transaction or an inner transaction that ended: `PostgresTransactionAlreadyClosedError`. It comes before the next one because an ended transaction has no end to wait for. ADR 0024 has this place too.
  3. A call beside a running inner transaction: its `TypeError`.
  4. For a `transaction()`, an inner `isolationLevel`: its `TypeError`. It comes last because the first three refuse the call with any level, so a caller who only takes the level away would be refused again.
- **After the work of the outermost transaction settled,** a `transaction()` that gives an `isolationLevel` ends as each other late call does, as ADR 0024 says. After the end of the transaction, a late call that nobody reads is still an unhandled rejection, since nothing else reports it.
- **What stays outside:** an inner `transaction()` that is not refused keeps its own promise. When its own work fails or its own signal aborts, and nobody reads it, that is an unhandled rejection, and the rest commits unless Postgres saw the failure. That includes one whose signal had aborted before the call, when nothing else refuses the call. Whether the outer one rejects with it is open (#11572).

## Considered Options

- **The refusal of a level goes through the mechanism of the other refusals.** Chosen. `OpenTransaction.join` gets the level and makes each check of a `transaction()`, so the end and the order have one place.
- **The exception stays, with its reason written down.** There is no reason to write. The package knows the refusal at once and the work never starts, as with each other refused call.
- **The outer transaction tracks every inner `transaction()` call, also one whose own work fails.** Not built here: it is #11572. Two records are against it. ADR 0021 says that an inner transaction that nobody awaits is an unhandled rejection and that the rest commits. ADR 0022 leaves the failure of a helper that waits for a timer an unhandled rejection, and an inner work can fail that late too. A refusal has its outcome before COMMIT goes out, and an inner work can have it after.

## Consequences

- What a caller sees change:

  | The inner `transaction()` that gives an `isolationLevel` | Before                                                                               | Now                                                                                |
  | -------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
  | Nobody reads its refusal                                 | The outer one committed, and the `TypeError` of the level was an unhandled rejection | The outer one rolls back and rejects with the refusal, with no unhandled rejection |
  | On an inner transaction that ended                       | The `TypeError` of the level                                                         | `PostgresTransactionAlreadyClosedError`                                            |
  | Beside a running inner transaction                       | The `TypeError` of the level                                                         | The `TypeError` of a call beside a running one                                     |
  | With a signal that already aborted                       | The `TypeError` of the level                                                         | The reason of the signal                                                           |
  | After the outermost transaction ended                    | The `TypeError` of the level                                                         | `PostgresTransactionAlreadyClosedError`                                            |

- A work that reads the refusal and catches it still commits. The order of the checks of a `query` does not change.
- A caller who gave a level and did not await the call now loses the whole transaction, with an error that says why, where it lost only the inner work.
- SQL Server does not change (#11485). Its transaction has a refusal of its own.

## Confirmation

- `src/postgres/open-transaction.test.ts`: an inner `isolationLevel` on the transaction itself, beside a running inner one and on an ended one. A refusal that nobody reads rejects the transaction with no unhandled rejection, a refusal that the work caught lets it commit, and it is not the cause of a later ROLLBACK. The same call from a helper after the work resolved, and after the end. With a signal that already aborted, each refused call that nobody reads rejects the transaction with the reason. Of two refusals that nobody reads, the first rejects it. And a refusal that the work caught does not hide the later failure of a statement before it.
- `src/postgres/postgres-queryable.test.ts`, against Postgres 18.7 on the five paths: an inner `isolationLevel` that nobody reads rolls the outer transaction back, and no row is stored.
- 26 tests are new. 17 of them fail on the code before. The other 9 pass there and cover behavior that no test held.
- 7 new mutants ran, and the tests catch each: the refusal of a level as a plain rejection (6 tests fail), the level before the place of the call (6), before the signal (3) and before the end of the outermost transaction (2), the reason of an aborted signal as a plain rejection (5), the last refusal in place of the first (2), and a refused call that counts as an answer to the statements before it (1). The 20 mutants of ADR 0024 are still caught.
