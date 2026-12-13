# An embedding retriever runs the vector search in the SQL of its engine, one query or a batch

Superseded in part on 2026-12-13 (#8117) for the vector search on SQLite. `SqliteEmbeddingRetriever` takes `{ model, search }` in place of `{ store, vectors, model }`, and holds a vector search the host picks over `SqlitePassageVectors({ store, table })`: `SqliteExactSearch` is the SQL search below, in the form of 7273c5c4, and `MemoryExactSearch` reads the vectors once into memory and compares them in JavaScript, with the same scores as `install()`, so the package now keeps an in-memory scan, which the first considered option below rejected ([ADR 0032](./0032-the-sqlite-embedding-retriever-holds-a-vector-search-in-sql-or-in-memory.md)). The rest of the decision below stays true.

Superseded in part on 2026-11-25 (#5582) for what `retrieveMany` gives: one `RetrievalResult` for each query, in the order of the queries ([ADR 0014](./0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)).

Superseded in part on 2026-11-25 (#5579, #5580) for what an embedding retriever embeds. It embeds the `customEmbeddings` of a query bundle, or its `query`, and searches with the mean of the vectors; `retrieveMany` takes `QueryType` values and embeds the texts of every query in one `embedMany` call ([ADR 0013](./0013-a-query-is-a-string-or-a-query-bundle-with-a-text-for-each-kind-of-search.md)). The rest of the decision below stays true.

Superseded in part on 2026-12-01 (#5475) for the vector search on SQL Server. `SqlServerEmbeddingRetriever` takes `{ model, search }` and holds a vector search: `ExactSearch` over `SqlServerPassageVectors` is the exact search below, and an approximate search over a DiskANN index of version 3 joins it ([ADR 0026](./0026-the-sql-server-embedding-retriever-holds-a-vector-search-exact-or-approximate.md)).

Superseded in part on 2026-12-13 (#8087) for the SQLite form of the statement, as the amendment of 2026-11-23 below allows (a measurement may change the form, not the result). `retrieve` and `retrieveMany` run one statement: a `UNION ALL` of one subquery for each query vector, each `ORDER BY distance, id LIMIT topK` over the passage vectors joined to their passages, and the vector read for the kept rows only. Ties still go to the smaller passage id. On agent-backlog's index of 6,987 vectors the same ranked lists come in 53.2 ms a query instead of 115.7 (`packages/retrieval/bench/vector-search-speed`, commit 7273c5c4).

Superseded in part on 2026-12-02 (#5789 S3) for the vector search on Postgres. `PgvectorEmbeddingRetriever` takes `{ model, search }` in place of `{ store, vectors, model }`, and holds a vector search the host picks: `PgvectorExactSearch` (exact beside an HNSW index) or `HnswSearch`, over `PostgresPassageVectors({ store, table })` ([ADR 0026](./0026-the-sql-server-embedding-retriever-holds-a-vector-search-exact-or-approximate.md), [ADR 0028](./0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)). The rest of the decision below stays true.

Status: accepted by Ezz on 2026-11-23 ("The engine's SQL"; for the batch: "Yes, part of search").

Today exact vector search runs in three ways: `VectorSearch` of `@zukhruf/embeddings` scans in JavaScript, deepagents queries a `vec0` table, and elt's SQL Server destination gives `marts.<name>_nearest(@query, @k)` over `VECTOR_SEARCH` (ADR 0014 of elt-sqlserver, `packages/destinations/sqlserver/docs/adr/0014-each-vector-index-has-a-search-function-in-marts.md` in the elt repository, #5125). Each engine has its own vector SQL: `vec_distance_cosine` in SQLite (sqlite-vec, or `install()` of `@zukhruf/vectors`, its ADR 0005), `<=>` in pgvector ([pgvector README](https://github.com/pgvector/pgvector/blob/master/README.md)), `VECTOR_DISTANCE` and `VECTOR_SEARCH` in SQL Server. Alex Garcia's hybrid recipe runs vector and keyword search as SQL in one SQLite query ([sqlite-vec hybrid search](https://alexgarcia.xyz/blog/2024/sqlite-vec-hybrid-search/index.html)). Haystack ships one embedding retriever for each document store ([retrievers](https://docs.haystack.deepset.ai/docs/retrievers)).

## Decision

- Each engine has its own embedding retriever, in its own subpath: `SqliteEmbeddingRetriever` (`/sqlite`), `PgvectorEmbeddingRetriever` (`/postgres`), `SqlServerEmbeddingRetriever` (`/sqlserver`).
- The retriever embeds the query with its AI SDK model and sends one SQL query to the engine. The engine ranks the passages; the package keeps no vector scan in memory. `VectorSearch` of `@zukhruf/embeddings` goes (#5416).
  - SQLite: `vec_distance_cosine` over the passage vectors, from sqlite-vec or from `install()` of `@zukhruf/vectors`. The host loads one of them; the SQL is the same.
  - Postgres: the pgvector `<=>` operator.
  - SQL Server: `VECTOR_DISTANCE`, or elt's `marts.<name>_nearest` over `VECTOR_SEARCH` when the vectors have a DiskANN index.
- Batch search is part of vector search. Each embedding retriever implements `BatchRetriever`: it has `retrieveMany(queries, options)` beside `retrieve`, and gives one result list for each query, in the order of the queries. It embeds the queries in one `embedMany` call and runs one SQL query: `CROSS JOIN LATERAL` on Postgres, `CROSS APPLY` over `VECTOR_SEARCH` on SQL Server (to be probed), and on SQLite the form that the cost probe of #5422 picks.
- The score is the cosine similarity, `1 - distance` ([ADR 0005](./0005-a-score-is-higher-for-a-better-passage.md)).

## Considered Options

- **One in-memory scan class over vectors that any store gives.** It lost: Ezz chose "The engine's SQL". A scan reads every vector into the process; the engine can use its index and its filter.
- **Batch search as a loop of `retrieve` calls in the host.** It lost: Ezz ruled "Yes, part of search". A loop makes one model call and one SQL query for each query.

## Consequences

- The filter of a call becomes a SQL `WHERE` in the same query ([ADR 0009](./0009-a-filter-has-the-shape-of-haystacks-filters.md)). pgvector filters after the approximate index scan, so a filtered call can give fewer than `topK` rows ([pgvector README](https://github.com/pgvector/pgvector/blob/master/README.md)).
- The SQLite form of the batch waits on the cost probe (#5422); the SQL Server form waits on a probe of `CROSS APPLY` over `VECTOR_SEARCH`.

## Amendment 2026-11-23

Accepted by Ezz on 2026-11-23 ("They stand"). On SQLite, `retrieve` and `retrieveMany` run the same single statement: a `VALUES` table of the query vectors, `CROSS JOIN` the passage vectors, and `ROW_NUMBER() OVER (PARTITION BY query ORDER BY distance, id)` cut at `topK`. A tie of distance goes to the smaller passage id, as `VectorSearch` of `@zukhruf/embeddings` orders its ties, so a result is the same on every run. The measurement of #5422 may change this form; it does not change the result.

## Amendment 2026-11-23: the batch on Postgres

Accepted by Ezz on 2026-11-23 ("They stand"). On Postgres, `retrieve` and `retrieveMany` run one statement: a `VALUES` table of the query vectors `CROSS JOIN LATERAL` an ordered, limited scan of the passage vectors of the identity of the query, `ORDER BY "vector" <=> query, id LIMIT topK`. The ids order in bytes (`COLLATE "C"`), and the stored identities too, so a tie and `ModelMismatchError.stored` are the same as on SQLite whatever the collation of the database is. None of the leaders has a batch search on Postgres: Haystack, LlamaIndex and LangChain send one query for each search.

## Amendment 2026-11-24: an embedding retriever takes its store

Accepted by Ezz on 2026-11-24 ("Store as composition root (Recommended)"). An embedding retriever takes `{ store, vectors, model }`: the passage store of its engine gives the connection and the passages, and `vectors` names the passage vectors, which the schema of a Postgres store qualifies too ([ADR 0001](./0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md), the amendment of 2026-11-24). `SqliteEmbeddingRetriever { store: SqlitePassageStore, vectors, model }`, `PgvectorEmbeddingRetriever { store: PostgresPassageStore, vectors, model }`, and `SqlServerEmbeddingRetriever { store: SqlServerPassageStore, vectors, model }` when S7 builds it.

## Amendment 2026-11-24: the vector search on SQL Server

The exact search is accepted by Ezz on 2026-11-24 ("Exact now, approximate later (Recommended)", backlog #5399), after the probes of SQL Server 2025 RTM-CU11 (`~/.claude/plans/s7-sqlserver-retrievers.md`, "Probe results 2026-11-24"). The batch form is accepted by Ezz on 2026-11-24 ("They stand").

- **Accepted.** `SqlServerEmbeddingRetriever { store, vectors, model }` ranks with `VECTOR_DISTANCE('cosine', …)`, which is exact and uses no vector index, for `retrieve` and `retrieveMany`, as LangChain's SQL Server store does and as Microsoft.Extensions.VectorData does without a DiskANN index. The approximate `VECTOR_SEARCH` path and elt's `marts.<name>_nearest` wait: on SQL Server 2025 `VECTOR_SEARCH` is a preview that needs `PREVIEW_FEATURES`, `TOP … WITH APPROXIMATE` does not parse (102), its index needs a single 4-byte INT key (42217) and makes the table refuse DML (42231), it filters after the search, so a filtered call gives fewer than `topK` passages, and inside a view or an inline function it killed the session with an access violation. `_nearest` takes no model identity and no filter, so it cannot search one identity of [ADR 0010](./0010-an-embedding-retriever-refuses-a-query-model-whose-identity-differs-from-the-stored-vectors.md). The decision of 2026-11-23 that names `marts.<name>_nearest` thus waits for an engine and an elt contract (#5401) that give a search with the identity and the filter.
- **Accepted by Ezz on 2026-11-24 ("They stand").** `retrieve` and `retrieveMany` run one statement: the query vectors are one JSON parameter that `OPENJSON` reads, each cast to `VECTOR(n)`, and each query runs `CROSS APPLY (SELECT TOP (@k) … ORDER BY distance, id)`, the form of `CROSS JOIN LATERAL` on Postgres. One parameter keeps a batch of any size under the 2,100 parameters of a statement (8003). `n` is the dimensions of the identity, written into the text by `sqlType` of `@zukhruf/vectors/sqlserver`, because a `CAST` target cannot be a parameter. The search skips a NULL vector, `v.vector IS NOT NULL`: T-SQL sorts NULL first, so a NULL distance would take a seat of `TOP`. A tie of distance goes to the smaller id in binary order ([ADR 0001](./0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md), the amendment of 2026-11-24 on SQL Server).
- A vector column of SQL Server has its dimensions in its type, `VECTOR(n)`, so one table holds the vectors of one number of dimensions. A refresh to another number of dimensions writes another table or column; a refresh to another model of the same dimensions shares the table, and the search reads only the rows of its identity.
