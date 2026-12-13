# Code copied in this package

The Rule of Three counts places, not packages. Code that a second place needs is copied, and it is extracted only when a third place needs it. While copies exist, a fix in one copy goes into each copy, and the commit names each file.

## Test helpers in two places

**`model`, the mock embedding model that gives the vector the test names for each text.**

- Places: `src/sqlite.test.ts` and `src/sqlserver.test.ts`.
- Same: the code. A text that the test names no vector for throws.
- Not counted: `model` in `src/embedding.test.ts` also takes a provider and a model id, and reports a usage; `reranker` in `src/reranking.test.ts` is a reranking model, and `model` in `src/coalescing-decision-model.test.ts` is a decision model.

**The test "the store gets the abort signal of the call on its get and its set": a store that records the signal of each get and set over a `MemoryModelCacheStore`.**

- Places: `src/language-model.test.ts` and `src/reranking.test.ts`; `src/embedding.test.ts` holds the same store inline in its middleware call.
- Same: the recording store and the assertion. Each file wraps its own kind of model, because each middleware passes the signal on its own.

**The test that a store rejects a get or a set with an aborted signal with its reason and keeps nothing.**

- Places: `src/store.test.ts` (`MemoryModelCacheStore`) and `src/sqlite.test.ts` (`SqliteModelCacheStore`).
- Same: the act and the assertions. The SQLite copy first applies the declaration of its table.
- Not counted: `src/sqlserver.test.ts` gives the signal to a driver port and checks that the query gets it, as a SQL Server store hands the signal to its driver.
