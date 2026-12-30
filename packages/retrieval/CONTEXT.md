# Retrieval

The query side of retrieval-augmented generation: a query goes in, and the best passages of a passage contract or of another source come out, best first. The package never cuts or embeds documents; elt writes the passages and their indexes. The words below have one meaning each in its documents.

## Language

### Passages

**Passage**:
One part of a document that a search gives back, from any retriever: `Passage<M> = { id, text, source, metadata }`, where `source` is the key of its document, and `M` is the type of the metadata, the host's own fields (LangChain.js `Document<Metadata>`). Every passage names its document, as LlamaIndex's `BaseNode` does with the source node that `ref_doc_id` reads: a live source, such as a web search, gives the id it names the document by, such as a page id or a URL. The term is the one of information retrieval for a part of a document ([ADR 0012](./docs/adr/0012-the-package-is-zukhruf-retrieval-and-its-port-is-retriever-with-retrieve-after-go.md), [ADR 0015](./docs/adr/0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md), [ADR 0031](./docs/adr/0031-every-passage-carries-the-document-it-comes-from-as-its-source.md)).
_Avoid_: Document (the whole source row), Node (LlamaIndex), Record (.NET), Chunk (the output of a cut, on the ingestion side), Hit

**Stored passage**:
A passage of the passage contract: `StoredPassage<M> = Passage<M> & { seq, start, end }`. The engine retrievers and the passage stores give it; a live source, such as a web search, gives a passage without them. `start` and `end` are offsets in code points in the text of the source, and `end` is exclusive, as elt's Chunking counts them (elt `packages/chunking/docs/adr/0006-each-chunk-gives-its-offsets-and-its-count-of-tokens.md`). LlamaIndex puts the offsets on `TextNode`, not on every node ([ADR 0015](./docs/adr/0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md)).
_Avoid_: Row, contract passage, chunk

**Source**:
The key of the document that a passage comes from: the row or file of a stored passage, or the page id or URL of a live source's document. Two passages with the same source are parts of one document. LlamaIndex keeps it as `relationships[SOURCE]`, Haystack as `meta.source_id`, pgai as the foreign key of the chunk.
_Avoid_: Parent, document id, origin

**Passage contract**:
The tables that elt writes and that the engine retrievers read: the passages (`id, source, seq, start, end, text` and the metadata columns of the source row; on SQLite also an integer `rowid`, which the keyword index joins on), the passage vectors (`id, vector, model`) and a keyword index over the same passages ([ADR 0001](./docs/adr/0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md)).
_Avoid_: Schema, store, collection, index (for the whole contract)

**Passage store**:
The root of the composition of an engine: it holds the connection, the passages relation and, on Postgres and SQL Server, the schema of the contract, each in one place. The passage vectors and the keyword index of each engine and `ContextWindow` take the store and add only their own part: the table of the vectors, or the table or column of the keyword index; a retriever over a passage vectors or a keyword index reaches the store through it. It reads stored passages by id and the neighbours of a passage in its source. A store of a host lists in `unavailable` the errors that mean that it did not answer ([ADR 0037](./docs/adr/0037-a-retriever-declares-the-error-classes-that-mean-its-source-did-not-answer.md)). Haystack's retrievers take a `document_store` the same way ([ADR 0001](./docs/adr/0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md)). Its `metadata` reads the metadata `M` of each passage from the other columns of its row, so the store and every retriever over it give `StoredPassage<M>` ([ADR 0015](./docs/adr/0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md)).
_Avoid_: Document store, repository

**Model identity**:
The provider, the model id and the dimensions of the AI SDK embedding model that made a vector, as elt's Embedding rule stores it: `openai/text-embedding-3-small (1536 dimensions)` (elt `packages/embedding/README.md`). The passage vectors keep it, and an embedding retriever compares it with its query model: the provider and the model id (`ModelName`, a part of the identity) before the model call (`ModelMismatchError`), the dimensions after it (`DimensionMismatchError` of `@zukhruf/vectors`) ([ADR 0010](./docs/adr/0010-an-embedding-retriever-refuses-a-query-model-whose-identity-differs-from-the-stored-vectors.md)).
_Avoid_: Dimension (alone: two models can have the same dimension)

