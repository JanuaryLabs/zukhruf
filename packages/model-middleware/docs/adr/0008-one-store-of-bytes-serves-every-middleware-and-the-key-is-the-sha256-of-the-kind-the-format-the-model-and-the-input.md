# One store of bytes serves every middleware, and the key is the sha256 of the kind, the format, the model and the input

Status: Accepted 2026-12-13 (backlog #8012).

Status: amended 2026-12-14 (backlog #8207). The key is the sha256 of the canonical JSON of RFC 8785 (JSON Canonicalization Scheme) of the array, not of `JSON.stringify`: the object keys are sorted by their UTF-16 code units at every depth, so equal options in another key order give one key. The array is first read as `JSON.stringify` reads it (`toJSON`, no `undefined` field), and its strings and numbers keep the form of `JSON.stringify`, which RFC 8785 adopts. A lone surrogate, which RFC 8785 refuses, keeps its `\u` escape: the key took it before, and a text cut inside an emoji can hold one. For this reason the key does not use the `canonicalize` package of the RFC's author, which throws `Lone surrogate is not allowed` (probed on 5.1.0, 2026-12-14); on every other probed value (integer-like keys, `1e21`, `-0`, a `URL`, a `Uint8Array`, an `undefined` field) its output is the same. The formats stay 1: a format versions the encoding of a value, and the values did not change. An input whose objects were already in sorted order keeps its key; any other old key is a miss, and no old key gives another input's answer, since both encodings hash the same JSON value. The consequence "`JSON.stringify` keeps the key order" below no longer holds.

Status: amended 2026-12-14 (backlog #8205 W3). The consequence "The package has no error class of its own" below no longer holds: `BudgetExceededError` is the package's first error class, because its next step (stop the run, do not retry) differs from every other failure ([ADR 0019](./0019-a-usage-budget-refuses-a-call-once-it-is-spent-and-charges-each-call-after-it.md)). A stored value that does not decode still throws `Error`.

Status: amended 2026-12-14 (backlog #8205 W4a). The kinds are also `decision`, `image`, `speech` and `transcription`, each at format 1. A byte value in the array (a typed array, a `DataView`, a `Buffer`, an `ArrayBuffer`) is `{"sha256": <hex>}`, the sha256 of its bytes, not the object of its indexes that `JSON.stringify` writes ([ADR 0021](./0021-every-model-kind-has-an-exact-cache-and-a-byte-input-is-keyed-by-its-sha256.md)). The text of a key changes only for an input that holds bytes, such as a language prompt with a file part of bytes: its old entry is a miss once, never another input's answer. Every input with no bytes keeps its key (`src/key.test.ts`). The formats stay 1, as the values did not change.

Status: amended 2026-12-17 (#9063). The second point of the decision below names stores that are gone: one class, `ModelCacheStore(database, { table })`, keeps the bytes in SQLite, Postgres or SQL Server over a database of `@zukhruf/database`, and a test uses a SQLite database in memory in place of `MemoryModelCacheStore` (root [ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md), [ADR 0005](./0005-a-store-has-get-and-set-and-three-stores-ship.md)). The key and the formats do not change.

Decision-makers: Ezz gave his go on the API paper of #8012 on 2026-12-13, with its section "Decided here without a question". The zukhruf session that built #8012 chose the test cases.

`EmbeddingCacheStore` kept `readonly number[]` for each key (ADR 0005). A store for scores or for language answers would copy it. .NET's `IDistributedCache` keeps `byte[]` under each key, and LangChain's `ByteStore` keeps bytes; neither knows what a value means.

A probe on ai 7.1.3 (2026-12-13) found that `generateText` and `embedMany` give the model `headers: { "user-agent": "ai/7.1.3" }`, and `rerank` gives none. The cache of offers-evals hashed the headers, so each upgrade of `ai` made each stored answer a miss.

## Decision

- `ModelCacheStore` has `get(keys, { signal }?)`, which gives a map of the keys that it holds, and `set(entries, { signal }?)`. A value is a `Uint8Array`. The first value written for a key stays. Each middleware gives the abort signal of its call to both, as .NET gives its `CancellationToken` to `GetAsync` and `SetAsync`.
- `MemoryModelCacheStore` copies the bytes on `set` and on `get`. `SqliteModelCacheStore` keeps `key TEXT PRIMARY KEY, value BLOB NOT NULL` and checks the signal before its statement, as `node:sqlite` is synchronous. `SqlServerModelCacheStore` keeps `[key] VARCHAR(64) PRIMARY KEY, value VARBINARY(MAX)`, sends each value as hex, and gives the signal to `query`.
- The key is the sha256, in hex, of `JSON.stringify([kind, format, model.provider, model.modelId, ...input])`. `kind` is `embedding`, `reranking`, `generate` or `stream`, so one table holds the entries of every middleware. `format` is the version of the value encoding of the kind, as `_cacheVersion` of .NET's `DistributedCachingChatClient`: a new encoding takes a new number, so an old entry is a miss, never a wrong answer. Each format is 1 now.
- The input of each kind: an embedding has `params.providerOptions ?? null, params.dimensions ?? null, text`; a rerank has `params.providerOptions ?? null, params.query, document`; a generate and a stream have the call params without `abortSignal` and `headers`.
- No key holds the headers of a call. A header that changes the answer makes another model, and the host gives it its own model id.
- The key function is not exported: no method of the store takes a key from the host. The README gives the array, so a host that must find an entry can compute its key.
- The package has no error class of its own. A stored value that does not decode throws `Error`, and its message names the key.

## Considered Options

- **A store for each kind of value.** Each kind would copy the store and its two SQL tables.
- **A store of JSON values.** JSON does not keep a `Date` or a `Uint8Array` (ADR 0011), and a vector as JSON text is larger than its float64 bytes.
- **Headers in the key.** Each upgrade of `ai` makes each entry a miss (the probe above).
- **An exported `cacheKey`.** No caller needs it (zero-consumer test).

## Consequences

- A host keeps the vectors, the scores and the language answers of all its models in one table, `model_cache`.
- The keys changed, and schema-drift refuses a table that another `name` owns ("A renamed `name` is a new owner", schema-drift README). So no data migrates: each host takes the table `model_cache`, drops the old table with its own SQL, and the cache fills again on the next run.
- `JSON.stringify` keeps the key order of the options as the caller wrote them; two equal options in another order cost a miss, never a wrong answer (ADR 0003, kept).

## Confirmation

- `src/store.test.ts`: the memory store keeps the first value, gives only the keys that it holds, copies the bytes both ways, and rejects an aborted signal.
- `src/sqlite.test.ts` and `src/sqlserver.test.ts`: each store keeps the first value; the declaration makes the column `value`; a table of the old shape, with its column `vector`, is stale; an aborted signal stops `get` and `set`.
- `src/embedding.test.ts`, `src/reranking.test.ts`, `src/language-model.test.ts`: another model id, provider, option or input misses; the store gets the signal of the call; a stored value that does not decode fails the call with an error that names its key.
- `src/language-model.test.ts`: "generateText with other headers and another signal hits" (the first call carries the `user-agent` header of `ai`).
