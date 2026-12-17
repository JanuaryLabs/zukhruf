# The collection checks its tables when it opens, and the host applies the declaration that the collection exports

Superseded on 2026-12-17 (#9063) by root [ADR 0016](../../../../docs/adr/0016-a-store-is-one-class-for-each-concept-over-a-database-that-the-host-builds-once.md): `new Collection(database, { model })` takes a `SqliteDatabase` of `@zukhruf/database`, each of its calls first provisions the documents (rows `replace`), and the cache provisions its table (rows `keep`) at its first read. The host applies no declaration, and `Collection.declaration` and `Collection.cacheDeclaration` are gone.

Status: Accepted 2026-12-02 (backlog #6874).

Decision-makers: Ezz, with the zukhruf session that built step R1b of #6874. Ezz ruled on 2026-12-01 (#2625): a package declares its tables and exports the declaration, the host applies it, and the open of the package only checks and throws a named error ([schema-drift ADR 0007](../../../schema-drift/docs/adr/0007-the-package-declares-its-objects-the-host-applies-them-and-the-package-only-checks-when-it-opens.md)). On 2026-12-02 he ruled the shape for this package: `Collection.declaration` for the documents, `Collection.cacheDeclaration` for the embedding cache, and a constructor that checks both. The same day, the main session of #6874 split a first build that held the cache table in `Collection.declaration`, because rows `replace` then emptied the cache (see Considered Options). The build chose the tests below.

A collection keeps the table `embedding_document` and its index `embedding_document_published_at`. It embeds through a `SqliteEmbeddingCacheStore` of `@zukhruf/embedding-cache` over the table `embedding_cache` of the same database, and the collection names that table. Up to this decision, the constructor applied the `SqliteDeclaration` of `src/schema.ts` with rows `replace` each time a collection opened, and the cache store made its table on its first read or write. This has the costs that schema-drift ADR 0007 names for each package:

- The database of the host changes when the host only upgrades the package. A new shape of `embedding_document` replaced it, with its rows, at the first open.
- The host cannot choose when the DDL runs, or open the database with a role that has no DDL permission.

The leaders split the work: the host makes the tables at a time that it chooses, and the library checks them. Spring Batch (`spring.batch.jdbc.initialize-schema=never`), Django (`manage.py migrate`), Hangfire SQL Server storage (`PrepareSchemaIfNecessary = false`), pg-boss (`migrate: false`) and Temporal (the server checks the version of its schema when it starts). `@zukhruf/checkpoint` made the same move first ([checkpoint ADR 0014](../../../checkpoint/docs/adr/0014-a-store-checks-its-tables-when-it-opens-and-the-host-applies-the-declaration-that-the-store-exports.md), bfa664ea), and `@zukhruf/event-detection` in the same backlog item (its ADR 0006).

## Decision

The collection exports the declaration of its tables. The host applies it. The constructor checks it, and runs no DDL.

1. `Collection.declaration` is a `SqliteDeclaration` of `@zukhruf/schema-drift/sqlite`, a static member of the class, as `EventDetector.declaration` is. It holds `embedding_document` and its index. `src/schema.ts` is deleted. The statements are the text that the constructor applied before, byte for byte.
2. `Collection.cacheDeclaration` is `SqliteEmbeddingCacheStore.declaration('embedding_cache')`. The collection names the cache table, so the collection exports its declaration, and the host never writes the name. Its statement is the text that SQLite stored for the table that the cache store of 0.8.70 made (SQLite drops `IF NOT EXISTS`). A database that an earlier version made, after its first upsert, passes both checks with no apply.
3. `new Collection(...)` calls `Collection.declaration.check(database)` before anything else, and then makes its cache store, which checks `cacheDeclaration` when it opens (ADR 0006 of `@zukhruf/embedding-cache`). A missing or stale table or index throws `SchemaDriftError` of `@zukhruf/schema-drift`, which names each one: the documents first, then the cache. A host that forgets one declaration gets the names of its objects. The package does not re-export the error.
4. The host calls `apply` on both before the first collection opens. The README tells it to give `Collection.declaration` rows `replace`, for the reason of [ADR 0003](./0003-all-vectors-of-a-collection-have-one-dimension.md): each row comes from a document of the caller and the model, and a kept row could hold a vector of another dimension. A stale table is made again with no rows, and the next upsert of the caller fills it again from the cache. The README tells it to give `Collection.cacheDeclaration` rows `keep`: the cache keeps each vector that the model gave, so an upsert after a new shape of the documents calls the model only for a new text ([ADR 0002](./0002-the-hash-includes-the-model.md)).

## Considered Options

- **The constructor applies with rows `replace`.** This was the shape before. Each open needs the DDL permission, and an upgrade of the package replaces a table of the host, with its rows, at the first open.
- **The constructor makes missing tables and checks the others.** A missing table is made with no notice, and a stale one still fails. Two rules for one fact.
- **One declaration that holds the documents and the cache, applied with rows `replace`.** This was the first build of #6874. With rows `replace`, one stale object replaces the whole declaration ([schema-drift ADR 0002](../../../schema-drift/docs/adr/0002-a-stale-object-replaces-the-whole-declaration.md)), so a new shape of `embedding_document` emptied the cache too, and the next upsert called the model for each document. A probe on 2026-12-02 showed 0 cache rows after `apply` with rows `replace`, and 1 with rows `keep`.
- **One declaration, applied with rows `keep`.** The cache survives, but a stale `embedding_document` is rebuilt with its rows, against ADR 0003.
- **The host applies the declaration of the cache store with a table name of its own choice.** The host then has to know the name of a table that the collection chooses.
- **The host applies two declarations that the collection exports, each with its own rows, and the collection checks both.** This option was selected.

## Consequences

- Each host applies `Collection.declaration` with rows `replace` and `Collection.cacheDeclaration` with rows `keep` before the first collection opens. In zukhruf: the tests of this package, the tests and the eval of `@zukhruf/event-detection` (`src/event-detector.test.ts`, `src/conformance.test.ts`, `eval/run.ts`, `eval/fit.ts`, `eval/fit/stream.ts`) and of `@zukhruf/relevance-filtering` (`src/keyword-scorer.test.ts`, `src/similarity-scorer.test.ts`, `eval/cache.ts`). `eval/seed.ts` of relevance-filtering opens a database read-only and only reads, so it does not apply. In context-compiler: `apps/what-is-going-on/src/reports.ts`, which moves after the release, in the same window (#6874).
- A host that forgets gets `SchemaDriftError` with the names of the tables, not an error of SQLite on a missing table.
- A new shape of `embedding_document` loses its rows and keeps the cache, so the next upsert fills it again with no model call for a text that the cache holds.
- A read-only host can open a collection: the constructor only reads `sqlite_schema`.

## Confirmation

- Tests in `src/collection.test.ts`: "a collection over a database with no tables throws the SchemaDriftError of its documents first, which names the table and the index as missing, and makes none"; "a collection whose host applied only the declaration of the documents throws SchemaDriftError that names the cache table as missing, and does not make it"; "a collection over a table of an older shape throws SchemaDriftError that names it as stale" (the `embedding_document` of the package before #3134, ba803520, which had a `hash` column); and "after a new shape of the documents table, an apply of both declarations keeps the cache, and the next upsert of the same text calls no model".
- Mutation proof (write-test `mutate.mjs`, mutants in memory, 2026-12-02): 6 of 6 mutants caught. A constructor that applies in place of `check`; a constructor that skips `check`; `cacheDeclaration` folded into `declaration`; a declaration that leaves out the index; a declaration of the older shape of `embedding_document`; and a `cacheDeclaration` of another table than the one that the store reads.
- The statements of `Collection.declaration` equal the statements of the deleted `collectionSchema`, compared as JSON before the commit.
- The other tests arrange their database with `Collection.declaration.apply(database, { rows: 'replace' })` and `Collection.cacheDeclaration.apply(database, { rows: 'keep' })`. "an unchanged text is not embedded again, also by a new collection on the same database file" opens the file a second time with no apply, as a host that applied once at deploy does.
