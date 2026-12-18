# A database over a data source reserves a connection, and a transaction gives its work a database of its own type

Status: Accepted 2026-12-18 (backlog #9192). Built 2026-12-18 (#9192 step 3): see [Built](#built).

Decision-makers: Ezz, who gave his go on 2026-12-18 in session a9043e99 ("Go, as shown"); the researcher of that session drafted the design. He decided both parts in principle the same day (go on the mutex paper, #9184): the database gives `reserve()`, and the database bound to a transaction gets a type of its own that no store takes. Each open point of the paper took the paper's recommendation. The paper, which spans `@zukhruf/sql` and this package, is [sql docs/paper/README.md](../../../sql/docs/paper/README.md).

Root ADR 0016's Consequences say that `@zukhruf/mutex` "takes a session from the database"; `PostgresDatabase` gives only its queryable. And `transaction(work)` gives its work the same class, bound to the transaction ([ADR 0003](./0003-a-transaction-gives-its-work-a-database-bound-to-it-and-a-store-joins-it-with-in.md)), so `new CheckpointStore(transaction)` and the mutex's `new PostgresStore(transaction)` compile, and the store's later statements would run in a transaction that has ended, or commit with the host's.

## Decision

1. `PostgresDatabase<Q extends PostgresQueryable = PostgresQueryable>` and `SqlServerDatabase<Q extends SqlServerQueryable = SqlServerQueryable>` are generic over the queryable that the host gives. `reserve(this: PostgresDatabase<PostgresDataSource>, options?: { signal })` gives a `PostgresConnection` of [sql ADR 0019](../../../sql/docs/adr/0019-a-data-source-lends-one-connection-with-reserve-which-the-borrower-releases-or-destroys.md); `SqlServerDatabase` gives a `SqlServerConnection` the same way. On a database over one connection (elt's load) `reserve` does not compile. `SqliteDatabase` has no `reserve`: one connection is one session.
2. `transaction(work)` gives `work` a `PostgresDatabaseTransaction`, `SqlServerDatabaseTransaction` or `SqliteDatabaseTransaction`: `engine`, `schema` and `queryable` (`connection` on SQLite), all on the transaction. It has no `transaction`, `provision` or `reserve`. The root entry exports the union `DatabaseTransaction` beside `Database`.
3. A store's constructor names the root class, as every store does today; the root's private field makes the class nominal, so a transaction's database does not compile there. No constructor changes.
4. `@zukhruf/checkpoint`'s `Write<E>` gets `Transactions[E]`, and its driver's `transaction`, `fence`, `write` and `save` take it.
5. This supersedes [ADR 0003](./0003-a-transaction-gives-its-work-a-database-bound-to-it-and-a-store-joins-it-with-in.md) point 1 where a transaction of a bound database joins the open one, and point 3 (a provision from a bound database), with [ADR 0002](./0002-a-database-provisions-each-declaration-once-at-the-first-operation-of-a-store-and-migrate-false-only-checks.md) point 4: neither has a caller. A nested unit joins with `transaction.queryable.transaction(…)` (sql ADR 0013).

## Considered Options

- **The transaction's database as a subclass of the database** (Kysely 0.29.10 `Transaction extends Kysely`, with `transaction(): never` that throws; Drizzle 0.45.4 `PgTransaction extends PgDatabase`). A store that takes the database takes the transaction too: the bug this record removes.
- **The same class, documented as a misuse.** The compiler would not catch it.
- **`reserve` on every database, refused at run time over one connection.** An illegal state the types can rule out.
- **A second root class for a database over a data source.** The host would pick the class; with the generic, the type follows from the queryable it already passes.
- **The mutex takes `database.queryable.reserve()`.** It works without a database verb, but root ADR 0016 says the store takes the session from the database, and Go (`DB.Conn`), .NET (`DbDataSource.OpenConnection`) and Kysely (`db.connection()`) lend from the root object.

## Consequences

- `PostgresStore` (#9184) takes `PostgresDatabase<PostgresDataSource>`.
- elt's databases over the load's reserved connection keep compiling as `PostgresDatabase<PostgresJsReservedQueryable>`; their checkpoint writes read `queryable` and `connection`, which the transaction's database has.
- `CheckpointStore`, `ModelCacheStore`, `Collection`, `EventDetector`, `Templates` and `DecisionService` do not change.

## Confirmation

- Probed with tsc 7.0.2 on models of these types (`~/.claude/scratch/research/sql-database-reserve-probe/types/probe.ts`): a transaction's database is refused by `CheckpointStore`, `ModelCacheStore` and `PostgresStore`; `reserve` on it and on a database over a reserved connection is refused; a database over either adapter is accepted by `CheckpointStore`.
- Prisma 7.10.1 types a transaction's client as `Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$use' | '$extends'>`, which a `PrismaClient` parameter refuses; Go's `*sql.Tx` and `*sql.DB` are separate types.
- To prove when built: a type test that `new CheckpointStore(transaction)` does not compile (#9192 Verify); database and checkpoint tests on SQLite, Postgres and SQL Server.

## Built

- `reserve` and the generic `PostgresDatabase<Q>` and `SqlServerDatabase<Q>` name only the driver-free ports of `@zukhruf/sql/postgres` and `@zukhruf/sql/sqlserver` (`PostgresDataSource`, `PostgresConnection`, `SqlServerDataSource`, `SqlServerConnection`; sql ADR 0020), so each entry type-checks with no driver installed (`src/declarations-without-drivers.test.ts`). The optional peers `mssql` and `@types/mssql` are gone.
- Each database keeps its provisions in private fields (`#provisions`, `#migrate`; on SQLite `#provisioned` and its kin), which also make the class nominal. With no bound database left to share them, the `Root` of the server engines and the `Session` classes of SQLite are gone, with the join of a transaction of a bound database and the provision of a bound one (point 5).
- `@zukhruf/checkpoint` exports `Transactions`, and `Write<E>` takes `Transactions[E]` (point 4).
- Proven by `src/reserve.test.ts` (a reserved connection keeps its TEMP or `#temp` table on real Postgres and SQL Server; an aborted signal rejects with its reason; `reserve` compiles only over a data source), `src/database-transaction.test.ts` (the work's database is no `Database` and has no `transaction`, `provision` or `reserve`), and the type tests of `CheckpointStore`, `ModelCacheStore`, `Collection` and `EventDetector`, which refuse a transaction's database.
