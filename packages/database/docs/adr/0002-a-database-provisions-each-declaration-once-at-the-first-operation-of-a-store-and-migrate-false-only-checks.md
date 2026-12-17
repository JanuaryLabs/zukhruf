# A database provisions each declaration once, at the first operation of a store, and `migrate: false` only checks

Status: Accepted 2026-12-17 (#9063).

Decision-makers: Ezz ruled on 2026-12-17 that the stores own their tables and the host gives one policy for each database (root ADR 0016). This record is the design of the session a9043e99, for his review.

A store has a declaration of its tables (schema-drift) and a `rows` value that only it knows: a cache keeps its rows, a table rebuilt from the caller's documents replaces them. The database must apply it or check it before the store's first statement, once, and the host must not be able to use a store before that.

## Decision

1. `database.provision(declaration, { rows })` gives a promise that settles when the declaration fits. With `migrate` (the default) it runs schema-drift's `apply`, which takes its own lock and reads the ledger again inside its transaction (schema-drift ADR 0014). With `migrate: false` it runs `check`.
2. The database keeps one promise for each declaration name. Every store with that declaration awaits the same promise, so two stores on one table provision once. A rejected promise is removed, so the next operation tries again (a database that was not reachable at start).
3. A store calls `provision` at the start of its first operation, not in its constructor. A constructor runs no query, so building stores has no order, and a provision that fails rejects an operation that the host awaits, not a promise that nobody awaits.
4. The provision of a store bound to a transaction runs on the root queryable, outside the transaction, on Postgres and SQL Server; on SQLite it runs inside the open transaction of the one connection, and a rollback drops it (ADR 0003).

## Considered Options

- **The host calls `await database.migrate()` after it built every store, and a token proves it.** The researcher's probe showed the types work, but each store needs a token and a host step, and a store built after `migrate` needs an error. No server-database leader puts readiness in a type.
- **Provision in the constructor.** It cannot be awaited on Postgres and SQL Server, and a failure would be an unhandled rejection.
- **A `migrate` option on each store.** The facts behind it (a login, a staging slot) belong to the whole database (`~/.claude/scratch/research/adr-0007-still-holds-internal.md`); Rails, Django and Ecto put the switch on the database.
- **Check by default, as Quartz.NET 4 does.** Every host of Ezz's applies at every start today, and five host bugs were a forgotten apply (#6996, #7001, #7011, #7085, #7974). pg-boss and Hangfire apply by default.