**Model name**:
The provider and the model id of an embedding model, `ModelName`: the part of a model identity that is known before the model call, so `ModelMismatchError` compares and gives it. It is not the whole identity, since a model can give vectors of more than one length.
_Avoid_: Model id (alone: two providers can give one id)

### Searches

**Query**:
What a caller searches with: a string, or a query bundle. A string is a query bundle with only `query` (LlamaIndex `QueryType = string | QueryBundle`). The `query` of a bundle is the information need: the reranker and the language models read it, and so does every search that has no text of its own ([ADR 0013](./docs/adr/0013-a-query-is-a-string-or-a-query-bundle-with-a-text-for-each-kind-of-search.md)).
_Avoid_: Question, prompt, search term

**Query bundle**:
One search request with a text for each kind of search that needs other words: `{ query, keywords?, customEmbeddings? }`, after LlamaIndex's `QueryBundle`. A host adapter adds its own fields in its own bundle type, `QueryBundle & { readonly jql: string }`, and then takes no string.
_Avoid_: Query object, request, search input

**Keywords**:
The `keywords` of a query bundle: the list of whole keywords that a keyword retriever matches in place of the words of `query` (.NET `HybridSearchAsync(searchValue, keywords)`). Each keyword is one phrase in the syntax of the engine, so `'heart failure'` matches those words side by side and in order. It is never empty.
_Avoid_: Terms, keyword text, search string

**Custom embeddings**:
The `customEmbeddings` of a query bundle: the texts that an embedding retriever embeds in place of `query`. It searches with the mean of their vectors. `HydeRetriever` writes its passage here (LlamaIndex.TS `customEmbeddings`). It is never empty.
_Avoid_: Embedding text, embedding strs, vector query

**Retriever**:
The port of the package: an object with `retrieve(query, options)` that gives a retrieval result. Any source can implement it (Eino `Retriever.Retrieve`, Genkit `Retriever`). `Retriever<Q, P, I>` takes the query type `Q`, gives the passage type `P` and gives items of the kind `I`: an engine gives scored stored passages, a live source of order only ranked passages ([ADR 0015](./docs/adr/0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md), [ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)). A scored retriever is a ranked one; a ranked retriever is not a scored one.
_Avoid_: Searcher, text search, index, store

**Retrieval result**:
What a retrieve call gives: `{ passages, failures }`, the ranked or scored passages, best first, and the failures. Every retriever gives it, as every Elasticsearch response has `_shards` and every bleve `SearchResult` has `Status` ([ADR 0014](./docs/adr/0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)).
_Avoid_: Response, search result, hits

**Failures**:
The `failures` of a retrieval result: each child of a composite that was unavailable, by its name, with its error. A failure inside a nested fusion is named by its path, `outer:inner`, as Elasticsearch writes `cluster:index`, so a name holds no `:`. It is empty when nothing failed (Elasticsearch `_shards.failures`, bleve `Status.Errors`).
_Avoid_: Errors, partial, skipped

**Unavailable retriever**:
A retriever that could not answer and that a search can go on without: it threw an error of a class that it lists in `unavailable`, as Elasticsearch's `skip_unavailable` skips a cluster ([ADR 0037](./docs/adr/0037-a-retriever-declares-the-error-classes-that-mean-its-source-did-not-answer.md)). A host lists its own classes, also on a postprocessor and a passage store of its own, and a retriever that calls a model lists `ModelUnavailableError` ([ADR 0036](./docs/adr/0036-a-failed-model-call-makes-the-retriever-that-made-it-unavailable.md)). Every other error is a bug: it aborts the signal of every sibling, with the error as the reason, and rejects the call. `NoRetrieverAnsweredError` is a fusion none of whose children answered ([ADR 0014](./docs/adr/0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)).
_Avoid_: Down source, failed source, source error

**Engine retriever**:
A retriever of this package that reads the passage contract with the SQL of one engine: SQLite, Postgres or SQL Server.
_Avoid_: Store retriever, backend

