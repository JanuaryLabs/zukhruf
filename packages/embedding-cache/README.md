# @zukhruf/embedding-cache

> Ezz accepted each ADR on 2026-11-19.

A model call is the slow and paid part of an embedding. This package wraps an AI SDK embedding model so that each `embed` and `embedMany` call through it calls the model only for text that it did not embed before. A hit gives back exactly the numbers that the model gave the first time.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/embedding-cache ai
```

```ts
import { embedMany, wrapEmbeddingModel } from 'ai';

import { embeddingCacheMiddleware } from '@zukhruf/embedding-cache';
import { SqliteEmbeddingCacheStore } from '@zukhruf/embedding-cache/sqlite';

SqliteEmbeddingCacheStore.declaration('embedding_cache').apply(database, {
  rows: 'keep',
});
const model = wrapEmbeddingModel({
  model: openai.embedding('text-embedding-3-small'),
  middleware: embeddingCacheMiddleware({
    store: new SqliteEmbeddingCacheStore({
      database,
      table: 'embedding_cache',
    }),
  }),
});

const { embeddings } = await embedMany({ model, values: texts });
// Only the texts that the store does not hold reach OpenAI.
```

A model with other prompts for documents and for queries is two wrapped models with two model ids; their keys never meet ([ADR 0003](./docs/adr/0003-the-key-is-the-sha256-of-the-provider-the-model-id-the-provider-options-and-the-text.md)).

### Keep the cache in SQL Server

```ts
import { SqlServerEmbeddingCacheStore } from '@zukhruf/embedding-cache/sqlserver';
import type { SqlServerSession } from '@zukhruf/schema-drift/sqlserver';

