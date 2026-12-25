# Each engine is a private driver of the store, and the fence, the epoch and the commit order are written once

Status: Accepted 2026-12-17 (backlog #9064). Proposed earlier that day; the build keyed the drivers by the name of the engine (point 1).

Amended 2026-12-25 (#7652): the verb `claim` also gives the checkpoint of the key, and the verb `read` of point 2 is gone. The statement of a claim writes the row that `read` selected, so it returns `checkpoint_id`, `version` and `position` beside `epoch`: with `RETURNING` on SQLite and Postgres, and with `OUTPUT inserted` on SQL Server. The three columns are null when the partition has no checkpoint. A claim of a remote store waits for one reply, not two. The claim and a read of its own at the same time was refused: when the server runs the read first, the older owner can commit before the claim raises the epoch, and the new owner starts from a position before that commit ([ADR 0008](./0008-a-newer-claim-fences-an-older-one-and-a-commit-of-a-fenced-claim-throws-and-writes-nothing.md)).

Amended 2026-12-23 (elt #9700): the claim of Postgres and of SQL Server takes the shared lock of its stream first, and their `reset` takes it exclusive ([ADR 0023](./0023-a-reset-can-write-in-its-own-transaction-as-a-commit-does.md)).

Amended 2026-12-17 (#9096): `@zukhruf/sql/sqlserver` now loads mssql only at its first connection, so the SQL Server driver imports `quoteIdentifier` from it; the driver-local copy `bracketed` and its ledger row are gone.

Decision-makers: the session a9043e99, from root ADR 0016, point 4 ("The SQL that differs is in one driver for each engine inside the package, picked by the database's engine").

The three SQL stores of today hold two kinds of code in one file. Some code is a fact of the engine: the SQL text, the form of a set parameter, the lock of a row, the limit of an index key. Other code is a fact of the concept, and each file has its own copy: the check of the epoch and `CheckpointFencedError`, the order fence, `write`, changes, position, the keyset loop of a scan, and the decoding of a row with `CorruptCheckpointError`. The copy ledger lists these copies: `sha256OfJson`, `digest`, `checkpointId`, `groupId` and `streamId` (#6507), and `integer`, `text`, `json`, `value`, `named`, `toJson` and `signalOf` in all three files ([copied-code.md](../copied-code.md), #8675 to #8677).

## Decision

1. **The package has one private driver for each engine: `SqliteCheckpointDriver`, `PostgresCheckpointDriver` and `SqlServerCheckpointDriver`.** The package does not export them. The constructor of `CheckpointStore` picks one from a map keyed by the name in `database.engine`, and TypeScript checks that each engine has a driver of its own database type (database ADR 0001, point 3; TypeScript #47109).
2. **A driver has domain verbs, not a generic query port.** It has `provision`, `transaction`, `claim`, `read`, `get`, `scan`, `fence`, `write`, `save`, `list` and `reset`. Each verb takes the database (the root, or the transaction of a commit) and runs that engine's SQL on it. A verb gives an `Outcome<E, T>`: the value itself on SQLite, a promise of it on Postgres and SQL Server; `chain` runs the next step on an outcome and `promised` gives a verb of the store its promise, so the SQLite driver runs each step at once (ADR 0020) and the concept code is written once for both natures. `scan` and `list` give the first page, and each page the read of the next.
3. **The driver owns each fact of its engine:**

   | Fact                      | SQLite                                                           | Postgres                                                                          | SQL Server                                                                           |
   | ------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
   | Key of a row              | The names as text (no index limit)                               | SHA-256 of the JSON names, `bytea` (an index entry holds about 2700 bytes)        | SHA-256 of the JSON names, `binary(32)` (an index key holds 900 bytes)               |
   | Claim                     | `INSERT … ON CONFLICT DO UPDATE SET epoch = epoch + 1 RETURNING` | The same, keyed by `id`                                                           | `MERGE … WITH (HOLDLOCK) … OUTPUT inserted.epoch`                                    |
   | Set parameter of `get`    | One prepared `get` for each key                                  | `key_id = ANY($3::bytea[])`                                                       | `OPENJSON(@keys)`                                                                    |
   | Lock of the fence         | `BEGIN IMMEDIATE` of the database's transaction                  | `SELECT epoch … FOR UPDATE`                                                       | `SELECT epoch … WITH (UPDLOCK, HOLDLOCK)`                                            |
   | Save of the changes       | One statement for each row (ADR 0015, point 4)                   | Batches of 1000 rows and 4 MiB across the map states, pipelined (ADRs 0015, 0016) | Batches of 1000 rows and 4 MiB for each map state, `OPENJSON` and `MERGE` (ADR 0015) |
   | Page of `scan` and `list` | 1000 rows                                                        | 20,000 rows and 4 MiB, counted by the server (ADR 0017)                           | 20,000 rows and 4 MiB, counted with `DATALENGTH` (ADR 0017)                          |

4. **The class `CheckpointStore` owns each fact of the concept, once:** the provision before the first statement ([ADR 0021](./0021-the-store-provisions-its-two-tables-at-its-first-operation-and-keeps-their-rows.md)); the transaction of a commit and the order fence, compare the epoch, `write`, save ([ADR 0020](./0020-a-commit-runs-in-a-transaction-of-the-database-and-its-write-gets-that-transaction.md)); `CheckpointFencedError`; the keyset loop of `scan` and of `list`, which asks the driver for the page after the last key; and the decoding of each row into `StoredCheckpoint`, `StoredValue` and `CheckpointSummary`, with `CorruptCheckpointError`.
5. **`list` pages on every engine.** The drift of today ends: Postgres and SQL Server read `list` in keyset pages of the `id` hash, in the bound of ADR 0017, and SQLite keeps its pages of `(stream, partition)`. The order of `list` is not part of the contract, as the order of `entries` is not.
6. **The hash of the names is one module of the package, which the Postgres and SQL Server drivers import.** This closes #6507. The row helpers are one module, which closes #8675 to #8677.
7. **A driver imports no driver library.** It imports only the types of `@zukhruf/database/<engine>` and `@zukhruf/sql/<engine>`. `@zukhruf/sql/sqlserver` loads `mssql` when a module imports a value of it ([ADR 0013](./0013-the-package-is-in-the-base-layer.md), amendment of 2026-12-10), so the SQL Server driver cannot import `quoteIdentifier` from it (#8919). It keeps a ledgered copy, `bracketed` ([copied-code.md](../copied-code.md)), until `@zukhruf/sql` gives `quoteIdentifier` an entry that loads no driver (#9096).

## Considered Options

- **A portable base with small overrides, as Quartz.NET's `StdAdoDelegate` and its six dialect delegates (607 lines in all).** Quartz works because most of its SQL is portable. Here the key of a row, the claim, the set parameter, the lock and the save differ in each engine, so each override would be most of a verb.
- **A small generic port (`query` and `transaction`) with the SQL in the concept, as pg-boss's `IDatabase` and Better Auth's adapter.** The concept would then branch on the engine in each verb. Better Auth's Kysely adapter still branches 24 times on the engine (`kysely-adapter.ts:1065`).
- **One driver interface that a host can implement.** River marks its driver "DO NOT IMPLEMENT", so it can change without a major release. A driver of this package changes with each decision of ADRs 0015 to 0017.
- **Hash the names in SQLite too, so that the three drivers key rows the same way.** SQLite has no index limit, and the change would make the SQLite declaration new, which rebuilds the tables of every host. Not kept.

## Consequences

- The concept code is in one file, and each driver has only SQL and the engine's parameters. The contract runs once for each driver, as River's `riverdrivertest.Exercise` runs one suite against each driver.
- The SQL Server driver needs a quoting of an identifier that does not load `mssql`. `@zukhruf/model-middleware` already copies `quoteIdentifier` of `@zukhruf/sql/sqlserver` for this reason (`src/store/sqlserver-cache-table.ts`). The checkpoint driver would be a third place with the same knowledge, so the Rule of Three says extract. It is a gap of `@zukhruf/sql`: `quoteIdentifier` must be importable without `mssql` (#9096). Until then the driver keeps the third copy, recorded in the ledger.
- `src/batches.ts` and `src/pages.ts` stay, and only the drivers import them.
- The ledger of copies loses the rows of the hashes (#6507) and of the row helpers (#8675 to #8677). The Postgres and SQL Server tests of the same engine-specific facts stay copies, recorded in the ledger (#6493, #7754).

## Confirmation

- The facts of the table: `src/sqlite/sqlite-checkpoint-store.ts` (claim at line 62, commit at 151, list at 205), `src/postgres/postgres-checkpoint-store.ts` (claim at 84, `get` at 123, scan at 133, commit at 175, list at 255), `src/sqlserver/sqlserver-checkpoint-store.ts` (claim at 80, commit at 174, list at 235), at zukhruf 73f2e6e4.
- River v0.51.2 `riverdriver/river_driver_interface.go:52` and `:53`; Quartz.NET v4.10.0 `StdAdoDelegate.cs:42` and `SqlServerDelegate.cs:49`; Temporal v1.32.3 `sqlplugin/interfaces.go:33` (report `store-api-concept-over-engine-leaders.md`).
- `src/checkpoints.ts` holds the concept, `src/drivers/` the three drivers, `src/rows.ts` the decoding and `src/drivers/key-hashes.ts` the hashes. The contract runs on each engine; the SQLite case "the host drops a table while the list of a consumer group is paused" reads 2500 partitions in pages.