**Embedding retriever**:
An engine retriever that embeds the query and ranks the passages by the cosine similarity of their vectors, in the SQL of the engine. Haystack uses the same name (`PgvectorEmbeddingRetriever`).
_Avoid_: Vector search (the engine's search that an embedding retriever runs, ADR 0003), semantic search, dense retriever

**Vector search**:
The engine's search that an embedding retriever runs: the passages whose vectors are nearest to the query vectors. On SQL Server and Postgres it is a strategy that the retriever holds, because the exact search and the approximate search over an index are different SQL: on SQL Server `SqlServerVectorSearch`, with `ExactSearch` (`VECTOR_DISTANCE`) and `ApproximateSearch` (`VECTOR_SEARCH` over a DiskANN index of version 3) ([ADR 0026](./docs/adr/0026-the-sql-server-embedding-retriever-holds-a-vector-search-exact-or-approximate.md)); on Postgres `PostgresVectorSearch`, with `PgvectorExactSearch` (every vector, also beside an HNSW index) and `HnswSearch` (the walk of an HNSW index) ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)). On SQLite `SqliteVectorSearch`, with `SqliteExactSearch` (`vec_distance_cosine` in SQL) and `MemoryExactSearch` (the vectors read once into memory and compared in JavaScript, with the same scores), both exact ([ADR 0032](./docs/adr/0032-the-sqlite-embedding-retriever-holds-a-vector-search-in-sql-or-in-memory.md)).
_Avoid_: Search mode, index kind (Microsoft.Extensions.VectorData's name for the index, not the search)

**Passage vectors**:
The relation of the passage contract that holds `id, vector, model`, one row for each passage and model identity. On SQL Server `SqlServerPassageVectors({ store, table })`, on Postgres `PostgresPassageVectors({ store, table })` and on SQLite `SqlitePassageVectors({ store, table })` name it once, and each vector search over it takes it.
_Avoid_: Embeddings table, vector store

**Keyword retriever**:
An engine retriever that ranks the passages by the keyword index: Lucene's BM25 on SQLite, through the native FTS5 function `retrieval_bm25` ([ADR 0034](./docs/adr/0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md)), the lexemes held plus `ts_rank` (or `ts_rank_cd` under `AllWords`) on Postgres, `RANK` of `FREETEXTTABLE` or `CONTAINSTABLE` on SQL Server.
_Avoid_: Full-text search, lexical search, sparse retriever, BM25 (the name of one ranking function)

**k1 and b**:
The two parameters of BM25 on the SQLite keyword retriever, as Lucene's `BM25Similarity` names them. `k1` sets how fast the score of a term stops growing with its count in a passage (finite, 0 or more; 1.2 when absent). `b` sets how much the length of a passage lowers its score (0 to 1; 0.75 when absent). A host tunes them on its own queries ([ADR 0034](./docs/adr/0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md)).
_Avoid_: Saturation and length normalization as option names (the effects, not the parameters)

**Column weight**:
The weight of one column of the FTS5 table that a SQLite match searches, as the arguments of FTS5's `bm25(index, w1, w2, …)` and the field boosts of BM25F name it. The hits of a match give them as `weights`, in column order; a hit in a column counts as its weight in the frequency of its phrase, and a missing weight is 1 ([ADR 0035](./docs/adr/0035-a-sqlite-match-states-per-column-weights-and-retrieval-bm25-applies-them-as-fts5-does.md)).
_Avoid_: Field boost (Elasticsearch's name for a query-time boost of a field), column rank

**Keyword index**:
The index of the passage contract that a keyword retriever searches, which elt writes: an FTS5 table on SQLite, a `tsvector` column on Postgres, a full-text index on SQL Server. `SqliteKeywordIndex({ store, table })`, `PostgresKeywordIndex({ store, column, configuration? })` and `SqlServerKeywordIndex({ store, table })` name it once, and each match over it takes it ([ADR 0027](./docs/adr/0027-a-keyword-retriever-holds-a-match-of-its-engine-over-its-keyword-index.md)).
_Avoid_: Full-text table, search index

**Matching**:
The `matching` of a keyword retriever: a match, the Strategy (GoF) of its own engine that finds and scores the passages for the words of a query over a keyword index of that engine, named after the leaders of the engine's own mechanism. A match gives its hits, the key and the score of each passage, unordered and not cut, and the retriever joins the passages, filters, orders and cuts them, as a Lucene Query gives ids and scores and its Collector keeps the top N ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)). SQLite `AndMatch`, `OrMatch` and `CommonTermsMatch` (Elasticsearch `operator` and `cutoff_frequency`, Lucene `CommonTermsQuery`), which give an FTS5 query and the count of its phrases that score, and the retriever scores them, Postgres `AllWords` and `DropMostFrequent` (Meilisearch `matchingStrategy`, Typesense `drop_tokens_threshold`; Postgres has no OR), SQL Server `FreeText`, `ContainsAll` and `ContainsAny` (T-SQL `FREETEXT` and `CONTAINS`). The match is required and no form is shared across engines ([ADR 0018](./docs/adr/0018-each-keyword-retriever-matches-in-the-strongest-form-of-its-engine.md), [ADR 0027](./docs/adr/0027-a-keyword-retriever-holds-a-match-of-its-engine-over-its-keyword-index.md)).
_Avoid_: Operator as the name of the option (the filter's word, ADR 0009), mode, match type, matching strategy (Meilisearch's name for one engine's option)

**Batch search**:
One call that searches many queries at once, `retrieveMany(queries, options)`, as one model call and one SQL query. Each query is a string or a query bundle. It gives one retrieval result for each query, in the order of the queries.
_Avoid_: Bulk search, multi-search, multi-query (a multi-query is one query rewritten many times)

**topK**:
The most passages that a call gives. The default is 10 (Haystack `top_k`, Mastra `topK`).
_Avoid_: Limit, k, size, top, n

**Signal**:
The optional `AbortSignal` of a call, named `signal` as in `fetch` and Node, on every async port: `retrieve`, `retrieveMany`, `postprocess`, the store's `get` and `neighbours`, and the session's `query`. Each implementation passes it to every async call it makes, and an aborted call rejects with its reason. A composite rejects only when the work it started has settled: every part of a fan-out ([ADR 0029](./docs/adr/0029-a-fan-out-rejects-only-when-every-search-has-settled.md)), or its one part ([ADR 0030](./docs/adr/0030-a-call-settles-only-after-the-work-it-started-has-settled.md)). The AI SDK's `abortSignal` is the same signal at the model's boundary ([ADR 0017](./docs/adr/0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md)).
_Avoid_: abortSignal (outside a model call), cancellation token, ctx

**Filter**:
A condition on passage fields and metadata columns, in Haystack's shape: AND, OR and NOT over `== != > >= < <= in "not in"` ([Haystack metadata filtering](https://docs.haystack.deepset.ai/docs/metadata-filtering)). `Filter<P>` names the stored fields of the passage type `P` and `metadata.<key>` of its metadata, each with its value type ([ADR 0015](./docs/adr/0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md)). An engine retriever runs it as SQL `WHERE`.
_Avoid_: Where, predicate, query (for the condition)

### Scores

**Score**:
The number that a retriever, a fusion or a reranker gives a passage: a finite number, higher for a better passage ([ADR 0005](./docs/adr/0005-a-score-is-higher-for-a-better-passage.md)). A retriever that gives an order only, such as a web search, gives none ([ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)).
_Avoid_: Distance (lower is better), rank (a position), relevance, similarity (for the score of a keyword retriever)

**Ranked passage**:
A passage in a list of order only, and its vector when the call asks for it: `RankedPassage<P> = { passage, vector? }`. Its place in the list is its rank, and a list is best first. A live source that gives an order only, such as a web search or PubMed's Best Match, gives it (MongoDB's "Ranked Pipeline"; [ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)). The name is coined: no leader names the unit of order only.
_Avoid_: Unscored passage, hit, rank (a position)

**Scored passage**:
A ranked passage with its score: `ScoredPassage<P> = RankedPassage<P> & { score }`, and the score is required. Every engine retriever gives it, and a fusion, a rerank retriever and an embedding rerank retriever give it over a retriever of plain items, as a rescored item. A scored passage is a ranked passage, so a scored list goes where an order is accepted. LlamaIndex calls it `NodeWithScore`, .NET `VectorSearchResult` ([ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)).
_Avoid_: Result, hit, match, search result

**Rescored item**:
An item whose score a rerank or a fusion replaced: `Rescored<I>`, every field of the item `I` but its score, which the composite gives. `RerankRetriever` and `FusionRetriever` keep the vector their retriever gave, and a retriever gives one only when the call asks; `EmbeddingRerankRetriever` gives its model's vector, only when the call asks. An item is plain data: its own enumerable fields are kept, and the methods and the prototype of a class item are not. `RerankRetriever`, `EmbeddingRerankRetriever` and `FusionRetriever` give it, so a host item keeps a field of its own, such as the copies a collapse hid. `Rescored<RankedPassage<P>>` is a scored passage. Elasticsearch's rescore changes the score of the hit, and LlamaIndex's rerankers set `node.score` on the same node ([ADR 0024](./docs/adr/0024-a-composite-that-reranks-or-fuses-keeps-the-fields-of-each-item-and-replaces-only-its-score.md)).
_Avoid_: Reranked passage, rescored passage (it need not be a plain passage)

**Score threshold**:
The least score that a passage keeps. Only an object that knows the scale of its scores takes one: an embedding retriever and `EmbeddingRerankRetriever`, for the cosine similarity from -1 to 1, and `RerankRetriever`, for the score of its model. The scores of a keyword retriever and of a fusion change their scale with the engine and the query, so they take none ([ADR 0019](./docs/adr/0019-a-score-threshold-belongs-to-the-embedding-retriever-or-to-rerank-where-the-scale-of-the-score-is-known.md)). Qdrant and Haystack call it `score_threshold`, Elasticsearch's knn retriever `similarity`.
_Avoid_: Cutoff, similarity cutoff, minimum score

### Composition

**Fusion**:
The combination of several lists of ids into one scored list, best first: `Fusion<D>` with `fuse(inputs)`. It fuses ids, as Elasticsearch, OpenSearch and Qdrant do, and `FusionRetriever` gives each fused id its passage after; over grouped retrievers each doc is a group (group fusion). A fusion is a rank fusion or a score fusion ([ADR 0020](./docs/adr/0020-a-fusion-is-a-rank-fusion-or-a-score-fusion-over-ids-with-a-normalizer-for-each-list-and-a-combination.md)).
_Avoid_: Hybrid search (one use of fusion), ensemble, join, merge

**Fusion input**:
One list of a fusion, with its name and its weight: `FusionInput<D> = { name, docs, weight }`. Every error of the fusion names the input. A weight is a finite number of 0 or more, and at least one input has a weight above 0 (MongoDB `$rankFusion` and `$scoreFusion` take each pipeline by name with its weight).
_Avoid_: List (alone), source (a glossary word for the row key), pipeline

**Rank fusion**:
A fusion that reads the order of each list only: `RankFusion`, a rank normalizer for each list and a combination, after MongoDB's `$rankFusion`. With no options it is reciprocal rank fusion. It fuses a list of order only beside a scored one.
_Avoid_: Rank merge, RRF (for every rank fusion)

**Score fusion**:
A fusion that reads the scores of each list: `ScoreFusion`, a score normalizer for each list and a combination, both required, after MongoDB's `$scoreFusion`. Each input is scored, so a retriever of order only does not compile under it.
_Avoid_: Linear fusion, relative score fusion (one normalizer of it), convex combination

**Normalizer**:
The strategy that gives each item of one list its score before the combination. A rank normalizer reads the rank from 1 and the length of the list (`reciprocalRank`). A score normalizer reads the score and the statistics of its list, `ListScores { min, max, mean, std, l2 }` (`minMax`, `distributionBased`, `none`). Elasticsearch calls it `ScoreNormalizer`, OpenSearch a normalization technique. `ListScores` is a coined name: the leaders pass the whole list.
_Avoid_: Scaler, transform

**Combination**:
The strategy that joins the normalized scores of one id, each with the weight of its input, into its fused score: `sum` (CombSUM), `max` (CombMAX) or `arithmeticMean`. MongoDB calls it `combination`, OpenSearch a combination technique.
_Avoid_: Aggregation, merge function, reducer

**Reciprocal rank fusion**:
The rank fusion that gives each passage the sum of `weight / (k + rank)` over the lists that hold it, with k 60 and ranks from 1 (Cormack, Clarke and Büttcher, SIGIR 2009; [Elasticsearch rrf](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/rrf-retriever)). It is `new RankFusion()`, the default fusion of `FusionRetriever` and `MultiQueryRetriever`.
_Avoid_: RRF score (for the fused score), reciprocal rerank (LlamaIndex's name)

**Rank window**:
How many passages a composite that fuses, reranks or diversifies asks of its retriever before it does so: `rankWindowSize` of `FusionRetriever`, `RerankRetriever`, `EmbeddingRerankRetriever` and `PostprocessingRetriever`. The retriever gets it as its `topK`, the call gives the best `topK` of the result, and the window is at least that `topK`, the `topK` itself when absent. Elasticsearch calls it `rank_window_size`, Vespa `rerank-count` ([ADR 0023](./docs/adr/0023-a-composite-that-fuses-reranks-or-diversifies-asks-its-retriever-for-a-rank-window-and-gives-the-topk-of-the-call.md)).
_Avoid_: Prefetch, candidate count, fetch-k

**Postprocessor**:
An object that changes a result list after the search: it cuts, diversifies, groups, reorders or widens the passages. LlamaIndex calls it `BaseNodePostprocessor`. `Postprocessor<P, I>` takes items of the kind `I` of passages `P` and gives back that kind: a postprocessor of order only does not go over a scored list. It lists in `unavailable` the errors that mean that what it calls did not answer, and its `PostprocessingRetriever` lists them too ([ADR 0037](./docs/adr/0037-a-retriever-declares-the-error-classes-that-mean-its-source-did-not-answer.md)). The package's postprocessors keep the kind they get, and `ContextWindow` needs stored passages of the metadata of its store ([ADR 0015](./docs/adr/0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md), [ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)).
_Avoid_: Compressor (LangChain), ranker (Haystack), filter (for a postprocessor)

**Rerank retriever**:
The retriever that scores the passages of its retriever again with an AI SDK reranking model and keeps the best `topN`: `RerankRetriever`, as Elasticsearch's `text_similarity_reranker` wraps a child retriever. Its retriever may give an order only; it gives scored passages ([ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)).
_Avoid_: Rerank postprocessor, cross-encoder (one kind of model), re-score

**Embedding rerank retriever**:
The retriever that scores the passages of its retriever again by meaning with an AI SDK embedding model when the query runs: `EmbeddingRerankRetriever`. It embeds the information need and the text of each passage, gives each passage the cosine similarity of the two vectors as its score, and the vector the model made when the call asks for vectors, and keeps the best `topN`. It is the reranker of a host with an embedding model and no reranking model, and of a live source, which has no stored vectors. LangChain's `EmbeddingsFilter` inside a `ContextualCompressionRetriever` does the same ([ADR 0022](./docs/adr/0022-a-reranker-may-embed-the-text-of-the-candidates-when-the-query-runs.md)).
_Avoid_: Embeddings filter (it does not only filter), bi-encoder reranker, semantic reranker

### Grouping

**Field collapsing**:
Keeping the best passage of each value of a field, so one document, product or person fills one place in a list: `FieldCollapse` in an engine retriever, in the engine's SQL, where `topK` counts groups, as Elasticsearch's `collapse` and Qdrant's `group_by` do. The type of the field decides whether it is multi-valued: an array-typed field puts a passage in the group of each of its values, as Vespa, Qdrant and Weaviate do. `over` collapses the heads of another grouping, as Solr chains collapse filters. `Collapse`, the postprocessor, collapses a list that no engine holds, inside a rank window ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)).
_Avoid_: Dedup (removes copies by content), diversification (MMR, with no key), result grouping as a result shape (`groups[]`)

**Group**:
The passages of one value of the key of a collapse, among the hits of one query. The passages without a value are one group, or each its own ([ADR 0025](./docs/adr/0025-a-collapse-puts-the-passages-without-a-value-in-one-group-or-each-in-its-own-group.md)).
_Avoid_: Bucket, cluster, family

**Head**:
The item that stands for a group: its best passage, with the group score as its `score` and `collapse`, the field, its null policy and the values it stands for, and the same of the level below under `over`. A passage that heads several groups is one head that carries each value, because a list is unique by id. Under an `InnerHits` a head also carries `innerHits`, its members. `ItemOf` types the item of an engine retriever: a scored passage without a grouping, a head with one ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)).
_Avoid_: Top hit, representative, leader

**Null policy**:
What the passages without a value of a field make: `'collapse'` puts them in one group, `'expand'` makes each its own, as Solr's `nullPolicy` ([ADR 0025](./docs/adr/0025-a-collapse-puts-the-passages-without-a-value-in-one-group-or-each-in-its-own-group.md)). The keys of a grouping and the `collapse` of each head hold it, so a `null` in `values` says whether it stands for all of them or for the head alone.
_Avoid_: Missing value, null handling

**Group keys**:
What the heads of a grouping carry, as a value of the grouping: `keys`, its field and null policy, the same of the level below under `over`, and the shape of its members under an `InnerHits`. The type of a head reads it. A host grouping must state it.
_Avoid_: Fields (alone), metadata

**Group score**:
How the score of a group comes from the scores of its passages, as an SQL aggregate: `GroupScore<S>`. `MaxScore`, the default, is the best passage's score (MaxP); `SumScore` adds them (SumP, Dai and Callan; Elasticsearch `score_mode: sum`). `S` is the scale it takes, the `scale` of the grouping SQL: keyword scores add up (`'additive'`) and similarities do not (`'similarity'`), so `SumScore` compiles only on a keyword retriever.
_Avoid_: Score mode, ranking function

**Grouping**:
The port that turns the hits of a search into heads, as Lucene's Collector keeps the top groups that its Query scored: `Grouping<P, S, K>`, whose `heads` and `members` write SQL only through `GroupingSql`, the typed SQL of one engine, so a value is always a parameter. `members` gives each hit with the heads whose groups it falls in, which `InnerHits` reads. The package ships `FieldCollapse` and `InnerHits`; a host writes another. An exact vector search takes any grouping of similarities (`SimilarityGrouping`). Under a grouping `CommonTermsMatch` and `DropMostFrequent` count groups, not passages ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)).
_Avoid_: Collector (Lucene's class), group selector, aggregation

**Exclude-seen walk**:
The grouped form of an approximate vector search, as Qdrant's group search runs it: each step asks the index for the `topK` nearest passages not yet found that have a group value no found passage has, for at most 5 steps, and the passages found are then grouped as the exact search groups every match. `HnswSearch` and `ApproximateSearch` run it for one `FieldCollapse` scored by `MaxScore` (`ApproximateGrouping`). It is best effort: it can miss a group of the exact search or give fewer than `topK` heads, with no error ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)).
_Avoid_: Diversified search (Vespa's and Lucene's in-graph form), approximate collapse

**Inner hits**:
The members of each head, opt-in: `InnerHits`, a decorator over a grouping, as Elasticsearch's `inner_hits` runs after its collapse and Solr's expand component after its collapse filter. It gives each head of `over` its members, at most `size` (3 when absent), and their `total`; `size: 0` gives the total only, and its head has no `hits` by type. `collapse` keeps one member of each value of a field, none of a value the head has, as Elasticsearch's second-level collapse; `total` counts every member before that collapse, as Elasticsearch and Solr count the group. The retriever cuts the heads to `topK`, then reads the members of those heads, in the same statement. An `InnerHits` is the outermost grouping ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)).
_Avoid_: Expand (Solr's component), children, sub-hits

**Member**:
A matched passage under a head other than the head: a passage of a group the head stands for, through every level of a chain, so under a chain the passages of each head below that the head collapsed. A member is a scored passage with its own score, best first in `innerHits.hits`.
_Avoid_: Child, sibling, duplicate

**Group fusion**:
A fusion whose docs are groups: `FusionRetriever` over retrievers that all group on one single-valued outermost field, whose passages without a value make one group, fuses the groups, as OpenSearch's hybrid collapse with distinct groups, so `topK` counts groups. A group's id is the values of that field, and the group gets the head of the retriever that ranks it higher, the first in the record on a tie. Retrievers grouped on different fields, a multi-valued field, `nullPolicy: 'expand'` and `InnerHits` do not compile under it, nor does a grouped retriever beside a plain one ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md), amendment S7).
_Avoid_: Distinct groups (OpenSearch's setting), hybrid collapse

**Ungroup**:
Giving the heads of a grouped retriever as plain items, without `collapse` and `innerHits`: `UngroupRetriever`, after dplyr's `ungroup()`. A fusion of its items and plain ones fuses on `Passage.id`, where a document can come back more than once.
_Avoid_: Flatten, expand (Solr's members)
