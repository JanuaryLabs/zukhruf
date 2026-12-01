# The SQL Server embedding retriever holds a vector search, exact or approximate

Status: Accepted 2026-12-01 (backlog #5475).

Decision-makers: Ezz, on two splits that the evidence did not decide: the support of both searches ("why don't we support both") and the shape of the choice ("I don't like the string design. not composable. find my coding taste and my rules and principles and design accordingly", then "Go" on the classes below); the zukhruf session evals-muc-categories-assertions, from the probes and the sources below.

SQL Server has two vector searches. `VECTOR_DISTANCE` is exact: it compares the query with every vector and uses no index. `VECTOR_SEARCH` is approximate: it walks a DiskANN vector index. [ADR 0003](./0003-an-embedding-retriever-runs-the-vector-search-in-the-sql-of-its-engine-one-query-or-a-batch.md) took the exact search only, as `SqlServerEmbeddingRetriever { store, vectors, model }`, because the DiskANN index of SQL Server 2025 failed the passage contract. A host with many vectors on Azure SQL, such as datahub, then had no approximate search through this package.

The two searches differ in their SQL, not only in an index. On Postgres the same `ORDER BY … LIMIT` reads an HNSW index when one exists, and the planner picks; on SQL Server the query must name `VECTOR_SEARCH` to use the index. So the choice belongs to the SQL Server retriever, and a choice that changes the SQL is behaviour, not a flag.

## Decision

- `SqlServerPassageVectors({ store, table })` is the passage vectors of a contract: the relation of `id, vector, model` in the schema of the store. Two searches over one `SqlServerPassageVectors` read the same relation.
- `SqlServerVectorSearch<M>` is a Strategy (GoF) with `storedIdentities(signal)` and `search(vectors, identity, options)`, the two steps that `IdentityCheckedSearch` asks of an engine ([ADR 0010](./0010-an-embedding-retriever-refuses-a-query-model-whose-identity-differs-from-the-stored-vectors.md)).
- `SqlServerEmbeddingRetriever({ model, search, scoreThreshold? })` holds one search and keeps what every search shares: the embedding of the query, the identity check and the score threshold ([ADR 0019](./0019-a-score-threshold-belongs-to-the-embedding-retriever-or-to-rerank-where-the-scale-of-the-score-is-known.md)).
- `ExactSearch(vectors)` is the search of ADR 0003, unchanged: `VECTOR_DISTANCE` over every vector of the identity, one statement for a batch.
- `ApproximateSearch` comes next: `SELECT TOP (@k) WITH APPROXIMATE` over `VECTOR_SEARCH` on a DiskANN index of version 3, with the model identity and the filter in the `WHERE`, so that SQL Server filters while it searches and `topK` is met. Its relation and its batch form follow a probe on Azure SQL Database. On SQL Server 2025 the engine refuses its SQL (error 102), and the search rejects with an error that names the cause; it does not check the edition first.

The store stays the root of the composition ([ADR 0001](./0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md), amendment of 2026-11-24): the passage vectors take the store, and the search takes the passage vectors.

## Considered Options

- **A `search: 'exact' | 'approximate'` option on the retriever.** Rejected by Ezz. A string carries no behaviour, so each new search is an edit inside the retriever, and two retrievers cannot share one description of the vectors.
- **Choose by the index that exists, as on Postgres.** Rejected: on SQL Server the two searches are different SQL, and the earlier index version of SQL Server 2025 refuses the approximate SQL, so the choice would change the result and the engines that work without the caller seeing it.
- **Support the earlier index version of SQL Server 2025.** Rejected: it is a preview, Microsoft deprecates it, the table refuses inserts, updates and deletes (42231), the key must be one INT (42217), the filter runs after the search, so fewer than `topK` rows return, and `VECTOR_SEARCH` inside a view or an inline function ends the session with an access violation. Microsoft.Extensions.VectorData refuses its DiskANN index kind on SQL Server for the same engine ("not supported on SQL Server. Use a Flat index kind with VECTOR_DISTANCE instead", CommunityToolkit/AI `MEVD/src/SqlServer/SqlServerCollection.cs`, `EnsureAzureSqlForDiskAnnAsync`).

## Consequences

- A breaking change: `{ store, vectors, model }` becomes `{ model, search }`, with no alias. elt's Vectorizer README and recipe move with the next elt change (elt #6866).
- The exact search works on every engine with the `VECTOR` type. The approximate search works only where SQL Server builds a vector index of version 3: Azure SQL Database, SQL database in Microsoft Fabric and Azure SQL Managed Instance on the Always-up-to-date policy. SQL Server 2025 gets it when Microsoft ships that version there.
- The tests of `ApproximateSearch` need Azure SQL Database, which no container gives, so they run by hand in their own target and never on CI (Ezz, 2026-12-01: "I wouldn't want to run this test in GitHub actions").

## Confirmation

- The probes of SQL Server 2025 RTM-CU11 17.0.5065.9 on native amd64 (2026-12-01, backlog #5475): `VECTOR_SEARCH` in a view or an inline function crashed the session 3 times of 3 with `c0000005 EXCEPTION_ACCESS_VIOLATION`, also under `SHOWPLAN_XML`, so while it compiles; a stored procedure and a plain batch work; 42217, 42231 and 42227 as above; a filter of 50 matching rows gave 1 of `TOP_N = 5`.
- Microsoft Learn, CREATE VECTOR INDEX (2026-09-15): the latest version gives inserts, updates and deletes, filters during the search and lets the optimizer choose the index or a kNN scan; it is GA on the Azure engines and a preview on SQL Server 2025.
- datahub's production search on Azure SQL runs elt's `marts.<name>_nearest`, an inline function with `SELECT TOP (@k) WITH APPROXIMATE` (2026-12-01, datahub #5893): 7,779 vectors, k 10, median 4.0 ms, recall@10 1.000 against the exact search.
- `ExactSearch` keeps the SQL of ADR 0003: the tests of `sqlserver-embedding-retriever.test.ts` pass with only their constructor calls changed.
