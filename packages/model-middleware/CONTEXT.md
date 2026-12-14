# Model middleware

Decorators of an AI SDK model: a cache in front of an embedding, a reranking or a language model, so that an input that the model answered before costs no model call, and request coalescing in front of a decision model. The words below have one meaning each in its documents.

## Language

**Model**:
The AI SDK model that a middleware wraps: an embedding, a reranking, a language or a decision model. Its provider and its model id name it.
_Avoid_: Embedder, generator, client, LLM

**Middleware**:
The object that a wrap function of the AI SDK takes: `wrapEmbeddingModel`, `wrapLanguageModel`, or `wrapRerankingModel` of this package. It can transform the params of a call and wrap the call.
_Avoid_: Decorator (for a middleware), plugin, interceptor

**Key**:
The sha256 of the canonical JSON (RFC 8785) of the array of the kind, the format, the provider, the model id and the input of one entry. Another kind, model, option or input gives another key; the same options in another key order give the same key. The headers and the abort signal of a call are not in it.
_Avoid_: Hash, content key, cid

**Kind**:
The middleware that keeps an entry: `embedding`, `reranking`, `generate` or `stream`. It is the first element of the key, so one table holds the entries of every middleware.
_Avoid_: Type, namespace

**Format**:
The version of the encoding of a value, the second element of the key. A new encoding takes a new format, so an old entry is a miss, never a wrong answer. It is `_cacheVersion` of .NET's `DistributedCachingChatClient`.
_Avoid_: Schema version

**Hit**:
An input whose key the store holds. A hit costs no model call.
_Avoid_: Cached text

**Miss**:
An input whose key the store does not hold. The distinct misses of a call go to the model in one call.
_Avoid_: Uncached text

**Store**:
Where the middlewares keep each key and its value: memory, a SQLite table or a SQL Server table, or a store of the host. A store has `get` and `set`, and the first value written for a key stays.
_Avoid_: Backend, repository, cache (for the store alone)

**Value**:
The bytes that a store keeps under a key: a vector or a score as float64 numbers, little-endian, or a language answer as its `v8.serialize` structured clone. A hit decodes it to exactly what the model gave.
_Avoid_: Vector (for any value), blob, payload

**Pointwise reranker**:
A reranker that scores each (query, document) pair alone, as a cross-encoder does, so the score of a document does not depend on the other documents of the call. Only a pointwise reranker can be wrapped with the rerank cache. A listwise reranker, which orders the whole list, cannot.
_Avoid_: Cross-encoder (for every pointwise model), stateless reranker

**Request coalescing**:
The pattern of Facebook's DataLoader: the calls that reach a model in one turn of the event loop, about the same input, go to the model as one call. `CoalescingDecisionModel` does it for a decision model.
_Avoid_: Batching (a batch API sends many calls at a lower price later), deduplication, cache

**Queryable**:
What the SQL Server store sends its SQL through: `Pick<SqlServerQueryable, 'query'>` of `@zukhruf/sql/sqlserver`, such as a `SqlServerDataSource`. The package imports no driver. `query(sql, parameters, options?)` resolves to the rows of one statement. The store gives the signal of a call to each query. The host applies the declaration of `@zukhruf/schema-drift` through a queryable that also has `transaction` (`src/sqlserver.ts`).
_Avoid_: Driver, client, pool (the objects of the host's driver)

**Declaration**:
The CREATE statement of the table of a SQL store, as a declaration of `@zukhruf/schema-drift`: `SqliteModelCacheStore.declaration(table)`, `SqlServerModelCacheStore.declaration(table)`. The host applies it. The store checks it when it opens, and runs no DDL.
_Avoid_: Migration, schema setup, install
