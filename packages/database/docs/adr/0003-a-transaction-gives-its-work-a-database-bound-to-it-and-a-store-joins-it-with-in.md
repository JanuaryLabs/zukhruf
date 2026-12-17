# A transaction gives its work a database bound to it, and a store joins it with `in`

> **Design for review.**

Status: Proposed 2026-12-17 (#9063).

Decision-makers: the session a9043e99, for Ezz's review.

Two stores of one database must sometimes write in one transaction: deepagents admits a message and records it in its outbox; elt commits its output with its checkpoint. Today each place does this its own way: `bind(tx)` on each Postgres store of deepagents, a `Proxy` in `SqliteAdmissionGate`, and a write callback in `@zukhruf/checkpoint`.

## Decision

1. `database.transaction(work)` runs `work` in a transaction of `@zukhruf/sql` (sql ADR 0006: a callback that gives `Promise<void>`; a nested transaction is a savepoint). `work` gets a database of the same class, bound to the transaction, which shares the provisions of its root.
2. A store has `in(transaction)`, which gives a view of the same store whose statements run on that database.
3. The view provisions on the root database, outside the transaction.

## Considered Options

- **Each store method takes an optional transaction.** Every method of every store gets one more parameter, as River's `InsertTx` doubles each verb.
- **An ambient transaction in `AsyncLocalStorage`.** A statement runs in a transaction that its code does not name.
