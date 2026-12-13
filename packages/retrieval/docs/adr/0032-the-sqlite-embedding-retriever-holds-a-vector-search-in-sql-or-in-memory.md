# The SQLite embedding retriever holds a vector search, in SQL or in memory

Status: Accepted 2026-12-13 (backlog #8117).

Decision-makers: Ezz, on one split that the evidence did not decide: whether the in-memory scan joins the package and in which shape (#8087, the dialog after round 2 of the speed experiment: "Yes, as a strategy (Recommended)"); the zukhruf session of #8117, from the measurements and the sources below.

[ADR 0003](./0003-an-embedding-retriever-runs-the-vector-search-in-the-sql-of-its-engine-one-query-or-a-batch.md) put the vector search of each engine in its SQL, and the in-memory scan lost there: "A scan reads every vector into the process; the engine can use its index and its filter." On SQLite there is no vector index: `vec_distance_cosine` is an exact scan too, called once for each row. When the host registers it with `install()` of `@zukhruf/vectors/sqlite`, a JavaScript function, SQLite calls JavaScript once for each row and gives it two BLOBs.

Round 2 of the speed experiment measured the scan (`packages/retrieval/bench/vector-search-speed`, README "Round 2 findings", a8bba358). On agent-backlog's index of 6,987 vectors of 1,024 values, the vectors read once into one `Float32Array` and scanned in JavaScript with the cosine of `install()` took 4.19 ms a query, against 37.3 ms for the SQL function once a row, with identical ranks, for a load of 18.3 ms once for each connection.

SQL Server and Postgres already hold a vector search as a Strategy, because their searches are different SQL ([ADR 0026](./0026-the-sql-server-embedding-retriever-holds-a-vector-search-exact-or-approximate.md) and its status paragraph for Postgres). The two SQLite searches differ in where they compare, not in what they give, and the choice is the host's: memory for speed, SQL for a process that keeps no vectors.

## Decision

- `SqlitePassageVectors({ store, table })` is the passage vectors of a contract in the database of the store. Two searches over one `SqlitePassageVectors` read the same table.
- `SqliteVectorSearch<M, G>` is a Strategy (GoF) with `storedIdentities(signal)` and `search(vectors, identity, options, grouping)`, the steps that `IdentityCheckedSearch` asks of an engine ([ADR 0010](./0010-an-embedding-retriever-refuses-a-query-model-whose-identity-differs-from-the-stored-vectors.md)), the shape of `SqlServerVectorSearch` and `PostgresVectorSearch`.
- `SqliteEmbeddingRetriever({ model, search, scoreThreshold?, grouping? })` holds one search, in place of `{ store, vectors, model }`, with no alias.
- `SqliteExactSearch(vectors)` is the search of ADR 0003 in the form of 7273c5c4, moved out with its SQL text unchanged: one `UNION ALL` of an `ORDER BY distance, id LIMIT topK` subquery for each query vector, and under a grouping one statement over every hit ([ADR 0028](./0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)). It needs `vec_distance_cosine`: `install()` or sqlite-vec.
- `MemoryExactSearch(vectors)` compares in JavaScript and needs no SQL function:
  - On the first search of a model identity it reads every vector of that identity whose passage exists (`JOIN` the passages, as the SQL search joins them), in the order of the ids, into one `Float32Array`, and an index from id to row. Memory: rows x dimensions x 4 bytes.
  - It computes the cosine distance as `install()` does: float64 sums of the products of the float32 values, in the order of the values, then `1 - dot / (sqrt(squares) * sqrt(querySquares))`, and the score `1 - distance`. So each score is the number that `SqliteExactSearch` over `install()` gives, to the last bit, and a tie of distance goes to the smaller id (the earlier row).
  - A filter runs in SQL: the passage vectors of the identity `JOIN` the passages `WHERE` the filter give the ids that the scan compares.
  - A grouping runs in SQL: every compared passage of every query and its score go to SQLite as one JSON array, which `json_each` reads as the hits of the grouping statement of `SqliteExactSearch`, so the grouping stays exact. JSON keeps each float64 score: JavaScript writes the shortest text that reads back as the same number, and SQLite 3.53.3 read 300,000 such scores back unchanged (the probe below).
  - Before each search it reads `PRAGMA data_version` and `total_changes()` of the connection, and it reads the vectors again when either changed. SQLite's [`data_version`](https://www.sqlite.org/pragma.html#pragma_data_version) changes when another connection commits, and "is unchanged for changes committed on the same database connection"; [`total_changes()`](https://www.sqlite.org/lang_corefunc.html#total_changes) counts the changes of the connection. The read costs 0.002 ms on the index.

## Considered Options

- **A `scan: 'sql' | 'memory'` option on the retriever.** Rejected for the reason of ADR 0026: a string carries no behaviour, so each new search is an edit inside the retriever.
- **Keep the SQL search only, and load sqlite-vec.** The fastest exact sqlite-vec build of round 2, AVX2 with `vec_distance_L2`, took 5.18 ms on the index, slower than the scan, and needs a native build for each platform; L2 ranks as cosine only for vectors of length 1. The npm build's cosine took 8.03 ms.
- **The vec0 tables of sqlite-vec with bit vectors and a rescore.** 1.6 to 2.4 ms at recall@100 0.887 on the index: not exact.
- **Group in JavaScript.** Rejected: it would be a second implementation of every grouping of ADR 0028, which the grouping SQL of SQLite already runs exactly.
- **A cache key of `data_version` alone.** Rejected: it misses the writes of the connection of the search. The test of a write on the same connection fails with that key, and the test of a commit of another connection fails with `total_changes()` alone.
- **The lengths of the stored vectors computed once at load (`js-cosine-norms`).** Not faster in round 2 (4.27 ms against 4.19 on the index).

## Consequences

- A breaking change: `SqliteEmbeddingRetriever { store, vectors, model }` becomes `{ model, search }`. Every host moves in the same change set: the agent-backlog CLI and the systems of retrieval-eval (#8117).
- `MemoryExactSearch` keeps rows x dimensions x 4 bytes for each model identity that it searched, 28.6 MB on agent-backlog's index, until the search object goes.
- `data_version` is that of the main database. A commit of another connection to an attached database does not reach the key, so the passage vectors stay in the main database when another connection writes them.
- `MemoryExactSearch` gives the scores of `install()`. Over sqlite-vec, which computes in float32, the scores of `SqliteExactSearch` can differ from them in their last digits.
- A zero vector has no cosine. SQLite gives NULL for its distance, and `SqliteExactSearch` ranks it first and scores it 1 in a plain search, and scores it 0 and ranks it last under a grouping; `MemoryExactSearch` gives the same, so the two stay equal (a probe of 3 vectors, one of them zero, 2026-12-13). This is a fault of the SQL search, which this decision keeps as it is.

## Confirmation

- `src/sqlite/sqlite-embedding-retriever.test.ts` runs every test of the retriever once for each search, through `suite.each` of `@zukhruf/parameterized-test`: ranks and scores, a tie to the smaller id, a `topK` above the row count, the filter before the cut, a vector without its passage, several query vectors, `FieldCollapse` heads and `InnerHits`, a model of another identity, and two new tests: a search reads the vectors that its own connection wrote, updated or deleted, and the vectors that another connection committed. With the reload turned off, both new tests fail for `MemoryExactSearch`; with a key of `data_version` alone the first fails, and with `total_changes()` alone the second.
- The same file compares the two searches on 240 vectors of 8 values whose cosines float32 does not hold exactly: plain, filtered and under `InnerHits` over a `FieldCollapse`, with the vectors, `deepEqual`. A cosine that multiplies the two sums of squares before the square root, one rounding different, fails it.
- The probe of JSON (Node.js v26.14.0, SQLite 3.53.3): 300,000 random float64 values through `JSON.stringify` and `json_each(?) ->> 0` came back equal, 0 of 300,000 changed.
- On agent-backlog's real index (`h1%3ABcVp7…item.unicode61.sqlite` of 6,987 vectors and `…w1024o128.unicode61.sqlite` of 8,747 passages of 6,987 sources, 1,024 values, read-only, the large PRAGMAs of the experiment), 20 stored vectors as queries, `topK` 100, through `SqliteEmbeddingRetriever`, the sha256 of the ranked (id, score) lists of `SqliteExactSearch` over `install()` and of `MemoryExactSearch` are equal:

  | Case                                    | sha256 of both      | ms a query, SQL | ms a query, memory |
  | --------------------------------------- | ------------------- | --------------- | ------------------ |
  | No filter                               | `e9d6d2933bcade06…` | 44.52           | 7.65               |
  | Filter `end > 1000`                     | `1fdc7b8c715dd017…` | 36.89           | 12.78              |
  | `FieldCollapse` on `source` (w1024o128) | `f930d4650b837493…` | 119.69          | 71.29              |
  | `InnerHits` of 3 over it (w1024o128)    | `a7f01ef04a979f9a…` | 150.62          | 100.94             |

  The medians are of 5 x 20 calls of `retrieve`, after one pass that for `MemoryExactSearch` holds the load. A call through the retriever also reads the stored identities (1.69 ms on the index) and the passages, so a plain query takes 7.65 ms where round 2's bare scan took 4.19.