// The session of schema-drift: queries on the pool, and a transaction of
// mssql.Transaction for apply. The store takes it too, and sends only queries.
const session: SqlServerSession = {
  async query(sql, parameters) {
    const request = pool.request();
    for (const [name, value] of Object.entries(parameters))
      request.input(name, value);
    return (await request.query(sql)).recordset ?? [];
  },
  async transaction(work) {
    const transaction = new mssql.Transaction(pool);
    await transaction.begin();
    try {
      const inner: SqlServerSession = {
        async query(sql, parameters) {
          const request = new mssql.Request(transaction);
          for (const [name, value] of Object.entries(parameters))
            request.input(name, value);
          return (await request.query(sql)).recordset ?? [];
        },
        transaction: async (nested) => nested(inner),
      };
      await work(inner);
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  },
};

await SqlServerEmbeddingCacheStore.declaration('dbo.embedding_cache').apply(
  session,
  { rows: 'keep' },
);
const store = await SqlServerEmbeddingCacheStore.open({
  session,
  table: 'dbo.embedding_cache',
});
```

The session is the one that `@zukhruf/schema-drift` takes, so `apply` has its `transaction`. The store takes the same object and sends only `query`. `open` takes a `signal` too, and gives it to each query of its check.

## Apply the table before a store opens

Each SQL store keeps one table, and exports its declaration, a declaration of [`@zukhruf/schema-drift`](../schema-drift/README.md). The host applies it, at deploy, at start or from its own tool. The store only checks it when it opens, and runs no DDL ([ADR 0006](./docs/adr/0006-a-store-checks-its-table-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md)).

- `SqliteEmbeddingCacheStore.declaration(table)` is a `SqliteDeclaration`. The table name is one identifier, with no schema.
- `SqlServerEmbeddingCacheStore.declaration(table)` is a `SqlServerDeclaration`. The table name is a schema and a name, `dbo.embedding_cache`, and the ledger of schema-drift goes in that schema. The host makes the schema: the declaration does not declare it. Its schema-drift `name` holds the table, `@zukhruf/embedding-cache/sqlserver:dbo.embedding_cache`, so two caches in one schema own their tables apart, and the apply of one never drops the other's.
- `rows` is the host's choice. Give `'keep'`: a vector is a paid model call, and a cache with no rows calls the model again for each text.
- `new SqliteEmbeddingCacheStore({ database, table })` and `SqlServerEmbeddingCacheStore.open` throw `SchemaDriftError` of `@zukhruf/schema-drift` when the table is missing or stale. Its `objects` names the table. The next step is the host's: apply the declaration.
- A SQLite table that an earlier version of the store made fits the declaration. A SQL Server table that an earlier version made has no ledger row, so `open` names it as stale. Apply once with `rows: 'keep'`: the vectors stay.

## What a call does underneath

| Step   | What happens                                                                                                                                                                           |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Key    | sha256 of the JSON array `[model.provider, model.modelId, params.providerOptions ?? null, params.dimensions ?? null, text]`, for each text                                             |
| Read   | one `store.get` with the keys of the call                                                                                                                                              |
| Embed  | one `model.doEmbed` with the misses only, each text once, with the `abortSignal`, `headers`, `providerOptions` and `dimensions` of the call. A call whose texts all hit calls no model |
| Write  | one `store.set` with the new vectors, as the model gave them                                                                                                                           |
| Answer | the vectors in the order of the texts; `usage` counts the tokens of the miss call only, so a full hit reports 0                                                                        |

| Store                          | Where a vector lives                                                                                                                                                                                                       |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MemoryEmbeddingCacheStore`    | a `Map` in the process                                                                                                                                                                                                     |
| `SqliteEmbeddingCacheStore`    | `key TEXT PRIMARY KEY, vector BLOB`: the float64 values, little-endian                                                                                                                                                     |
| `SqlServerEmbeddingCacheStore` | `[key] VARCHAR(64) PRIMARY KEY, vector VARBINARY(MAX)`: the same bytes. Not the `VECTOR` type, which keeps float32 or float16 and would round ([ADR 0004](./docs/adr/0004-a-hit-gives-the-numbers-that-the-model-gave.md)) |

Each store keeps the first vector that it got for a key. A `set` with a key that the store holds does not change its vector (`src/middleware.test.ts`, `src/sqlite.test.ts`, `src/sqlserver.test.ts`).

## Errors

An error of the model, of `store.get` or of `store.set` reaches the caller as it is. A failed model call writes nothing, and so does a model that answers another number of vectors than the texts it got. A SQL store creates no table: the host applies its declaration first (see "Apply the table before a store opens").

| Error              | When                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SchemaDriftError` | Of `@zukhruf/schema-drift`. `new SqliteEmbeddingCacheStore` or `SqlServerEmbeddingCacheStore.open` found the table missing or stale. `objects` names the table. The host applies the declaration of the store ([ADR 0006](./docs/adr/0006-a-store-checks-its-table-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md)). |
| `TypeError`        | A `declaration`, `new SqliteEmbeddingCacheStore` or `SqlServerEmbeddingCacheStore.open` gets a table name that is not an identifier: only letters, digits and underscores; on SQLite with no schema, on SQL Server with a schema before a dot (`src/sqlite.test.ts`, `src/sqlserver.test.ts`)                                                      |

## What the package does not do

- **It does not make its tables.** Each SQL store exports the declaration of its table, and the host applies it, as Spring Batch leaves its scripts to the host with `initialize-schema=never` and pg-boss runs no DDL with `migrate: false` ([ADR 0006](./docs/adr/0006-a-store-checks-its-table-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md)).

## The same concepts in other systems

| This package               | .NET `Microsoft.Extensions.AI`                                                          | LangChain.js                                                             |
| -------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `embeddingCacheMiddleware` | `CachingEmbeddingGenerator<TInput, TEmbedding>`, `DistributedCachingEmbeddingGenerator` | `CacheBackedEmbeddings.fromBytesStore(underlying, store, { namespace })` |
| the key                    | `GetCacheKey(ReadOnlySpan<object?> values)`                                             | `namespace + sha256(text)`                                               |
| `EmbeddingCacheStore`      | `IDistributedCache`                                                                     | a byte store with `mget` and `mset`                                      |
| every call is cached       | every call is cached                                                                    | documents only; `embedQuery` is not cached                               |

## API

```ts
// @zukhruf/embedding-cache
function embeddingCacheMiddleware(options: {
  store: EmbeddingCacheStore;
}): EmbeddingModelMiddleware;

interface EmbeddingCacheStore {
  get(keys: readonly string[]): Promise<ReadonlyMap<string, readonly number[]>>; // only the keys it holds
  set(entries: ReadonlyMap<string, readonly number[]>): Promise<void>;
}
class MemoryEmbeddingCacheStore implements EmbeddingCacheStore {}

// @zukhruf/embedding-cache/sqlite
class SqliteEmbeddingCacheStore implements EmbeddingCacheStore {
  // The table of a store. The host applies it. The name has no schema.
  static declaration(table: string): SqliteDeclaration;
  // Throws SchemaDriftError when the table is missing or stale, and runs no DDL.
  constructor(options: { database: DatabaseSync; table: string });
}

// @zukhruf/embedding-cache/sqlserver
type SqlServerSession = {
  query(
    sql: string,
    parameters: Readonly<Record<string, unknown>>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly Record<string, unknown>[]>;
};
class SqlServerEmbeddingCacheStore implements EmbeddingCacheStore {
  // The table of a store, with the ledger in its schema. The host applies it.
  // The name is a schema and a name: 'dbo.embedding_cache'.
  static declaration(table: string): SqlServerDeclaration;
  // Checks the table and gives the store. Throws SchemaDriftError when the
  // table is missing or stale, and runs no DDL.
  static open(options: {
    readonly session: SqlServerSession;
    readonly table: string;
    readonly signal?: AbortSignal;
  }): Promise<SqlServerEmbeddingCacheStore>;
}
```

## Documentation

- [ADR 0001](./docs/adr/0001-the-cache-is-its-own-package-after-dotnets-caching-embedding-generator.md): the cache is its own package, after .NET's caching embedding generator.
- [ADR 0002](./docs/adr/0002-the-cache-is-a-middleware-that-calls-the-model-for-the-misses-only.md): the cache is a middleware that calls the model for the misses only.
- [ADR 0003](./docs/adr/0003-the-key-is-the-sha256-of-the-provider-the-model-id-the-provider-options-and-the-text.md): the key is the sha256 of the provider, the model id, the provider options and the text.
- [ADR 0004](./docs/adr/0004-a-hit-gives-the-numbers-that-the-model-gave.md): a hit gives the numbers that the model gave.
- [ADR 0005](./docs/adr/0005-a-store-has-get-and-set-and-three-stores-ship.md): a store has `get` and `set`, and three stores ship (superseded in part by ADR 0006).
- [ADR 0006](./docs/adr/0006-a-store-checks-its-table-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md): a store checks its table when it opens, and the host applies the declaration that the store exports.
- [Copied code](./docs/copied-code.md): the session port and the test helpers that another place also has.

## Why not an npm package

Checked on 2026-11-19: npm has no embedding cache for the AI SDK (searches "ai sdk embedding cache middleware", "embedding cache wrapEmbeddingModel", "cache embeddings content hash"). LangChain's `CacheBackedEmbeddings` decorates LangChain's own `Embeddings`, not an AI SDK model.

## Who moves onto it

| Program                     | Its copy today                                                        | After                                                                       |
| --------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `@zukhruf/vector-decisions` | `src/reader/vector-cache.ts` (#4375)                                  | the middleware and `SqliteEmbeddingCacheStore`                              |
| `@zukhruf/embeddings`       | `Collection` compares the hash of `[provider, modelId, text]` (#3134) | wraps its model; dropping the hash column of its table is its own migration |
