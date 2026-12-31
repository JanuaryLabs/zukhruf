# @zukhruf/retrieval

This package is the query side of retrieval-augmented generation (RAG). A query goes in. A retrieval result comes out: the best passages, best first, and the failures. An engine retriever, a fusion and a reranker give each passage a score, which is higher for a better passage; a host's source of order only, such as a web search, gives ranked passages with no score ([ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)). The package never cuts a document or writes a vector: elt writes the passages, their vectors with the model identity, and a keyword index ([ADR 0001](./docs/adr/0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md)). A reranker may embed the text of the candidates of a query when that query runs, as a search embeds the query ([ADR 0022](./docs/adr/0022-a-reranker-may-embed-the-text-of-the-candidates-when-the-query-runs.md)).

The port of the package is `Retriever`. A query is a string, or a query bundle with a text for each kind of search ([ADR 0013](./docs/adr/0013-a-query-is-a-string-or-a-query-bundle-with-a-text-for-each-kind-of-search.md)). The engine retrievers read that passage contract with the SQL of SQLite, Postgres or SQL Server. A host can implement `Retriever` over any other source, such as a web search. Composite retrievers fuse retrievers, rerank or rewrite the query, and postprocessors cut, diversify, group, reorder and widen the result.

The package has four entry points. `@zukhruf/retrieval` has the port, the composite retrievers, the fusions and their strategies, the postprocessors and the errors. `@zukhruf/retrieval/sqlite`, `@zukhruf/retrieval/postgres` and `@zukhruf/retrieval/sqlserver` each have the passage store and the engine retrievers of one engine.

The words in these documents have one meaning each. See the glossary in [CONTEXT.md](./CONTEXT.md).

## Use it

```sh
npm install @zukhruf/retrieval @zukhruf/vectors ai zod
```

`@zukhruf/retrieval/sqlserver` runs on the host's mssql, an optional peer: install `mssql` beside the package to use it.

This program writes a small passage contract into an in-memory SQLite database and searches it by meaning. In production, elt writes the contract, and the model is an AI SDK embedding model. Here a stand-in model from `ai/test` counts three words, so the program runs offline.

```ts
import { DatabaseSync } from 'node:sqlite';

import { MockEmbeddingModelV4 } from 'ai/test';
import { z } from 'zod';

import {
  SqliteEmbeddingRetriever,
  SqliteExactSearch,
  SqlitePassageStore,
  SqlitePassageVectors,
} from '@zukhruf/retrieval/sqlite';
import { Vector } from '@zukhruf/vectors';
import { install, toSql } from '@zukhruf/vectors/sqlite';

// A stand-in embedding model, so that the program runs offline: each vector
// counts three words. Give an AI SDK model in its place, such as
// openai.embedding('text-embedding-3-small').
const words = ['key', 'token', 'backup'];
const embedText = (text: string) =>
  words.map(
    (word) =>
      text
        .toLowerCase()
        .split(/\W+/)
        .filter((w) => w === word).length,
  );
const model = new MockEmbeddingModelV4({
  provider: 'toy',
  modelId: 'three-words',
  maxEmbeddingsPerCall: 100,
  doEmbed: async ({ values }) => ({
    embeddings: values.map(embedText),
    warnings: [],
  }),
});

// The passage contract. elt writes it; this program writes it by hand.
const database = new DatabaseSync(':memory:', { allowExtension: true });
install(database); // registers vec_distance_cosine; or load sqlite-vec
database.exec(`
  CREATE TABLE docs_passages (id TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, start INTEGER NOT NULL, "end" INTEGER NOT NULL, text TEXT NOT NULL, product TEXT, year INTEGER);
  CREATE TABLE docs_passage_vectors (id TEXT PRIMARY KEY, vector BLOB NOT NULL, model TEXT NOT NULL);
`);
const documents = [
  [
    'vault-guide',
    'vault',
    2025,
    [
      'Create a new key before you rotate the old key.',
      'Then move each token to the new key.',
      'Keep a backup of the old key for 30 days.',
    ],
  ],
  [
    'vault-faq',
    'vault',
    2024,
    [
      'A token expires after one hour.',
      'Revoke a token when a device is lost.',
    ],
  ],
  ['mail-guide', 'mail', 2025, ['Make a backup of each mailbox every night.']],
] as const;
const insertPassage = database.prepare(
  'INSERT INTO docs_passages VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
);
const insertVector = database.prepare(
  'INSERT INTO docs_passage_vectors VALUES (?, ?, ?)',
);
for (const [source, product, year, sentences] of documents) {
  let start = 0; // offsets count code points
  for (const [seq, sentence] of sentences.entries()) {
    // The passages tile their source: each keeps the space before it.
    const text = seq === 0 ? sentence : ` ${sentence}`;
    const id = `${source}#${seq}`;
    const end = start + [...text].length;
    insertPassage.run(id, source, seq, start, end, text, product, year);
    insertVector.run(
      id,
      toSql(Vector.from(embedText(text))),
      'toy/three-words (3 dimensions)',
    );
    start = end;
  }
}

// The metadata of a passage: the columns of its row beside the passage's own.
const Doc = z.object({ product: z.string(), year: z.number() });
const store = new SqlitePassageStore({
  database,
  passages: 'docs_passages',
  metadata: Doc.parse,
});
const vectors = new SqlitePassageVectors({
  store,
  table: 'docs_passage_vectors',
});
const retriever = new SqliteEmbeddingRetriever({
  search: new SqliteExactSearch(vectors),
  model,
});

const { passages } = await retriever.retrieve('How do I rotate a key?', {
  topK: 3,
});
for (const { passage, score } of passages) {
  console.log(score.toFixed(3), passage.id, passage.text);
}
```

Output:

```
1.000 vault-guide#0 Create a new key before you rotate the old key.
0.707 vault-guide#1  Then move each token to the new key.
0.707 vault-guide#2  Keep a backup of the old key for 30 days.
```

The passages of one source tile it: each keeps its white space, two passages can overlap, and no passage starts after the end of the passages before it. `start` and `end` count code points, and `end` is exclusive ([ADR 0001](./docs/adr/0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md), the amendment of 2026-11-24).

The passage store is the root of the composition. It holds the connection and the passages, and on Postgres and SQL Server the schema of the contract. Each retriever and `ContextWindow` takes the store, or a part that takes it: an embedding retriever takes a vector search over the passage vectors of the store, and a keyword retriever takes a match over the keyword index of the store. So two retrievers of one search read one connection and one contract, as Haystack's retrievers take their `document_store`.

The store's `metadata` reads the metadata of each passage from the other columns of its row, here with a zod schema's `parse`. Its result type `M` types the passages of the store and of every retriever over it, `StoredPassage<M>`, and their filters ([ADR 0015](./docs/adr/0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md)). A row that it refuses fails the call with its error. `metadata: (columns) => columns` keeps every column, untyped. The filter runs as SQL on the columns, so the reader may check, narrow or drop columns, but never rename them or convert their values: after a zod `.transform` that renames `set_id` to `setId` or turns a column into a `Date`, a filter on `metadata.setId` or on a `Date` compiles and fails at run time.

Each program below continues this program: it uses its `database`, `store`, `vectors`, `retriever` and `model`.

## Search passages by meaning

An embedding retriever embeds the query with its AI SDK model and sends one SQL call to the engine. The engine ranks the passages by cosine similarity: `vec_distance_cosine` on SQLite, pgvector's `<=>` on Postgres, `VECTOR_DISTANCE` on SQL Server ([ADR 0003](./docs/adr/0003-an-embedding-retriever-runs-the-vector-search-in-the-sql-of-its-engine-one-query-or-a-batch.md)). The score is `1 - cosine distance`. A tie goes to the smaller passage id. On SQLite, `MemoryExactSearch` ranks in JavaScript instead, with the same scores ("Search SQLite vectors in memory").

An embedding retriever takes a `scoreThreshold`. Each list then keeps only the passages whose score is equal to or more than it, best first. The score is the cosine similarity, from -1 to 1, so the threshold reads one known scale, as Qdrant's `score_threshold` and the `similarity` of Elasticsearch's knn retriever do ([ADR 0019](./docs/adr/0019-a-score-threshold-belongs-to-the-embedding-retriever-or-to-rerank-where-the-scale-of-the-score-is-known.md)). A keyword retriever and a fusion take no threshold: the scale of their scores changes with the engine and with the query. The threshold is an option of the retriever, not of the call, so a `FusionRetriever` never gives it to its other retrievers. A `scoreThreshold` that is not a finite number is a `RangeError`.

```ts
const close = new SqliteEmbeddingRetriever({
  search: new SqliteExactSearch(vectors),
  model,
  scoreThreshold: 0.75,
});
const { passages: closest } = await close.retrieve('How do I rotate a key?');
for (const { passage, score } of closest) {
  console.log(score.toFixed(3), passage.id);
}
```

Output:

```
1.000 vault-guide#0
```

`vault-guide#1` and `vault-guide#2` score 0.707, under the threshold.

An instruction-tuned model, such as Qwen3-Embedding, expects a task instruction before each query and none before a document. Wrap the model for the queries with `embeddingInstructionMiddleware` of `@zukhruf/model-middleware` in the AI SDK's `wrapEmbeddingModel`, which keeps its provider and model id, so the stored vectors still match ([recipe](./docs/recipes/search-with-an-instruction-tuned-model.md)).

The retriever reads the model identity of the stored vectors first. When its query model has another provider or model id, the call fails with `ModelMismatchError` and sends no model call and no search. When the query vector has other dimensions than the stored vectors, the call fails with `DimensionMismatchError` of `@zukhruf/vectors` after the model call and sends no search ([ADR 0010](./docs/adr/0010-an-embedding-retriever-refuses-a-query-model-whose-identity-differs-from-the-stored-vectors.md)). The stand-in model below has no `doEmbed`, so a model call would fail with another error.

```ts
import { ModelMismatchError } from '@zukhruf/retrieval';

const other = new SqliteEmbeddingRetriever({
  search: new SqliteExactSearch(vectors),
  model: new MockEmbeddingModelV4({
    provider: 'openai',
    modelId: 'text-embedding-3-small',
  }),
});
try {
  await other.retrieve('How do I rotate a key?');
} catch (error) {
  if (!(error instanceof ModelMismatchError)) throw error;
  console.log(error.message);
}
```

Output:

```
The query model openai/text-embedding-3-small is not the model of the stored vectors, toy/three-words
```

On Postgres, the store takes a queryable: `Pick<PostgresQueryable, 'query'>` of `@zukhruf/sql/postgres`, one `query(sql, parameters, { signal })` method with positional parameters, `$1` for the first. `NodePostgresQueryable` gives it over a pg pool of the host, and `PostgresJsQueryable` over postgres.js, so the package imports no driver. Each cancels its query on the server when the signal aborts ("Cancel a search").

The vector search is a strategy that the retriever holds, as on SQL Server. `PgvectorExactSearch` compares the query with every vector of its model identity and gives the exact nearest passages, also when the passage vectors have an HNSW index: it orders by `(vector <=> query) + 0`, which no index serves. `HnswSearch` sends `ORDER BY vector <=> query LIMIT topK`, which an HNSW index serves, and the planner walks the index when that is cheaper than reading every vector. It filters as it walks, with pgvector's iterative index scan in strict order, so `topK` passages come back until the walk has visited `hnsw.max_scan_tuples` vectors, 20,000 by default; past that budget it gives fewer, with no error. Two retrievers over one `PostgresPassageVectors` read the same relation ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)).

```ts
import pg from 'pg';

import {
  PgvectorEmbeddingRetriever,
  PgvectorExactSearch,
  PostgresPassageStore,
  PostgresPassageVectors,
} from '@zukhruf/retrieval/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';

const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
const pgStore = new PostgresPassageStore({
  queryable: new NodePostgresQueryable(pool),
  schema: 'rag', // the search_path of the session finds the relations when absent
  passages: 'docs_passages',
  metadata: Doc.parse,
});
const pgVectors = new PostgresPassageVectors({
  store: pgStore,
  table: 'docs_passage_vectors', // rag.docs_passage_vectors
});
const pgRetriever = new PgvectorEmbeddingRetriever({
  search: new PgvectorExactSearch(pgVectors), // or new HnswSearch(pgVectors)
  model,
});

const pgResults = await pgRetriever.retrieve('How do I rotate a key?', {
  topK: 3,
  signal: AbortSignal.timeout(10_000),
});
for (const { passage, score } of pgResults.passages) {
  console.log(score.toFixed(3), passage.id, passage.text);
}
```

Output:

```
1.000 vault-guide#0 Create a new key before you rotate the old key.
0.707 vault-guide#1  Then move each token to the new key.
0.707 vault-guide#2  Keep a backup of the old key for 30 days.
```

## Search SQLite vectors in memory

On SQLite, the embedding retriever holds one of two vector searches over `SqlitePassageVectors` ([ADR 0032](./docs/adr/0032-the-sqlite-embedding-retriever-holds-a-vector-search-in-sql-or-in-memory.md)). Both compare the query with every vector of its model identity, so both are exact.

- `SqliteExactSearch` runs `vec_distance_cosine` in the SQL of SQLite. The host registers that function: it calls `install()` of `@zukhruf/vectors/sqlite`, or loads sqlite-vec. Each query reads every vector from the database again.
- `MemoryExactSearch` reads the vectors of a model identity once, into one `Float32Array`, and compares them in JavaScript. It needs no SQL function. It computes each cosine as `install()` does, so it gives the same passages with the same scores, to the last bit, as `SqliteExactSearch` over `install()`. Over sqlite-vec, which computes in float32, a score can differ in its last digits.

On agent-backlog's index of 6,987 vectors of 1,024 values, a query of 100 passages takes 7.7 ms with `MemoryExactSearch` and 44.5 ms with `SqliteExactSearch` over `install()`, and the 20 ranked lists of the measurement are byte-identical (#8117).

The vectors stay in memory for the life of the search: about rows x dimensions x 4 bytes, 28.6 MB for that index. Before each search, `MemoryExactSearch` reads `PRAGMA data_version` and `total_changes()` of the connection. When either changed since it read the vectors, it reads them again: `data_version` counts the commits of other connections, and `total_changes()` the changes of its own connection. `data_version` is that of the main database, so keep the passage vectors in the main database when another connection writes them. A filter runs in SQL and gives the passages that the search compares; a grouping runs in SQL over every compared passage and its score.

```ts
import { MemoryExactSearch } from '@zukhruf/retrieval/sqlite';

const inMemory = new SqliteEmbeddingRetriever({
  search: new MemoryExactSearch(vectors),
  model,
});
const print = async () => {
  const { passages } = await inMemory.retrieve('How do I rotate a key?', {
    topK: 3,
  });
  for (const { passage, score } of passages) {
    console.log(score.toFixed(3), passage.id, passage.text);
  }
};
await print();

// A write on the connection: the next search reads the vectors again.
const text = ' Rotate the key of a device once a year.';
insertPassage.run(
  'vault-faq#2',
  'vault-faq',
  2,
  69,
  69 + [...text].length,
  text,
  'vault',
  2024,
);
insertVector.run(
  'vault-faq#2',
  toSql(Vector.from(embedText(text))),
  'toy/three-words (3 dimensions)',
);
await print();
```

Output:

```
1.000 vault-guide#0 Create a new key before you rotate the old key.
0.707 vault-guide#1  Then move each token to the new key.
0.707 vault-guide#2  Keep a backup of the old key for 30 days.
1.000 vault-faq#2  Rotate the key of a device once a year.
1.000 vault-guide#0 Create a new key before you rotate the old key.
0.707 vault-guide#1  Then move each token to the new key.
```

A tie goes to the smaller passage id, so `vault-faq#2` comes before `vault-guide#0`.

## Search by keywords

A keyword retriever queries the keyword index that elt writes: FTS5 on SQLite, `tsvector` on Postgres, full-text on SQL Server. A word of the user is never an operator of the engine. SQLite quotes each word as an FTS5 phrase. Postgres reads the text as `to_tsvector` does, so tsquery syntax is text. SQL Server's FREETEXT takes the text whole and has no operators, and CONTAINS quotes each word as a phrase. A query bundle can give it whole keywords in `keywords` (see "Give each search its own text"): each keyword is one phrase in the syntax of the engine, an FTS5 phrase, a `phraseto_tsquery` or a CONTAINS phrase, so `'heart failure'` matches those words side by side and in order, and not "failure of the heart". Its score is higher for a better match on every engine ([ADR 0004](./docs/adr/0004-a-keyword-retriever-queries-the-keyword-index-that-elt-writes.md)). `SqliteBM25Retriever` scores with Lucene's BM25 through `retrieval_bm25`, a native FTS5 function of this package, and takes `k1` and `b` (1.2 and 0.75 when absent); so its connection must allow extensions ([ADR 0034](./docs/adr/0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md); see "Tune BM25 for your corpus" below). How the words match is the `matching` of the retriever, a match of its own engine over the keyword index of that engine ([ADR 0018](./docs/adr/0018-each-keyword-retriever-matches-in-the-strongest-form-of-its-engine.md), [ADR 0027](./docs/adr/0027-a-keyword-retriever-holds-a-match-of-its-engine-over-its-keyword-index.md)): `AndMatch`, `OrMatch` or `CommonTermsMatch` over a `SqliteKeywordIndex`, `AllWords` or `DropMostFrequent` over a `PostgresKeywordIndex`, since Postgres has no OR, and `FreeText`, `ContainsAll` or `ContainsAny` over a `SqlServerKeywordIndex`. A match is required: it holds its index, so the retriever has no default. The measured best form of each engine follows. On SQL Server it is `FreeText`, its own natural-language form: a text goes whole to `FREETEXTTABLE`, which word-breaks it, adds the inflections of its words, ORs them and ranks with BM25, so CONTAINS syntax in it is text, and each keyword is a `FORMSOF(INFLECTIONAL, "…")` phrase of an `ISABOUT`, which a passage that holds any keyword matches. With no filter, when the passages are the table of the index, the engine stops ranking at `topK` (`top_n_by_rank`); with a filter, or passages that are a view, it ranks every match, because that cut comes before the join and the filter. Which passages of a tie at the cut survive follows the engine. On Postgres it is `DropMostFrequent`, with a `dropTokensThreshold` of 10 when absent (Meilisearch `matchingStrategy: 'frequency'`, Typesense `drop_tokens_threshold`): the AND of the lexemes of the text, as `to_tsvector` reads it, and while fewer than 10 passages match, the AND without the most frequent lexeme, by `pg_stats` of the column; a passage scores the lexemes it holds plus `ts_rank(…, 33)`. Through the retriever it gives nDCG@10 0.518 on SciFact, 0.295 on NFCorpus and 0.430 on TREC-COVID (AND 0.070, 0.206, 0.270), with a TREC-COVID p95 of 51 ms. On SQLite it is `CommonTermsMatch` with a `cutoffFrequency` of 20,000 (Elasticsearch `cutoff_frequency`, Lucene `CommonTermsQuery`): a word in more than 20,000 passages only adds to the score of the passages that rarer words find, a query of only such words runs as their AND, and a word that no passage holds is left out. A `cutoffFrequency` under 1 is a share of the passages. Below 20,000 passages it is plain OR. Through the retriever, with porter, these figures were measured with FTS5's `bm25()`, before ADR 0034: nDCG@10 0.686 on SciFact, 0.317 on NFCorpus and 0.545 on TREC-COVID (OR 0.585), and on TREC-COVID repeated four times (685,328 passages) a p95 of 200 to 247 ms against OR's 1,190 ms. At the defaults, `retrieval_bm25` changes the quality significantly on none of the six sets that [ADR 0034](./docs/adr/0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md) measured (SciFact 0.6835 against 0.6863 with `bm25()`, p 0.48), and a query costs the same (4.36 ms against 4.50 ms median on SciFact). OR alone has no bound, and `node:sqlite` cannot stop a running statement.

On SQLite the index is an FTS5 table whose external content is a keywords table, kept in step by triggers. The passages view gives the `rowid` of that table, and the retriever joins the passages on it ([ADR 0004](./docs/adr/0004-a-keyword-retriever-queries-the-keyword-index-that-elt-writes.md), the amendment of 2026-11-24).

```ts
import {
  AndMatch,
  CommonTermsMatch,
  SqliteBM25Retriever,
  SqliteKeywordIndex,
} from '@zukhruf/retrieval/sqlite';

// elt writes the keyword index: a keywords table with the rowid of each
// passage, and an FTS5 table with it as external content, kept in step by
// triggers. This program fills both once from the passages.
database.exec(`
  CREATE TABLE docs_keywords (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, source TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL);
  CREATE VIRTUAL TABLE docs_passages_fts USING fts5(text, content = 'docs_keywords');
  INSERT INTO docs_keywords SELECT rowid, id, source, seq, text FROM docs_passages;
  INSERT INTO docs_passages_fts (docs_passages_fts) VALUES ('rebuild');
`);

const index = new SqliteKeywordIndex({ store, table: 'docs_passages_fts' });
const keywords = new SqliteBM25Retriever({
  matching: new CommonTermsMatch(index, { cutoffFrequency: 20_000 }),
});
const everyWord = new SqliteBM25Retriever({ matching: new AndMatch(index) });

for (const search of [keywords, everyWord]) {
  const { passages } = await search.retrieve('backup mailbox');
  console.log(
    passages.map(({ passage, score }) => `${passage.id} ${score.toFixed(3)}`),
  );
}
```

Output:

```
[ 'mail-guide#0 1.188', 'vault-guide#2 0.433' ]
[ 'mail-guide#0 1.188' ]
```

On Postgres the query has to use the text search configuration of the index. `PostgresKeywordIndex` takes it beside the column, `{ store, column, configuration }`, `'english'` when absent, as Haystack's `language`, LlamaIndex's `text_search_config` and LangChain's `tsv_lang` do. The configuration is a parameter of the statement, never SQL.

```ts
import {
  DropMostFrequent,
  PgvectorKeywordRetriever,
  PostgresKeywordIndex,
} from '@zukhruf/retrieval/postgres';

const pgKeywords = new PgvectorKeywordRetriever({
  matching: new DropMostFrequent(
    new PostgresKeywordIndex({
      store: pgStore,
      column: 'keywords', // GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED
      configuration: 'simple', // keeps stop words and does not stem
    }),
  ),
});
console.log(
  (await pgKeywords.retrieve('backup mailbox')).passages.map(
    ({ passage }) => passage.id,
  ),
);
await pool.end();
```

Output:

```
[ 'mail-guide#0' ]
```

## Tune BM25 for your corpus

`SqliteBM25Retriever` scores with Lucene's BM25, and BM25 has two settings, `k1` and `b`. The retriever takes both. When they are absent, they are 1.2 and 0.75, the defaults of Lucene's `BM25Similarity`, which every engine keeps ([ADR 0034](./docs/adr/0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md)).

- **`k1` sets how fast a repeated term stops adding to the score.** A passage that holds a term more often scores more, but each repeat adds less. A small `k1` stops the gain early; 0 scores only whether the passage holds the term. It is a finite number of 0 or more.
- **`b` sets how much a long passage is pulled down.** With 0 the length of a passage does not change its score; with 1 the score is fully normalized by the length. It is from 0 to 1.

A value out of its range is a `RangeError` when the retriever is made. This program continues the one of "Search by keywords": it scores the same query with the defaults and with `b: 0.3`.

```ts
import { OrMatch } from '@zukhruf/retrieval/sqlite';

const lucene = new SqliteBM25Retriever({ matching: new OrMatch(index) });
const tuned = new SqliteBM25Retriever({
  matching: new OrMatch(index),
  k1: 1.2,
  b: 0.3, // a long passage loses less of its score
});

for (const search of [lucene, tuned]) {
  const { passages } = await search.retrieve('key');
  console.log(
    passages.map(({ passage, score }) => `${passage.id} ${score.toFixed(3)}`),
  );
}
```

Output:

```
[ 'vault-guide#0 0.410', 'vault-guide#1 0.320', 'vault-guide#2 0.291' ]
[ 'vault-guide#0 0.424', 'vault-guide#1 0.317', 'vault-guide#2 0.305' ]
```

`vault-guide#0` and `vault-guide#2` have 10 words, more than the mean passage, so with `b: 0.3` they score more. `vault-guide#1` has 8, fewer than the mean, so it scores less.

Choose `k1` and `b` from a measurement on queries of your own, and never take another fixed setting on trust. ADR 0034 measured both on six sets with nDCG@10 and a paired randomization test:

- **Another fixed setting can lose.** Anserini's default, `k1: 0.9` and `b: 0.4`, is significantly worse than 1.2 and 0.75 on three of the six sets.
- **A setting chosen on your own queries can gain.** On agent-backlog's search, `k1` and `b` chosen on held-out queries (2-fold cross-validation over 10 seeded splits) give nDCG@10 0.4904, against 0.4516 with FTS5's `bm25()`: +0.039, p 0.027. agent-backlog then measured a 5 × 4 grid on its dev queries after the release and kept 1.2 and 0.75: the best point raised nDCG@10 by 0.018 but lowered Success@5 and RR@10, the measures of a lookup (agent-backlog #8567, 2026-12-16).

The [recipe](./docs/recipes/tune-bm25-k1-and-b-for-your-corpus.md) chooses `k1` and `b` for a corpus on held-out queries.

A match over an FTS5 table of more than one column can weight its columns, as FTS5's `bm25(index, w1, w2, …)` does: its hits give `weights`, one for each column in column order, and a missing one is 1. A hit in a column counts as that column's weight in the frequency of its phrase, and the length of the passage stays the tokens of every column. A host match that ranks a title hit above a body hit over `fts5(title, body)` gives `{ ...hits, weights: [3, 1] }`. A weight that is not a finite number of 0 or more is a `RangeError`, and more weights than columns is an error of the statement ([ADR 0035](./docs/adr/0035-a-sqlite-match-states-per-column-weights-and-retrieval-bm25-applies-them-as-fts5-does.md)). The built-in matches give no weights.

The score comes from `retrieval_bm25`, a native FTS5 function of this package. `SqliteKeywordIndex` loads it into the connection of its store, so the host has a duty:

- **Open each connection that a `SqliteKeywordIndex` is built on with `allowExtension: true`**: `new DatabaseSync(path, { allowExtension: true })`. Without it, `SqliteKeywordIndex` throws a `TypeError`, and there is no fallback to `bm25()`. A read-only connection can load it too: `open(path, { readOnly: true, allowExtension: true })` of `@zukhruf/sqlite-open` loads the library and still refuses a write.
- **A host under Node's permission model (`--permission`) cannot load an extension**, so it cannot use `SqliteKeywordIndex`.

## Search SQL Server

`@zukhruf/retrieval/sqlserver` needs SQL Server 2025 or Azure SQL for `VECTOR` and `VECTOR_DISTANCE`, and Full-Text Search for the keyword retriever. The store takes a queryable, `Pick<SqlServerQueryable, 'query'>` of `@zukhruf/sql/sqlserver`, with named parameters, `@p0` for the key `p0`, as the SQL Server store of `@zukhruf/model-middleware` does. `MssqlDataSource` gives it, so the package imports no driver.

```ts
import {
  ApproximateSearch,
  ExactSearch,
  FreeText,
  SqlServerEmbeddingRetriever,
  SqlServerKeywordIndex,
  SqlServerKeywordRetriever,
  SqlServerPassageStore,
  SqlServerPassageVectors,
} from '@zukhruf/retrieval/sqlserver';
import { MssqlDataSource } from '@zukhruf/sql/mssql';

await using dataSource = new MssqlDataSource({
  server: 'localhost',
  database: 'app',
  user: 'app',
  password: process.env['SQLSERVER_PASSWORD'],
});
const msStore = new SqlServerPassageStore({
  queryable: dataSource,
  schema: 'rag', // the default schema of the user when absent
  passages: 'docs_passages',
  metadata: Doc.parse,
});
const msVectors = new SqlServerPassageVectors({
  store: msStore,
  table: 'docs_passage_vectors', // [rag].[docs_passage_vectors]
});
const msMeaning = new SqlServerEmbeddingRetriever({
  model,
  search: new ExactSearch(msVectors),
});
const msKeywords = new SqlServerKeywordRetriever({
  matching: new FreeText(
    new SqlServerKeywordIndex({
      store: msStore,
      table: 'docs_passages', // the table with the full-text index on [text]
    }),
  ),
});

console.log(
  (
    await msMeaning.retrieve('How do I rotate a key?', { topK: 3 })
  ).passages.map(({ passage }) => passage.id),
);
console.log(
  (await msKeywords.retrieve('backup mailbox')).passages.map(
    ({ passage }) => passage.id,
  ),
);
await connection.close();
```

Output:

```
[ 'vault-guide#0', 'vault-guide#1', 'vault-guide#2' ]
[ 'mail-guide#0', 'vault-guide#2' ]
```

- **The vector search is a strategy that the retriever holds.** `ExactSearch` runs `VECTOR_DISTANCE` over every vector of the identity of the query and uses no index; it works on every engine with the `VECTOR` type. `ApproximateSearch` runs `SELECT TOP … WITH APPROXIMATE` over `VECTOR_SEARCH`, which walks a DiskANN vector index, and filters while it searches, so `topK` passages come back when `topK` pass the filter. Two retrievers over one `SqlServerPassageVectors` read the same relation, so they can be fused or compared ([ADR 0026](./docs/adr/0026-the-sql-server-embedding-retriever-holds-a-vector-search-exact-or-approximate.md)).
- **`ApproximateSearch` needs a DiskANN vector index of version 3 on a base table.** Azure SQL Database, SQL database in Microsoft Fabric and Azure SQL Managed Instance on the Always-up-to-date policy build that version. The passage vectors must then be a table, not a view, with the index on `[vector]`: `CREATE VECTOR INDEX … ON rag.docs_passage_vectors ([vector]) WITH (METRIC = 'cosine', TYPE = 'DiskANN')`. On SQL Server 2025 the search rejects with `ApproximateSearchUnavailableError`. On a table of a few hundred rows the index stays a kNN index and the engine scans every vector: the answer is the same.

  ```ts
  const msNearest = new SqlServerEmbeddingRetriever({
    model,
    search: new ApproximateSearch(msVectors),
  });
  ```

- **A tie of distance at the cut of `topK` may keep another passage under `ApproximateSearch` than under `ExactSearch`.** SQL Server orders the approximate search by the distance alone, and the package orders a tie by the passage id in binary order after it.
- **Ids, sources and model identities compare in binary**, `Latin1_General_100_BIN2`, so `A` is not `a` and a tie orders as on SQLite and Postgres, whatever the collation of the database is. A filter compares in the collation of its column, usually case-insensitive.
- **The keyword index is a table.** `FREETEXTTABLE` and `CONTAINSTABLE` read a full-text index of a base table, never of a view, so the `table` of `SqlServerKeywordIndex` names the table whose full-text key is the passage id; the passages can be a view over it ([ADR 0004](./docs/adr/0004-a-keyword-retriever-queries-the-keyword-index-that-elt-writes.md)), and then the search ranks every match, since a cut before the join would drop passages. The score is `RANK`, from 0 to 1000 ([Limit search results with RANK](https://learn.microsoft.com/en-us/sql/relational-databases/search/limit-search-results-with-rank)).
- **Make the index with `STOPLIST = OFF`.** With the system stoplist, a stop word or a single letter in a CONTAINS `AND` query gives no passages. A word of punctuation only is dropped from the query, because SQL Server reads it as a stop word under every stoplist.
- **A query of more than 4,000 characters of condition fails** with SQL Server's error 4110: the driver binds the text as `NVARCHAR(MAX)`, which `FREETEXTTABLE` and `CONTAINSTABLE` refuse.

## Combine searches

`FusionRetriever` takes its retrievers by name, each with its weight: `retrievers: { [name]: { retriever, weight? } }`, as the `retrievers` of Elasticsearch's rrf and linear retrievers. It asks each retriever for `rankWindowSize` passages, fuses the lists on `Passage.id`, or on the group when every retriever groups ([Fuse grouped searches](#fuse-grouped-searches)), in the order of the names, and gives the best `topK`, each with its fused score ([ADR 0020](./docs/adr/0020-a-fusion-is-a-rank-fusion-or-a-score-fusion-over-ids-with-a-normalizer-for-each-list-and-a-combination.md), [ADR 0014](./docs/adr/0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)). The fusion gets one input for each retriever, with its name and its weight. A weight is 1 when absent. A weight is a finite number of 0 or more, and at least one weight is above 0, as Haystack, Elasticsearch and LangChain require; else the `FusionRetriever` throws a `RangeError` that names the retriever when it is made ([ADR 0007](./docs/adr/0007-reciprocal-rank-fusion-is-the-default-fusion-with-k-60-and-ranks-from-1.md), the amendment of 2026-11-25). A weight of 0 gives its retriever no part in a score. A retriever that did not answer gives the fusion an empty list. A record of no retriever and a name that holds `:` do not compile; a record typed by `string` gets a `RangeError` for them at construction. `rankWindowSize` is the `topK` of the call when absent, and a `rankWindowSize` smaller than that `topK` is a `RangeError`. This program uses `keywords` of "Search by keywords".

```ts
import { FusionRetriever, ScoreFusion, minMax, sum } from '@zukhruf/retrieval';

const hybrid = new FusionRetriever({
  retrievers: { meaning: { retriever }, keywords: { retriever: keywords } },
  rankWindowSize: 50,
});
const scaled = new FusionRetriever({
  retrievers: {
    meaning: { retriever, weight: 0.75 },
    keywords: { retriever: keywords, weight: 0.25 },
  },
  fusion: new ScoreFusion({ normalizer: minMax(), combination: sum() }),
});

for (const search of [hybrid, scaled]) {
  const { passages } = await search.retrieve('rotate the old key', {
    topK: 3,
  });
  console.log(
    passages.map(({ passage, score }) => `${passage.id} ${score.toFixed(4)}`),
  );
}
```

Output:

```
[
  'vault-guide#0 0.0328',
  'vault-guide#1 0.0320',
  'vault-guide#2 0.0320'
]
[
  'vault-guide#0 1.0000',
  'vault-guide#2 0.0821',
  'vault-guide#1 0.0000'
]
```

`hybrid` has no `fusion`, so it fuses with `new RankFusion()`: reciprocal rank fusion with k 60 and ranks from 1. `vault-guide#0` is first in both lists, so it gets `1/61 + 1/61`. `scaled` has no `rankWindowSize`, so each retriever gives 3 passages. Min-max scaling gives the best passage of a list 1 and the worst 0, and a list whose scores are all equal gives 1.

A fusion is a rank fusion or a score fusion, after MongoDB's `$rankFusion` and `$scoreFusion` ([ADR 0020](./docs/adr/0020-a-fusion-is-a-rank-fusion-or-a-score-fusion-over-ids-with-a-normalizer-for-each-list-and-a-combination.md)):

- **`RankFusion` reads the order of each list only.** A rank normalizer gives each place its score, and a combination joins the weighted scores of an id. With no options it is reciprocal rank fusion, `reciprocalRank({ k: 60 })` and `sum()`, as `$rankFusion` is.
- **`ScoreFusion` reads the scores.** A score normalizer rescales each list from the statistics of its scores, `ListScores { min, max, mean, std, l2 }`, and a combination joins the weighted scores of an id. It takes both, with no default, because the leaders split on both: MongoDB `avg`, Elasticsearch and Qdrant `sum`, OpenSearch `arithmetic_mean`.

The package ships these strategies. A host writes its own as an object with `normalize` or `combine`.

| Strategy                | Kind             | Score                                                                                                         |
| ----------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `reciprocalRank({ k })` | rank normalizer  | `1 / (k + rank)`, ranks from 1; `k` is 60 when absent, and an integer of 1 or more                            |
| `minMax()`              | score normalizer | `(s - min) / (max - min)`; 1 when every score of the list is equal                                            |
| `distributionBased()`   | score normalizer | `(s - (mean - 3σ)) / ((mean + 3σ) - (mean - 3σ))`, with the population σ, not clipped; 0.5 when σ is 0        |
| `none()`                | score normalizer | `s`, as it is                                                                                                 |
| `sum()`                 | combination      | `Σ w·s` (CombSUM)                                                                                             |
| `max()`                 | combination      | the greatest `w·s` (CombMAX), so a weight of 0 gives 0 (#5585)                                                |
| `arithmeticMean()`      | combination      | `Σ w·s / Σ w` over the inputs that hold the id; 0 when `Σ w` is 0, as OpenSearch's `arithmetic_mean` gives it |

A retriever that gives an order only, such as a host's web search, gives ranked passages, with no score ([ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)). A `RankFusion` fuses its list beside a scored one by their order. Under a `ScoreFusion`, each retriever must give scored passages, or the `FusionRetriever` does not compile, as MongoDB's `$scoreFusion` refuses an input pipeline that gives no score. A missing score taken as 0, as LlamaIndex, Haystack and Eino take it, would tie every passage of that list with the best scored passage. A `ScoreFusion` refuses a score that is not finite with a `TypeError` that names the id and its input, and the core refuses a normalized or a fused score that is not finite, so a host strategy that gives NaN fails at once.

A fusion fuses ids, not passages, as Elasticsearch, OpenSearch and Qdrant do. So a host that holds only ids and scores calls `fuse` itself, as `@zukhruf/mteb` does for MTEB's hybrid search (#5400). Each input has a `name`, which every error names, its `docs`, best first, and its `weight`. This program fuses two lists on one scale with the greatest weighted score of each id (#5585), then with a host normalizer that divides each score by the L2 norm of its list, as Elasticsearch's `l2_norm` does, and the arithmetic mean.

```ts
import {
  type FusionInput,
  type ScoreDoc,
  type ScoreNormalizer,
  arithmeticMean,
  max,
  none,
} from '@zukhruf/retrieval';

const inputs: FusionInput<ScoreDoc>[] = [
  {
    name: 'labels',
    weight: 1,
    docs: [
      { id: 'd1', score: 0.9 },
      { id: 'd2', score: 0.5 },
    ],
  },
  {
    name: 'trials',
    weight: 2,
    docs: [
      { id: 'd2', score: 0.3 },
      { id: 'd3', score: 0.2 },
    ],
  },
];

const greatest = new ScoreFusion({ normalizer: none(), combination: max() });
console.log(greatest.fuse(inputs));

const byNorm: ScoreNormalizer = { normalize: (score, list) => score / list.l2 };
const averaged = new ScoreFusion({
  normalizer: byNorm,
  combination: arithmeticMean(),
});
console.log(averaged.fuse(inputs));
```

Output:

```
[
  { id: 'd1', score: 0.9 },
  { id: 'd2', score: 0.6 },
  { id: 'd3', score: 0.4 }
]
[
  { id: 'd1', score: 0.8741572761215378 },
  { id: 'd2', score: 0.7165811732847732 },
  { id: 'd3', score: 0.5547001962252291 }
]
```

Under `max()`, `d2` gets 0.6, the 0.3 of `trials` times its weight 2, which is more than its 0.5 of `labels`; a sum would give it 1.1. `arithmeticMean()` divides by the weights of the inputs that hold the id, so `d3`, which only `trials` holds, keeps its normalized score, 0.555.

The retrievers run at once, and the call answers with the retrievers that answered ([ADR 0014](./docs/adr/0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md)):

- **A retriever that throws an error of a class in its `unavailable` list is left out**, and `failures` holds that error by the retriever's name, as Elasticsearch's `skip_unavailable` skips a cluster. A host's retriever lists the host's own classes, for HTTP 503 or 429, a timeout of its own or a refusal, and an empty list when no error means it ([Name the errors of your own source](#name-the-errors-of-your-own-source), [ADR 0037](./docs/adr/0037-a-retriever-declares-the-error-classes-that-mean-its-source-did-not-answer.md)).
- **An engine retriever whose database did not answer is left out too.** On SQL Server it lists `SqlServerDatabaseNotReachableError` and `SqlServerConnectionClosedError` of `@zukhruf/sql/sqlserver`, and on Postgres `PostgresConnectionClosedError` of `@zukhruf/sql/postgres`. A Postgres that a connect does not reach gives the driver's own error, which rejects the call. When every retriever reads the database that is down, the call throws `NoRetrieverAnsweredError` with each error in `failures`.
- **A retriever whose model call failed is left out too.** Each class that calls a model rejects with `ModelUnavailableError`, which it lists in `unavailable`, when the call is refused or gets no answer, when it has no key and when the provider does not know the model ([ADR 0036](./docs/adr/0036-a-failed-model-call-makes-the-retriever-that-made-it-unavailable.md)). So a hybrid search answers by words while the embedding service is down. Read `failures`, and tell the user what is missing.
- **A fusion inside a fusion names its failures by path**: `literature:pubmed` is the retriever `pubmed` of the retriever `literature`, as Elasticsearch writes `cluster:index`. So a name holds no `:`.
- **When no retriever answered, the call throws `NoRetrieverAnsweredError`.** A fusion lists it in `unavailable`, so a fusion that got no answer is an unavailable retriever of the fusion above it. An empty list would read as "nothing found".
- **Any other error is a bug.** It aborts the signal of every other retriever, with the error as the reason, as Go's `errgroup.WithContext` cancels with its cause, and the call rejects with it when every other retriever has settled ([ADR 0029](./docs/adr/0029-a-fan-out-rejects-only-when-every-search-has-settled.md)).
- **When the caller aborts, the call rejects with the signal's reason when every retriever has settled.** A retriever that ignores its signal keeps the call pending until it ends; the [recipe](./docs/recipes/make-your-own-retriever-store-or-session-stop-when-the-signal-aborts.md) makes a retriever of your own stop on the signal.

`MultiQueryRetriever` asks a language model for `queryCount` other versions of the query, 4 when absent. It searches the query and each version, and fuses the lists as the inputs `query`, `version 1` … `version n`, each with a weight of 1, with `new RankFusion()` when it has no `fusion` ([ADR 0008](./docs/adr/0008-a-search-is-composed-of-retrievers-that-wrap-retrievers-and-a-list-of-postprocessors.md)). It searches a query bundle as the caller gives it, first, and each version as a plain string, so its retriever takes a plain query ([ADR 0013](./docs/adr/0013-a-query-is-a-string-or-a-query-bundle-with-a-text-for-each-kind-of-search.md)). It gives scored passages, the fused scores, and its retriever follows the rule of `FusionRetriever`: any retriever under a `RankFusion`, a scored one under a `ScoreFusion`. The searches run at once as the retrievers of a `FusionRetriever` do: an error of one search aborts the others with the error as the reason, and on that error and on the caller's abort the call rejects when every search has settled. It goes on after no failed search, an unavailable retriever's too: every search reads the one retriever, so the call rejects with it. A failed call of its language model rejects with `ModelUnavailableError` ([ADR 0036](./docs/adr/0036-a-failed-model-call-makes-the-retriever-that-made-it-unavailable.md)). This program continues the one above.

```ts
import { MockLanguageModelV4 } from 'ai/test';

import { MultiQueryRetriever } from '@zukhruf/retrieval';

// A stand-in language model that writes the versions of the query. Give an
// AI SDK model in its place, such as openai('gpt-5-mini').
const languageModel = new MockLanguageModelV4({
  doGenerate: async () => ({
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          queries: [
            'replace a key',
            'key rotation',
            'new key',
            'token of a key',
          ],
        }),
      },
    ],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  }),
});

// The query and the 4 versions that the model writes: 5 lists, which
// new RankFusion() fuses.
const expanded = new MultiQueryRetriever({
  retriever: hybrid,
  model: languageModel,
});
const found = await expanded.retrieve('rotate a key', { topK: 3 });
console.log(
  found.passages.map(
    ({ passage, score }) => `${passage.id} ${score.toFixed(4)}`,
  ),
);
```

Output:

```
[
  'vault-guide#1 0.0809',
  'vault-guide#2 0.0796',
  'vault-guide#0 0.0656'
]
```

`HydeRetriever { retriever, model }` asks the language model for a passage that answers the `query`, and gives that passage to the embedding search only, as `customEmbeddings: [passage]`. The `query` and the `keywords` stay, so a reranker below it still ranks against the question. Its retriever takes any query bundle: a host source that needs its own field is fused beside it, `new FusionRetriever({ retrievers: { issues: { retriever: new IssueRetriever() }, hyde: { retriever: new HydeRetriever({ retriever: embeddings, model }) } } })`, since only an embedding search reads the passage ([ADR 0013](./docs/adr/0013-a-query-is-a-string-or-a-query-bundle-with-a-text-for-each-kind-of-search.md)). The passage replaces any `customEmbeddings` of the caller, so the embedding search reads the passage alone, as LangChain's [`HydeRetriever`](https://raw.githubusercontent.com/langchain-ai/langchainjs/main/libs/langchain-classic/src/retrievers/hyde.ts) and Haystack's [HyDE recipe](https://docs.haystack.deepset.ai/docs/hypothetical-document-embeddings-hyde) do; LlamaIndex's [`HyDEQueryTransform`](https://raw.githubusercontent.com/run-llama/llama_index/main/llama-index-core/llama_index/core/indices/query/query_transform/base.py) keeps them by default (`include_original=True`). A `HydeRetriever` gives the kind of passage that its retriever gives: scored over an engine, ranked over a host's retriever of order only ([ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)).

### Name the errors of your own source

Every retriever has `unavailable`: the error classes that mean "this source did not answer, go on without it". Throw your own error, with the fields that its reader needs, and list its class; an abstract class stands for each of its subclasses. A retriever without the list does not compile, and neither does a list with `Error` or `TypeError`, which would hide a bug. A class in the list needs `override readonly name = '…Error'` or `'…Exception'`: without `readonly`, or set in the constructor, the name has the type `string` and the list does not compile. From JavaScript, a retriever, postprocessor or store without the list is a `TypeError` when the composite is made.

```ts title="name-your-errors.ts"
import {
  FusionRetriever,
  type Passage,
  type RetrievalResult,
  type Retriever,
} from '@zukhruf/retrieval';

class ThrottledError extends Error {
  override readonly name = 'ThrottledError';
  readonly retryAfter: number;

  constructor(retryAfter: number) {
    super(`The source asks to wait ${retryAfter} ms`);
    this.retryAfter = retryAfter;
  }
}

class Papers implements Retriever<string, Passage> {
  readonly unavailable = [ThrottledError];

  async retrieve(): Promise<RetrievalResult<Passage>> {
    throw new ThrottledError(5000); // the source answered HTTP 429
  }
}

const notes: Retriever<string, Passage> = {
  unavailable: [], // no error of this source means that it did not answer
  retrieve: async () => ({
    passages: [
      {
        passage: {
          id: 'note-1',
          text: 'Rotate the old key.',
          source: 'note-1',
          metadata: {},
        },
      },
    ],
    failures: new Map(),
  }),
};

const search = new FusionRetriever({
  retrievers: {
    papers: { retriever: new Papers() },
    notes: { retriever: notes },
  },
});
const { passages, failures } = await search.retrieve('rotate the old key');
console.log(passages.map(({ passage }) => passage.id));
for (const [name, error] of failures) {
  if (error instanceof ThrottledError)
    console.log(`${name}: ask again in ${error.retryAfter} ms`);
}
```

Output:

```
[ 'note-1' ]
papers: ask again in 5000 ms
```

A retriever that calls another one lists the classes of that one too. A postprocessor and a passage store of your own have the same required list: `PostprocessingRetriever` lists the classes of its retriever and of each postprocessor, and `ContextWindow` those of its store, so a fusion leaves out a retriever whose postprocessor or store is down. When you run one of them yourself, `isUnavailableError(error, source)` makes the decision that a fusion makes ([ADR 0037](./docs/adr/0037-a-retriever-declares-the-error-classes-that-mean-its-source-did-not-answer.md)).

When the queryable that you give an engine throws a class of your own for a database that is down, wrap the retriever and list the class there:

```ts
const keywords: Retriever<QueryType, StoredPassage> = {
  unavailable: [...engine.unavailable, DatabaseDownError],
  retrieve: (query, options) => engine.retrieve(query, options),
};
```

## Rerank and post-process the results

`RerankRetriever { retriever, model, rankWindowSize?, topN?, scoreThreshold? }` reranks the passages of its retriever with an AI SDK reranking model, as Elasticsearch's `text_similarity_reranker` retriever reranks a child retriever and LangChain's `ContextualCompressionRetriever` runs a reranker over its base retriever ([ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)). Its retriever may give an order only. Each passage that the model ranks gets the relevance of the model as its score, best first, so a `RerankRetriever` gives scored passages over any retriever. A passage that the model leaves out, past `topN`, is dropped. The call gives the best `topK` of the rest; "Rerank a window of candidates" asks the retriever for more than that.

`PostprocessingRetriever` runs a list of postprocessors, in order, on the result of its retriever ([ADR 0008](./docs/adr/0008-a-search-is-composed-of-retrievers-that-wrap-retrievers-and-a-list-of-postprocessors.md)). Each postprocessor gets the list of the one before it, the `query` of the query bundle (the information need, a string) and the abort signal of the call. It gives the kind of passage that its retriever gives, and each postprocessor takes that kind: over a `RerankRetriever` the list stays scored. The call gives the first `topK` passages of the last postprocessor. This program continues the one of "Combine searches".

```ts
import { MockRerankingModelV4 } from 'ai/test';

import {
  Collapse,
  ContextWindow,
  LongContextReorder,
  MaximalMarginalRelevance,
  PostprocessingRetriever,
  RerankRetriever,
} from '@zukhruf/retrieval';

// A stand-in reranking model: the relevance is the share of the query's words
// in the text. Give an AI SDK reranking model in its place, such as
// cohere.reranking('rerank-v3.5').
const rerankingModel = new MockRerankingModelV4({
  doRerank: async ({ documents, query, topN }) => {
    const asked = query.toLowerCase().split(/\W+/).filter(Boolean);
    return {
      ranking: documents.values
        .map((text, index) => {
          const said = String(text).toLowerCase().split(/\W+/);
          const share =
            asked.filter((word) => said.includes(word)).length / asked.length;
          return { index, relevanceScore: share };
        })
        .toSorted((a, b) => b.relevanceScore - a.relevanceScore)
        .slice(0, topN),
    };
  },
});

const search = new PostprocessingRetriever({
  retriever: new RerankRetriever({
    retriever: hybrid,
    model: rerankingModel,
    topN: 20,
    scoreThreshold: 0.2, // keeps a relevance of 0.2 or more
  }),
  postprocessors: [
    new MaximalMarginalRelevance({ model, lambda: 0.5, topK: 4 }), // lambda 1 = relevance only
    new Collapse({ field: 'source', size: 1 }), // one passage for each source
    new ContextWindow({ store, windowSize: 1 }), // the store of the retrievers
    new LongContextReorder(),
  ],
});

const widened = await search.retrieve('rotate the old key backup', {
  topK: 10,
  includeVectors: true, // MaximalMarginalRelevance compares the vectors
});
for (const { passage, score } of widened.passages) {
  console.log(
    score.toFixed(2),
    passage.id,
    `[${passage.start}, ${passage.end})`,
    passage.text,
  );
}
```

Output:

```
0.20 mail-guide#0 [0, 42) Make a backup of each mailbox every night.
0.80 vault-guide#2 [47, 126)  Then move each token to the new key. Keep a backup of the old key for 30 days.
```

The score of each passage is the relevance of the reranking model. `RerankRetriever` keeps a passage only when that relevance is equal to or more than its `scoreThreshold`, 0.2 here: the threshold reads the scale of its model, as the `score_threshold` of Haystack's rankers does ([ADR 0019](./docs/adr/0019-a-score-threshold-belongs-to-the-embedding-retriever-or-to-rerank-where-the-scale-of-the-score-is-known.md)). `Collapse` keeps the first passage of each source, in the order of the list: a list is best first, so the first passage of a source is its best. It reads no score, so it keeps the order in which `MaximalMarginalRelevance` picked the passages, as Elasticsearch's `collapse` keeps the top hit of each key in the order of the search's sort ([ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md)). A `Collapse` keeps the field as written, and its `postprocess` takes only passages that have that field, so the list checks the field against the passages of its retriever: over an engine of `z.infer<typeof Doc>`, `new Collapse({ field: 'metadata.prodcut' })` does not compile, while a key of the metadata, a stored field such as `seq`, and `new Collapse()` (the `source`) do; over a store whose `metadata` is the bag `(columns) => columns`, any key compiles. Over a live retriever, name the passage type, `new Collapse<Passage<z.infer<typeof Doc>>>({ field: 'metadata.product' })`: without a type argument a `Collapse` is one of stored passages. A composition generic over its passage type holds a `Collapse` too: in a class of `P extends Passage<{ doi?: string }>`, `new Collapse<P, 'metadata.doi'>({ field: 'metadata.doi' })` compiles and a key of no metadata of `P` does not, and the class names the retrievers of its `FusionRetriever` by `FusionRetrieverOptions<Q, P, F, K, I>['retrievers']`. The check of a `Collapse` without a type argument needs a metadata type with at least one key: over passages whose metadata is `{}`, any key compiles ([ADR 0033](./docs/adr/0033-a-collapse-checks-its-field-by-a-constraint-of-postprocess-so-a-generic-composition-holds-one.md)). `ContextWindow` takes the `M` of its store, so the store of another typed `M` does not compile; the bag store compiles, since every `M` is a bag, and it does no harm: a window keeps the passage's own metadata. `ContextWindow` widens `vault-guide#2` to the passages of its source from `seq - 1` to `seq + 1`: its text is the exact part of the source from the `start` to the `end` of the window, because the passages of a source tile it. A window whose passages leave a gap fails with `PassageGapError`, which names the source and the offsets of the gap ([ADR 0008](./docs/adr/0008-a-search-is-composed-of-retrievers-that-wrap-retrievers-and-a-list-of-postprocessors.md), the amendment of 2026-11-24). `LongContextReorder` puts the best passage at the end of a list of two.

`MaximalMarginalRelevance` compares the vectors of the passages, so its retriever runs with `includeVectors: true`. Its `model` embeds the query, and the relevance of a passage is the cosine similarity of the two vectors ([ADR 0008](./docs/adr/0008-a-search-is-composed-of-retrievers-that-wrap-retrievers-and-a-list-of-postprocessors.md), the amendment of 2026-11-23). It gives the passages in the order in which it picks them, so its list is not sorted by score, as after `LongContextReorder` ([ADR 0005](./docs/adr/0005-a-score-is-higher-for-a-better-passage.md)).

A host writes its own postprocessor for its passage type and kind: `Postprocessor<P, I>`, where `I` is `RankedPassage<P>` or `ScoredPassage<P>`. A postprocessor of order only, such as a pin that adds a passage without a score, does not compile over a scored retriever, because a scored list would then hold a passage without a score. Type the retriever as `Retriever<Q, P>` first, an order only, and then it compiles. It lists in `unavailable` the errors that mean that a service it calls did not answer ([Name the errors of your own source](#name-the-errors-of-your-own-source)). The package's postprocessors keep the kind they get, so they go over a list of either kind.

## Rank documents by their best passage

A search that ranks passages can fill its list with one document: when one source holds the best passages, `topK: 3` gives three passages of it and no other document. A `FieldCollapse` in the engine retriever groups the passages by a field in the engine's SQL, so the best passage of each value heads its group and `topK` counts the groups, as Elasticsearch's `collapse` and Qdrant's `group_by` do. No rank window has to be guessed: the statement reads every match, as a search without a grouping does ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)).

```ts
import { DatabaseSync } from 'node:sqlite';

import { FieldCollapse } from '@zukhruf/retrieval';
import {
  OrMatch,
  SqliteBM25Retriever,
  SqliteKeywordIndex,
  SqlitePassageStore,
} from '@zukhruf/retrieval/sqlite';

const database = new DatabaseSync(':memory:', { allowExtension: true });
database.exec(`
  CREATE TABLE passages (rowid INTEGER PRIMARY KEY, id TEXT UNIQUE, source TEXT, seq INTEGER, start INTEGER, "end" INTEGER, text TEXT);
  CREATE VIRTUAL TABLE passages_fts USING fts5(text, content = 'passages', content_rowid = 'rowid');
`);
const insert = database.prepare(
  `INSERT INTO passages (id, source, seq, start, "end", text) VALUES (?, ?, ?, 0, 0, ?)`,
);
for (const [id, source, seq, text] of [
  ['a1', 'A', 0, 'rotate rotate rotate rotate the key'],
  ['a2', 'A', 1, 'rotate rotate rotate the key'],
  ['a3', 'A', 2, 'rotate rotate the key'],
  ['a4', 'A', 3, 'rotate the old key'],
  ['b1', 'B', 0, 'rotate the signing key'],
  ['c1', 'C', 0, 'rotate certificates before they expire'],
] as const) {
  insert.run(id, source, seq, text);
}
for (const source of ['D', 'E', 'F', 'G', 'H', 'I', 'J', 'K']) {
  insert.run(`${source.toLowerCase()}1`, source, 0, 'archive the logs');
}
database.exec(`INSERT INTO passages_fts (passages_fts) VALUES ('rebuild')`);

const index = new SqliteKeywordIndex({
  store: new SqlitePassageStore({
    database,
    passages: 'passages',
    metadata: (columns) => columns,
  }),
  table: 'passages_fts',
});
const passages = new SqliteBM25Retriever({ matching: new OrMatch(index) });
const documents = new SqliteBM25Retriever({
  matching: new OrMatch(index),
  grouping: new FieldCollapse({ field: 'source' }),
});

const top = await passages.retrieve('rotate', { topK: 3 });
console.log(top.passages.map(({ passage }) => passage.id));
const heads = await documents.retrieve('rotate', { topK: 3 });
for (const { passage, score, collapse } of heads.passages) {
  console.log(passage.id, score.toFixed(3), JSON.stringify(collapse));
}
```

Output:

```
[ 'a1', 'a2', 'a3' ]
a1 0.581 {"field":"source","nullPolicy":"collapse","values":["A"]}
b1 0.369 {"field":"source","nullPolicy":"collapse","values":["B"]}
c1 0.333 {"field":"source","nullPolicy":"collapse","values":["C"]}
```

Each item of a grouped retriever is a head: the passage, the score of its group, and `collapse`: the field, its null policy and the values the head stands for. A plain retriever's item has no `collapse`, and the types say so.

- **The group score.** `MaxScore`, the default, is the score of the best passage. `SumScore` adds the scores of the group's passages (Dai and Callan's SumP), so a document with many good passages outranks one with a single better passage. A keyword score adds up and a similarity does not, so an embedding retriever does not take `SumScore`: it does not compile.
- **A multi-valued field.** A field whose type is an array (`readonly string[]`, a JSON array in SQLite, an array or a `jsonb` array in Postgres, a `json` array in SQL Server) puts a passage in the group of each of its values, as Vespa, Qdrant and Weaviate do. A passage that heads several groups is one head, and its `collapse.values` holds each value, best group first.
- **Passages without a value** (absent, null, or an empty array) are one group, or each its own with `nullPolicy: 'expand'`, as for `Collapse` ([ADR 0025](./docs/adr/0025-a-collapse-puts-the-passages-without-a-value-in-one-group-or-each-in-its-own-group.md)). `collapse.nullPolicy` says which: a head whose `values` hold `null` stands for all of them under `'collapse'`, and for itself alone under `'expand'`.
- **A collapse over a collapse.** `over` collapses the heads of another grouping, as Solr chains collapse filters: `new FieldCollapse({ field: 'metadata.product', over: new FieldCollapse({ field: 'source', groupScore: new SumScore() }) })` ranks each source by its sum, then keeps the best source of each product. Only the first level takes a group score. Each head's `collapse` has an `over` with the field, the null policy and the values of the level below.
- **A filter** selects passages before they are grouped. Under a grouping `CommonTermsMatch` and `DropMostFrequent` count groups, not passages: a term in more groups than `cutoffFrequency` is common, and `DropMostFrequent` drops a term while fewer groups than `dropTokensThreshold` match. That count reads every passage that holds the terms.
- **A grouping of your own.** `Grouping` is a port: a host writes its `heads`, and its `members`, the hits under each head that `InnerHits` reads, through `GroupingSql`, whose holes take fragments only, so a value is always a parameter. It must also state its `keys`, what its heads carry: `{ field: 'source', nullPolicy: 'collapse' }`, with the keys of a level below under `over`. The type of a head reads the `keys`, so each cell that `heads` writes with `sql.collapse({ field, nullPolicy, values })` states the same field and null policy. A cell without a null policy is a `TypeError`. `sql.scale` is the scale of the scores, `'additive'` or `'similarity'`; a `GroupScore` of your own can read it.

`InnerHits` adds the members of each head, as Elasticsearch's `inner_hits` and Solr's expand do: the other passages of every group the head stands for, through every level of a chain, best first, at most `size` of them (3 when absent), and `total`, their count. A proposal search shows each proposal once, with its best chunk, 3 more chunks, and how many chunks matched:

```ts
import { DatabaseSync } from 'node:sqlite';

import { FieldCollapse, InnerHits } from '@zukhruf/retrieval';
import {
  OrMatch,
  SqliteBM25Retriever,
  SqliteKeywordIndex,
  SqlitePassageStore,
} from '@zukhruf/retrieval/sqlite';

const database = new DatabaseSync(':memory:', { allowExtension: true });
database.exec(`
  CREATE TABLE chunks (rowid INTEGER PRIMARY KEY, id TEXT UNIQUE, source TEXT, seq INTEGER, start INTEGER, "end" INTEGER, text TEXT);
  CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content = 'chunks', content_rowid = 'rowid');
`);
const insert = database.prepare(
  `INSERT INTO chunks (id, source, seq, start, "end", text) VALUES (?, ?, ?, 0, 0, ?)`,
);
for (const [source, texts] of [
  [
    'solar-roofs',
    [
      'budget budget budget for the panels',
      'budget budget of the pilot',
      'a budget line for upkeep',
      'the budget review',
      'budget notes and the schedule',
      'the installers',
    ],
  ],
  [
    'bike-lanes',
    ['budget budget budget budget for paint', 'the budget of the signs'],
  ],
  ['library-hours', ['a budget for evening staff']],
] as const) {
  texts.forEach((text, seq) =>
    insert.run(`${source}-${seq}`, source, seq, text),
  );
}
for (let other = 0; other < 30; other += 1) {
  insert.run(`other-${other}`, `other-${other}`, 0, 'minutes of the meeting');
}
database.exec(`INSERT INTO chunks_fts (chunks_fts) VALUES ('rebuild')`);

const proposals = new SqliteBM25Retriever({
  matching: new OrMatch(
    new SqliteKeywordIndex({
      store: new SqlitePassageStore({
        database,
        passages: 'chunks',
        metadata: (columns) => columns,
      }),
      table: 'chunks_fts',
    }),
  ),
  grouping: new InnerHits({ over: new FieldCollapse({ field: 'source' }) }),
});

const { passages } = await proposals.retrieve('budget', { topK: 10 });
for (const { passage, score, innerHits } of passages) {
  console.log(
    passage.id,
    score.toFixed(3),
    innerHits.hits.map((member) => member.passage.id),
    innerHits.total,
  );
}
```

Output:

```
bike-lanes-0 1.106 [ 'bike-lanes-1' ] 1
solar-roofs-0 1.010 [ 'solar-roofs-1', 'solar-roofs-3', 'solar-roofs-2' ] 4
library-hours-0 0.650 [] 0
```

- **Each member** is a scored passage of the head's kind, with its own score, and its vector when the call asks for vectors.
- **A multi-valued head** gets the members of each group it heads, and none of a group that another passage heads. Under a chain the members come from every level: the passages under each head that the head collapsed.
- **`collapse: { field }`** keeps the best member of each value of its field, and none of a value the head has, as Elasticsearch's second-level collapse; the passages without a value are one value, or each its own with `nullPolicy: 'expand'`. `total` still counts every member before that collapse, as Elasticsearch counts the documents of the group and Solr's expand gives the group's `numFound`, so it can exceed the number of values.
- **`size: 0`** gives `{ total }` only, as Solr's `expand.rows=0`, and a head of it has no `hits`, by type.
- **The cost.** The retriever cuts the heads to `topK`, then reads the members of those heads only, in the same statement, as Elasticsearch runs inner hits after the collapse. An `InnerHits` is the outermost grouping: a `FieldCollapse` or an `InnerHits` over it does not compile, since its level would drop the members. Against the same grouping without members, on the survey's corpus of 52,000 passages: on SQLite the keyword search took 1.7 times as long grouped by source and 2.4 times on a multi-valued field, and the exact vector search 1.3 and 1.8 times; on Postgres, with JIT off, the keyword search took 1.1 and 2.0 times and the exact vector search 1.9 and 2.1 times. With JIT on, the multi-valued keyword statement passes Postgres's JIT cost threshold and spends about 0.5 s compiling. SQL Server computes a CTE each time the statement reads it, so over 20,000 passages the keyword search took 2.7 times grouped by source and 4.4 times on a `json` array, and the exact vector search 2.7 and 3.6 times. Since #12120 the exact vector search parses the query vector once, so the grouping alone is much faster and members cost more in proportion: over 8,400 passages, 358 ms with members against 73 ms grouped by source without them. `size: 0` costs no more than members.

`SqliteBM25Retriever`, `SqliteEmbeddingRetriever`, `PgvectorKeywordRetriever`, a `PgvectorEmbeddingRetriever` over `PgvectorExactSearch`, `SqlServerKeywordRetriever` and a `SqlServerEmbeddingRetriever` over `ExactSearch` take a grouping today. `HnswSearch` and `ApproximateSearch` take one `FieldCollapse` scored by `MaxScore`, and their grouping is best effort, as Qdrant's group search is: see [An approximate grouped search](#an-approximate-grouped-search). Under a grouping `FreeText` gets no `top_n_by_rank`, which would cut passages before they are grouped. A SQL Server group value keeps the JSON type that the passage gives the host, so a number and its text are two groups; text compares in binary and groups by its first 4,000 characters. The grouping names its columns in double quotes, so the SQL Server session runs with `QUOTED_IDENTIFIER ON`, as mssql does.

An exact grouping reads every match, as the same search without a grouping does, so the rows read stay the same. The cost is a sort of each group in place of one sort of the best passages. The survey of ADR 0028 ran each shape in its own SQL on a corpus of 52,000 passages, before the package did, and gives its time as a multiple of the time of the same search without a grouping. The machines were loaded, so only the ratios count ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md), Consequences):

| Shape                                    | SQLite keyword | SQLite exact vectors | Postgres keyword | Postgres exact vectors | SQL Server keyword | SQL Server exact vectors |
| ---------------------------------------- | -------------- | -------------------- | ---------------- | ---------------------- | ------------------ | ------------------------ |
| Best passage of each source (`MaxScore`) | 2.8×           | 5.8×                 | 1.7×             | 2.4×                   | 1.5×               | 0.8×                     |
| Sum of each source (`SumScore`)          | 4.8×           | 9.0×                 | 2.6×             | 2.8×                   | 1.8×               | 1.8×                     |
| Multi-valued key                         | 7.2×           | 15.6×                | 3.6×             | 5.7×                   | 3.1×               | 4.4×                     |

The package's own statements, measured when each engine got its grouping (ADR 0028, amendments S4a, S4b and S4c): on SQLite, a keyword search for a term in 11,836 of the 52,000 passages took 33 ms grouped by source against 7 ms, and 55 ms on a multi-valued field. On Postgres a keyword search for a term in 12,049 of them took about 1.0 to 1.4 times the ungrouped search grouped by source and 1.3 to 2.4 times on a multi-valued field. The exact vector search took 124 ms grouped by source and about 720 ms on a multi-valued field, against 360 ms ungrouped, all measured before #6978, when the ungrouped search built the JSON of every passage it sorted; it now builds that of the passages it gives only, so grouping costs more in proportion. An array or a `jsonb` array costs the same. On SQL Server, over 20,000 passages, a keyword search for a term in 17,131 of them took 1.7 times the ungrouped search grouped by source and 3 times on a `json` array; the exact vector search took 1.0 times grouped by source and 1.4 times on a `json` array, both measured before #12120, when parsing the query vector again for each passage took most of the time; it now takes 73 ms grouped by source against 25 ms ungrouped, over 8,400 passages.

### Fuse grouped searches

A fusion of passage lists can give one document twice: the keyword search's best chunk of a document is one passage, the vector search's another, and a fusion on `Passage.id` keeps both. When every retriever of a `FusionRetriever` groups on one field, the fusion fuses the groups instead, as OpenSearch's hybrid collapse with distinct groups scores each subquery's best document of a group and fuses the groups: the doc of the fusion is the group, and `topK` counts groups. Each group gets the head of the retriever that ranks it higher, of the first retriever in the record on a tie, with the fused score ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md), amendment S7).

```ts
import { DatabaseSync } from 'node:sqlite';

import { MockEmbeddingModelV4 } from 'ai/test';

import { FieldCollapse, FusionRetriever } from '@zukhruf/retrieval';
import {
  OrMatch,
  SqliteBM25Retriever,
  SqliteEmbeddingRetriever,
  SqliteExactSearch,
  SqliteKeywordIndex,
  SqlitePassageStore,
  SqlitePassageVectors,
} from '@zukhruf/retrieval/sqlite';
import { Vector } from '@zukhruf/vectors';
import { install, toSql } from '@zukhruf/vectors/sqlite';

// A stand-in model, so that the program runs offline: the query is [1, 0].
const model = new MockEmbeddingModelV4({
  provider: 'toy',
  modelId: 'two',
  maxEmbeddingsPerCall: 100,
  doEmbed: async ({ values }) => ({
    embeddings: values.map(() => [1, 0]),
    warnings: [],
  }),
});

const database = new DatabaseSync(':memory:', { allowExtension: true });
install(database);
database.exec(`
  CREATE TABLE chunks (rowid INTEGER PRIMARY KEY, id TEXT UNIQUE, source TEXT, seq INTEGER, start INTEGER, "end" INTEGER, text TEXT);
  CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content = 'chunks', content_rowid = 'rowid');
  CREATE TABLE chunk_vectors (id TEXT PRIMARY KEY, vector BLOB NOT NULL, model TEXT NOT NULL);
`);
const chunk = database.prepare(
  `INSERT INTO chunks (id, source, seq, start, "end", text) VALUES (?, ?, ?, 0, 0, ?)`,
);
const vector = database.prepare(
  `INSERT INTO chunk_vectors VALUES (?, ?, 'toy/two (2 dimensions)')`,
);
for (const [source, seq, text, embedding] of [
  ['vault-guide', 0, 'rotate the key, rotate the key again', [0, 1]],
  ['vault-guide', 1, 'plan the change before you start', [1, 1]],
  ['mail-guide', 0, 'rotate the mail key', [-1, 1]],
  ['mail-guide', 1, 'credentials of the mail server', [1, 0]],
  ['backup-faq', 0, 'rotate the backups weekly', [-1, 0]],
  ['backup-faq', 1, 'restore from the newest copy', [0, 1]],
] as const) {
  chunk.run(`${source}#${seq}`, source, seq, text);
  vector.run(`${source}#${seq}`, toSql(Vector.from(embedding)));
}
database.exec(`INSERT INTO chunks_fts (chunks_fts) VALUES ('rebuild')`);

const store = new SqlitePassageStore({
  database,
  passages: 'chunks',
  metadata: (columns) => columns,
});
const index = new SqliteKeywordIndex({ store, table: 'chunks_fts' });
const vectors = new SqlitePassageVectors({ store, table: 'chunk_vectors' });
const passages = new FusionRetriever({
  retrievers: {
    keywords: {
      retriever: new SqliteBM25Retriever({ matching: new OrMatch(index) }),
    },
    meaning: {
      retriever: new SqliteEmbeddingRetriever({
        search: new SqliteExactSearch(vectors),
        model,
      }),
    },
  },
});
const bySource = new FieldCollapse({ field: 'source' });
const documents = new FusionRetriever({
  retrievers: {
    keywords: {
      retriever: new SqliteBM25Retriever({
        matching: new OrMatch(index),
        grouping: bySource,
      }),
    },
    meaning: {
      retriever: new SqliteEmbeddingRetriever({
        search: new SqliteExactSearch(vectors),
        model,
        grouping: bySource,
      }),
    },
  },
});

const top = await passages.retrieve('rotate key', { topK: 3 });
console.log(top.passages.map(({ passage }) => passage.id));
const heads = await documents.retrieve('rotate key', { topK: 3 });
for (const { passage, score, collapse } of heads.passages) {
  console.log(passage.id, score.toFixed(4), collapse.values);
}
```

Output:

```
[ 'vault-guide#0', 'mail-guide#1', 'mail-guide#0' ]
vault-guide#0 0.0325 [ 'vault-guide' ]
mail-guide#1 0.0325 [ 'mail-guide' ]
backup-faq#0 0.0317 [ 'backup-faq' ]
```

The fusion of passages gives `mail-guide` twice and no `backup-faq`. The fusion of groups gives three documents: the keyword search ranks `vault-guide` first, so its head is the keyword search's `vault-guide#0`; the vector search ranks `mail-guide` first, so its head is `mail-guide#1`; both rank `backup-faq` third, so its head is the keyword search's, the first in the record.

- **Grouped and plain retrievers do not fuse.** A grouped retriever beside a plain one, retrievers grouped on different fields, a multi-valued outermost field, which has no one group to fuse on, and `nullPolicy: 'expand'`, whose passages without a value have no group, do not compile. A required field typed only `null`, `undefined` or `never` compiles: its passages are the one group without a value. In a composition generic over its metadata, the constraint gives the group field a string, a number, a bigint, a boolean, `null` or `undefined`; any other type does not compile there. A chain fuses on its outermost field.
- **No members.** Grouped retrievers with `InnerHits` do not fuse: the members of a group would come from one retriever, ranked by its scores, where Elasticsearch and OpenSearch compute inner hits over the fused results. Fuse the heads, then read the members of the ones you keep.
- **`UngroupRetriever`** gives a grouped retriever's heads as plain items, without `collapse` and `innerHits`, as dplyr's `ungroup()` keeps the rows and drops their grouping. A host that fuses grouped heads with plain passages, such as the heads of one source beside the passages of another, wraps the grouped retriever in it and fuses on `Passage.id`, where a document can come back more than once.

### An approximate grouped search

`HnswSearch` and `ApproximateSearch` group by the walk of Qdrant's group search ("best effort"). The walk asks the index for the `topK` nearest passages that it has not found and that have a group value no found passage has. It repeats while it has fewer than `topK` heads, for at most 5 searches, as Qdrant's `MAX_GET_GROUPS_REQUESTS`. Then it groups the passages it found as the exact search groups every match. It reads a few passages of each group instead of every match, so it is fast. It can miss a group of the exact search, or give fewer than `topK` heads, with no error:

- **The index misses a passage.** The walk gives the heads among the passages that the index finds. Its recall is the recall of the index for the nearest passages, so pgvector's `hnsw.ef_search` raises both.
- **The 5 searches run out.** When the nearest passages of each group come before the next group, each search finds one group, and the walk stops at 5 heads.

```ts
const retriever = new PgvectorEmbeddingRetriever({
  search: new HnswSearch(pgVectors),
  model,
  grouping: new FieldCollapse({ field: 'source' }),
});
```

Measured with `topK` 10 against the exact grouped search, at a load average of 30 to 130 on 14 cores (backlog #5789, S6; ADR 0028):

| Engine and corpus                                         | Key                              | Exact grouped, median | Walk, median | Heads of the exact search the walk gives | Nearest 10 passages the index gives |
| --------------------------------------------------------- | -------------------------------- | --------------------- | ------------ | ---------------------------------------- | ----------------------------------- |
| Postgres, 52,000 passages of 64 dimensions, 20 queries    | `source`                         | 103 ms                | 5.4 ms       | 0.56                                     | 0.57                                |
|                                                           | `metadata.forms`, a `text[]`     | 604 ms                | 5.2 ms       | 0.55                                     |                                     |
| Postgres, 1,000,000 passages                              | `source`                         | 5,838 ms              | 52 ms        | 0.20                                     | 0.19                                |
|                                                           | `metadata.forms`                 | 13,012 ms             | 122 ms       | 0.21                                     |                                     |
| Azure SQL Database, 20,000 passages of 16 dimensions      | `source`                         | 1,064 ms              | 925 ms       | 1.00                                     | 1.00                                |
|                                                           | `metadata.forms`, a `json` array | 3,153 ms              | 1,029 ms     | 1.00                                     |                                     |
| Azure SQL, 20,000 passages in sources of 10 near passages | `source`                         | 1,077 ms              | 5,161 ms     | 0.98, one call 9 heads                   | 0.78                                |
|                                                           | `metadata.forms`                 | 3,136 ms              | 685 ms       | 0.78                                     |                                     |

The walk loses no group that the index finds: on each corpus its share of the exact heads equals the share of the nearest passages that the index gives. On Azure SQL the optimizer may scan for a step instead of walking the index, as it did for `source` on the corpus of near sources, where 4 searches ran: there the exact search was faster. Both grouped searches cost much more than the search they group: without a grouping, the HNSW search for the nearest 10 of 1,000,000 passages took 1.3 ms, in a separate probe ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md), Consequences). Pick the exact search when every group counts, and the walk when the index is large and the nearest groups are enough. Only one `FieldCollapse` scored by `MaxScore` runs on the walk: a chain, an `InnerHits` or a host grouping or group score does not compile there.

## Collapse by a field that only some passages have

A list fused from several sources can repeat one document: a paper and its abstract carry the same DOI. `Collapse` is a postprocessor for lists that no engine holds: a live source, a host retriever over an API, a fusion of mixed sources. For stored passages, group in the engine retriever instead: see [Rank documents by their best passage](#rank-documents-by-their-best-passage). `Collapse` keeps the first `size` passages of each value of its field, and puts the passages without a value (absent or null) in one group, as Elasticsearch and OpenSearch put a hit without a value in the group null. When only some sources carry the field, that group shrinks every passage without it to `size` passages. `nullPolicy: 'expand'` makes each such passage its own group, so each stays, as Solr's `nullPolicy=expand` and as Vespa's `collapsefield` keeps a hit without a value ([ADR 0025](./docs/adr/0025-a-collapse-puts-the-passages-without-a-value-in-one-group-or-each-in-its-own-group.md)).

```ts
import { Collapse, type Passage } from '@zukhruf/retrieval';

type Evidence = Passage<{ doi?: string | null }>;
// The source of a passage is its document: the id before its `#`.
const hit = (id: string, doi?: string) => ({
  passage: {
    id,
    text: id,
    source: id.replace(/#.*$/, ''),
    metadata: doi ? { doi } : {},
  },
});

const collapse = new Collapse<Evidence>({
  field: 'metadata.doi',
  nullPolicy: 'expand', // a passage without a DOI is its own group
});
const kept = await collapse.postprocess([
  hit('pmc:PMC1#conclusions', '10.1007/a'),
  hit('dailymed:eliquis#dosage'),
  hit('pubmed:40707719', '10.1007/a'),
  hit('dailymed:eliquis#renal'),
  hit('pubmed:1999001'),
]);
console.log(kept.map(({ passage }) => passage.id));
```

Output:

```
[
  'pmc:PMC1#conclusions',
  'dailymed:eliquis#dosage',
  'dailymed:eliquis#renal',
  'pubmed:1999001'
]
```

The abstract `pubmed:40707719` has the DOI of the first passage, so it goes. The three passages without a DOI stay, in the order of the list. With `nullPolicy: 'collapse'`, the default, only `dailymed:eliquis#dosage` of them stays. Solr's third policy, `ignore`, removes the passages without a value; `Collapse` does not offer it.

In a `PostprocessingRetriever`, a `Collapse` runs on the window of the retriever, so it can leave fewer passages than the `topK` of the call, and the call gives that short list, as OpenSearch's collapse processor "will likely result in fewer than `size` results". Give a wider `rankWindowSize`, as OpenSearch's `oversample` processor does, or, for N groups of stored passages, collapse in the engine retriever, which counts groups in its SQL ([ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md)).

## Rerank by meaning with an embedding model

`EmbeddingRerankRetriever { retriever, model, rankWindowSize?, topN?, scoreThreshold? }` reranks the passages of its retriever with an AI SDK embedding model, as LangChain's `EmbeddingsFilter` does inside a `ContextualCompressionRetriever` ([ADR 0022](./docs/adr/0022-a-reranker-may-embed-the-text-of-the-candidates-when-the-query-runs.md)). It is the reranker for a host that has an embedding model and no reranking model, and for a live source, which has no stored vectors. When the query runs, the model embeds the `query` of the query bundle and the text of each passage, in two calls at once. Each passage gets the cosine similarity of the two vectors as its score, from -1 to 1, best first, and, when the call passes `includeVectors: true`, the vector that the model made. An information need that is empty or white space only is a `RangeError` before any call. It keeps the passages whose score is equal to or more than `scoreThreshold`, then the best `topN`, a positive integer. Its retriever may give an order only, so a live source in an `EmbeddingRerankRetriever` gives scored passages and goes under a `ScoreFusion`.

```ts
import { MockEmbeddingModelV4 } from 'ai/test';

import {
  EmbeddingRerankRetriever,
  MaximalMarginalRelevance,
  type Passage,
  PostprocessingRetriever,
  type Retriever,
} from '@zukhruf/retrieval';

// A host adapter for a web search: an order only, no score, no vector.
const pages = [
  'Make a backup of each mailbox every night.',
  'Rotate the signing key every 90 days.',
  'Keep a backup of the old key for 30 days.',
  'Rotate the old key, then move each token to the new key.',
];
const web: Retriever<string, Passage> = {
  unavailable: [], // no error of this source means that it did not answer
  retrieve: async () => ({
    passages: pages.map((text, index) => ({
      passage: {
        id: `web-${index + 1}`,
        text,
        source: `web-${index + 1}`, // a page is one passage
        metadata: {},
      },
    })),
    failures: new Map(),
  }),
};

// A stand-in embedding model: a count of six words. Give an AI SDK embedding
// model in its place, such as openai.embedding('text-embedding-3-small').
const words = ['key', 'rotate', 'backup', 'mailbox', 'token', 'old'];
const embeddingModel = new MockEmbeddingModelV4({
  doEmbed: async ({ values }) => ({
    embeddings: values.map((text) => {
      const said = text.toLowerCase().split(/\W+/);
      return words.map((word) => said.filter((w) => w === word).length);
    }),
    warnings: [],
  }),
});

const search = new PostprocessingRetriever({
  retriever: new EmbeddingRerankRetriever({
    retriever: web,
    model: embeddingModel,
    topN: 3,
    scoreThreshold: 0.5, // keeps a cosine similarity of 0.5 or more
  }),
  postprocessors: [
    // The same model: it compares the vectors the reranker made.
    new MaximalMarginalRelevance({
      model: embeddingModel,
      lambda: 0.3,
      topK: 2,
    }),
  ],
});

const { passages } = await search.retrieve('rotate the old key', {
  includeVectors: true, // MaximalMarginalRelevance compares the vectors the reranker made
});
for (const { passage, score } of passages) {
  console.log(score.toFixed(3), passage.id, passage.text);
}
```

Output:

```
0.873 web-4 Rotate the old key, then move each token to the new key.
0.667 web-3 Keep a backup of the old key for 30 days.
```

The web search gave web-1 to web-4 in its own order. The reranker scores web-4 0.873, web-2 0.816, web-3 0.667 and web-1 0, and the threshold drops web-1. `MaximalMarginalRelevance` alone fails over this source with `VectorMissingError`, since a web search gives no vector; after the reranker it compares the vectors that the reranker made, which a call gets with `includeVectors: true`, as from an engine, and without it MMR fails with `VectorMissingError` here too. It picks web-4 first, then weighs each other passage as `lambda * relevance - (1 - lambda) * redundancy`, where the redundancy is the cosine similarity to web-4: web-2 is more relevant (0.816 against 0.667) but repeats more of web-4 (0.802 against 0.655), so at `lambda: 0.3` web-3 wins (-0.258 against -0.316), and at the default of 0.5 web-2 would win. Give it the model of the reranker: a vector of another model is in another vector space ([ADR 0010](./docs/adr/0010-an-embedding-retriever-refuses-a-query-model-whose-identity-differs-from-the-stored-vectors.md)). For the same reason the reranker replaces a vector that its retriever gives. `RerankRetriever` sends `topN` to its reranking model; an embedding model has none, so `EmbeddingRerankRetriever` cuts its sorted list itself. Each query costs one `embed` of the query and one `embedMany` of the candidates; `embeddingCacheMiddleware` of `@zukhruf/model-middleware` can wrap the model so that a text is embedded once.

## Rerank a window of candidates

`rankWindowSize` is how many passages a composite asks of its retriever before it reranks or diversifies them: its retriever gets the options of the call with the window as their `topK`, and the call gives the best `topK` of the result, as Elasticsearch's `text_similarity_reranker` and `diversify` retrievers take `rank_window_size` ([ADR 0023](./docs/adr/0023-a-composite-that-fuses-reranks-or-diversifies-asks-its-retriever-for-a-rank-window-and-gives-the-topk-of-the-call.md)). `RerankRetriever`, `EmbeddingRerankRetriever`, `PostprocessingRetriever` and `FusionRetriever` take it. Without it, the window is the `topK` of the call, so the reranker can only reorder the passages that the call gives. This program continues the one of "Rerank by meaning with an embedding model".

```ts
import { PostprocessingRetriever } from '@zukhruf/retrieval';

// The web search above, now giving the first topK pages, as the page size of
// a search API does.
const paged: Retriever<string, Passage> = {
  unavailable: web.unavailable,
  retrieve: async (query, options = {}) => {
    const { passages, failures } = await web.retrieve(query);
    return { passages: passages.slice(0, options.topK ?? 10), failures };
  },
};

const narrow = new EmbeddingRerankRetriever({
  retriever: paged,
  model: embeddingModel,
});
const windowed = new EmbeddingRerankRetriever({
  retriever: paged,
  model: embeddingModel,
  rankWindowSize: 4, // the reranker asks for 4 and gives the topK of the call
});
// A host screen, such as one that drops a retracted article, goes in a
// composite with a window: it runs on the 4 reranked passages, before the cut.
const screened = new PostprocessingRetriever({
  retriever: windowed,
  rankWindowSize: 4,
  postprocessors: [
    {
      unavailable: [], // it calls nothing that can be down
      postprocess: async (passages) =>
        passages.filter(({ passage }) => passage.id !== 'web-2'),
    },
  ],
});

for (const [name, search] of Object.entries({ narrow, windowed, screened })) {
  const { passages } = await search.retrieve('rotate the old key', { topK: 2 });
  console.log(
    name,
    passages.map(({ passage, score }) => `${passage.id} ${score.toFixed(3)}`),
  );
}
```

Output:

```
narrow [ 'web-2 0.816', 'web-1 0.000' ]
windowed [ 'web-4 0.873', 'web-2 0.816' ]
screened [ 'web-4 0.873', 'web-3 0.667' ]
```

`narrow` gets web-1 and web-2 from the search and can only reorder them. `windowed` gets all four, and web-4, the best, is the fourth in the search's order. `screened` drops web-2 from the four, so web-3 takes its place. The same screen in an outer `PostprocessingRetriever` with no window runs on the two passages after the cut, so it gives one passage there, web-4. A screen on a stored field goes in the `filter` of the retriever instead ([ADR 0009](./docs/adr/0009-a-filter-has-the-shape-of-haystacks-filters.md)). A window smaller than the `topK` of the call is a `RangeError` before the retriever or the model is called, as Elasticsearch refuses a `rank_window_size` smaller than `size`, and a `rankWindowSize` that is not a positive integer is a `RangeError` when the composite is made. Over a `FusionRetriever`, a composite's window is the fusion's `topK`, so the fusion's own `rankWindowSize` must be at least that window. A `PostprocessingRetriever` with a `rankWindowSize` takes at least one postprocessor: `postprocessors: []` with a window does not compile. `MaximalMarginalRelevance` in a window picks from all of it. `topN` is not needed in a window, and a `topN` below `topK` gives fewer passages, as Cohere's `top_n` does.

## Keep the fields of a host's item

A host's retriever may give items with fields of their own, such as the copies that a source's collapse hid, as Elasticsearch's `inner_hits` sits on the hit. `RerankRetriever`, `EmbeddingRerankRetriever` and `FusionRetriever` keep every field of an item and replace only its score, as Elasticsearch rescores a hit and LlamaIndex's reranker sets the score on the same node: they give `Rescored<I>`, the item `I` of their retriever with the composite's `score` ([ADR 0024](./docs/adr/0024-a-composite-that-reranks-or-fuses-keeps-the-fields-of-each-item-and-replaces-only-its-score.md)). `Rescored<RankedPassage<P>>` is `ScoredPassage<P>`. `RerankRetriever` and `FusionRetriever` keep the `vector` their retriever gave, and a retriever gives one only when the call asks; `EmbeddingRerankRetriever` gives its model's vector, only when the call asks. An item is plain data: the composites spread it, so its own enumerable fields are kept, and the methods and the prototype of a class item are not. A fusion gives, for an id that several retrievers give, the item of the first retriever in the order of the record's keys, and merges no fields of the others. Beside a plain retriever, the fused item is the common item of the two; annotate one retriever as the union of the items, and the fusion infers that union and still checks the names of its retrievers. Type arguments would name the union too, but `K` then is `string`, and an empty record or a name with `:` compiles. This program continues the one of "Rerank by meaning with an embedding model".

```ts
import { FusionRetriever, type RankedPassage } from '@zukhruf/retrieval';

// A host source that collapses copies in its own query and gives, on each
// kept hit, the other copies it hid, as Elasticsearch's inner_hits sits on
// the hit.
type CollapsedHit = RankedPassage<Passage> & {
  readonly innerHits: {
    readonly ids: readonly string[];
    readonly total: number;
  };
};
const handbook: Retriever<string, Passage, CollapsedHit> = {
  unavailable: [],
  retrieve: async () => ({
    passages: [
      {
        passage: {
          id: 'handbook-1',
          text: 'Rotate the old key every 90 days.',
          source: 'handbook-1',
          metadata: {},
        },
        innerHits: { ids: ['handbook-7', 'handbook-9'], total: 2 },
      },
    ],
    failures: new Map(),
  }),
};

const reranked = new EmbeddingRerankRetriever({
  retriever: handbook,
  model: embeddingModel,
});
const [hit] = (await reranked.retrieve('rotate the old key')).passages;
console.log(hit?.passage.id, hit?.score.toFixed(3), hit?.innerHits);

// Beside the web search, the fused item is the common item of the two, so
// the type has no innerHits; annotate one retriever as the union to read it.
type Item = CollapsedHit | RankedPassage<Passage>;
const widened: Retriever<string, Passage, Item> = reranked;
const fused = new FusionRetriever({
  retrievers: {
    handbook: { retriever: widened },
    web: {
      retriever: new EmbeddingRerankRetriever({
        retriever: web,
        model: embeddingModel,
      }),
    },
  },
});
for (const item of (await fused.retrieve('rotate the old key', { topK: 3 }))
  .passages) {
  console.log(
    item.passage.id,
    item.score.toFixed(4),
    'innerHits' in item ? item.innerHits.total : '-',
  );
}
```

Output:

```
handbook-1 1.000 { ids: [ 'handbook-7', 'handbook-9' ], total: 2 }
handbook-1 0.0164 2
web-4 0.0164 -
web-2 0.0161 -
```

The reranker gives handbook-1 the cosine similarity 1 and keeps `innerHits`. The fusion gives the reciprocal rank fusion score and keeps the field too. A fusion infers the common item of its retrievers, as it infers their common passage type: two items that differ in fields of their own, such as a scored passage and a collapsed hit, do not compile without the type argument that names their union, and a reader narrows with `'innerHits' in item`. The postprocessors keep the fields of the items they get, so a `PostprocessingRetriever` around a rerank or a fusion keeps them. The members in `innerHits` are not reranked, as Elasticsearch applies no rescorer to inner hits.

## Give each search its own text

A query is a string or a query bundle, `{ query, keywords?, customEmbeddings? }`, after LlamaIndex's `QueryBundle` ([ADR 0013](./docs/adr/0013-a-query-is-a-string-or-a-query-bundle-with-a-text-for-each-kind-of-search.md)). `query` is the information need: the reranker reads it, and so does every search that has no text of its own. A keyword retriever matches each keyword of `keywords` as one phrase in place of the words of `query`. An embedding retriever embeds the texts of `customEmbeddings` in place of `query`, and searches with the mean of their vectors; a text of no word to embed, a blank `query` or a blank text of `customEmbeddings`, is a `RangeError` before it reads the store or calls its model. `FusionRetriever` gives each retriever the bundle unchanged, so each reads its own text. A string is a bundle with only `query`. This program continues the one of "Rerank and post-process the results".

```ts
import type {
  Passage,
  QueryBundle,
  RetrievalResult,
  RetrieveOptions,
  Retriever,
} from '@zukhruf/retrieval';

// A keyword search of the question matches any of its words, "How" and
// "do" too.
const question = 'How do I rotate the old key?';
console.log(
  'keywords of the question:',
  (await keywords.retrieve(question)).passages.length,
);

const reranked = new RerankRetriever({
  retriever: hybrid, // the fusion of the embedding and the keyword retriever
  model: rerankingModel,
  topN: 2,
});
const own = await reranked.retrieve({
  query: question, // the reranker ranks against it; the embedding search embeds it
  keywords: ['rotate', 'key'], // the keyword search matches these
});
console.log(
  own.passages.map(({ passage, score }) => `${passage.id} ${score.toFixed(2)}`),
);

// A host adapter for a source with its own syntax declares its field in its
// own bundle type. Then it takes no string. Its passage is not a row of the
// passage contract, so it has no seq, start or end; its source is the key of
// its issue. The issue search gives an order only, so its passages have no
// score. Its metadata has the type of the store's, so it fuses with the
// keyword retriever.
type IssueQueryBundle = QueryBundle & { readonly jql: string };
type Issue = Passage<z.infer<typeof Doc>>;
class IssueRetriever implements Retriever<IssueQueryBundle, Issue> {
  readonly unavailable = []; // no error of this source means that it did not answer
  async retrieve(
    query: IssueQueryBundle,
    options: RetrieveOptions<Issue> = {},
  ): Promise<RetrievalResult<Issue>> {
    console.log('issues got:', query.jql);
    const passage = {
      id: 'VAULT-12',
      text: 'Rotate the signing key of the vault after a leak.',
      source: 'VAULT-12',
      metadata: { product: 'vault', year: 2025 },
    };
    return {
      passages: [{ passage }].slice(0, options.topK ?? 10),
      failures: new Map(),
    };
  }
}

// The reranking model of "Rerank and post-process the results", which also
// says what it ranks against.
const told = new MockRerankingModelV4({
  doRerank: async (options) => {
    console.log('reranker got:', options.query);
    return rerankingModel.doRerank(options);
  },
});
const federation = new RerankRetriever({
  retriever: new FusionRetriever({
    retrievers: {
      issues: { retriever: new IssueRetriever() },
      keywords: { retriever: keywords },
    },
  }),
  model: told,
  topN: 2,
});
const answers = await federation.retrieve({
  query: question,
  keywords: ['rotate', 'key'],
  jql: 'project = VAULT AND text ~ "rotate key"',
});
console.log(
  answers.passages.map(
    ({ passage, score }) => `${passage.id} ${score.toFixed(2)}`,
  ),
);
```

Output:

```
keywords of the question: 3
[ 'vault-guide#0 0.57', 'vault-guide#2 0.43' ]
issues got: project = VAULT AND text ~ "rotate key"
reranker got: How do I rotate the old key?
[ 'vault-guide#0 0.57', 'VAULT-12 0.43' ]
```

`federation.retrieve(question)` does not compile: the issue search needs `jql`, and a string has none. `new MultiQueryRetriever({ retriever: federation, model })` does not compile either: a version of the query is a plain string. TypeScript infers the query type of a fusion from its retrievers. Two retrievers that each need a field of their own take the type argument: `new FusionRetriever<A & B>({ retrievers })`. A type argument makes the names `string`, as TypeScript infers all type arguments or none, so the constructor checks the names at run time.

## Search many queries at once

Batch search is part of vector search. Each embedding retriever has `retrieveMany` beside `retrieve`. Each query is a string or a query bundle. It embeds the texts of the queries in one `embedMany` call and sends one SQL call: one `UNION ALL` of an ordered `LIMIT topK` subquery for each query vector on SQLite, `CROSS JOIN LATERAL` on Postgres, `CROSS APPLY` on SQL Server over a table variable that holds the query vectors of one `OPENJSON` parameter ([ADR 0003](./docs/adr/0003-an-embedding-retriever-runs-the-vector-search-in-the-sql-of-its-engine-one-query-or-a-batch.md)).

```ts
const lists = await retriever.retrieveMany(
  [
    'rotate a key',
    { query: 'I lost my phone', customEmbeddings: ['revoke a token'] },
  ],
  { topK: 2 },
);
// lists[0] is the result of 'rotate a key', lists[1] of 'revoke a token'
for (const { passages } of lists) {
  console.log(passages.map(({ passage }) => passage.id));
}
```

Output:

```
[ 'vault-guide#0', 'vault-guide#1' ]
[ 'vault-faq#0', 'vault-faq#1' ]
```

## Filter by metadata

A filter has Haystack's shape: AND, OR and NOT over `== != > >= < <= in "not in"` ([ADR 0009](./docs/adr/0009-a-filter-has-the-shape-of-haystacks-filters.md)). A field is a passage field (`source`, `seq`, `start`, `end`) or a metadata column, `metadata.<column>`. A metadata column is each column of the passages other than `id, source, seq, start, end, text` (and `rowid` on SQLite). An engine retriever runs the filter as SQL `WHERE` in the same query. The filter is typed by the passage type of its retriever, `Filter<P>`: every retriever's filter can name `source`, since every passage has one ([ADR 0031](./docs/adr/0031-every-passage-carries-the-document-it-comes-from-as-its-source.md)), and an engine retriever's can also name `seq`, `start` and `end`, which a live source's passages do not have. Its metadata fields are those of the store's `M`, each with its type, so with `Doc.parse` a filter on `metadata.yaer` (TS2820) or on a `year` of `'2025'` (TS2322) does not compile. `M` names the columns as they are, since the SQL reads them: a reader that renames a column or converts its value types a filter that the SQL cannot run ([ADR 0015](./docs/adr/0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md)).

```ts
const filtered = await retriever.retrieve('rotate a key', {
  filter: {
    operator: 'AND',
    conditions: [
      { field: 'metadata.product', operator: '==', value: 'vault' },
      { field: 'metadata.year', operator: '>=', value: 2025 },
    ],
  },
});
for (const { passage, score } of filtered.passages) {
  console.log(score.toFixed(3), passage.id, passage.metadata);
}
```

Output:

```
1.000 vault-guide#0 { product: 'vault', year: 2025 }
0.707 vault-guide#1 { product: 'vault', year: 2025 }
0.707 vault-guide#2 { product: 'vault', year: 2025 }
```

On Postgres, pgvector filters after the approximate index scan, so a filtered call can give fewer than `topK` passages ([pgvector README](https://github.com/pgvector/pgvector/blob/master/README.md)).

## Cancel a search

Every async call of the package takes an optional `signal`, the name of `fetch` and Node ([ADR 0017](./docs/adr/0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md)): `retrieve`, `retrieveMany`, `postprocess`, the store's `get` and `neighbours`, and the queryable's `query`. Each built-in passes the signal to every async call it makes: an engine retriever and a store to the queryable, `ContextWindow` to the store, and each composite to its retrievers, postprocessors and model. The AI SDK names it `abortSignal`, and the package maps `signal` onto it at its own model calls. An aborted call rejects with the signal's reason. A composite rejects only when the work it started has settled: a composite that runs its parts at once (`FusionRetriever`, the searches of `MultiQueryRetriever`, the two embedding calls of `EmbeddingRerankRetriever`) when every part has settled ([ADR 0029](./docs/adr/0029-a-fan-out-rejects-only-when-every-search-has-settled.md)), and `RerankRetriever`, `PostprocessingRetriever`, `HydeRetriever`, the model call of `MultiQueryRetriever` and the retriever call of `EmbeddingRerankRetriever` when their one part has settled ([ADR 0030](./docs/adr/0030-a-call-settles-only-after-the-work-it-started-has-settled.md)). So a part that ignores its signal keeps the call pending until it ends; a caller that must not wait wraps its own call in `untilAborted` of `@zukhruf/async`. A [recipe](./docs/recipes/make-your-own-retriever-store-or-session-stop-when-the-signal-aborts.md) makes a retriever, store or queryable of your own stop on the signal. An abort is never a failure in `failures`.

The queryables of `@zukhruf/sql` cancel the query on the server when the signal aborts: `NodePostgresQueryable` with `pg_cancel_backend`, `PostgresJsQueryable` with the cancel request of postgres.js, and `MssqlDataSource` with mssql's `request.cancel()`. A queryable that you write over your own driver must do the same, and reject with `signal.reason`; the [recipe](./docs/recipes/make-your-own-retriever-store-or-session-stop-when-the-signal-aborts.md) shows both against a real server. SQLite runs a statement synchronously, so its store and retrievers check the signal before the statement, and the embedding retriever after the model call too.

## Errors

| Error                                         | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ModelMismatchError`                          | The query model of an embedding retriever has another provider or model id than the stored vectors, before the model call. `stored` and `query` are each `{ provider, modelId }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `DimensionMismatchError` (`@zukhruf/vectors`) | The query vector has other dimensions than the stored vectors, after the model call. `expected` and `actual`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `VectorMissingError`                          | `MaximalMarginalRelevance` gets a passage without a vector: the call did not ask for vectors. `passageId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PassageGapError`                             | `ContextWindow` gets a window whose passages leave a gap in their source: the writer of the contract broke it. `source`, and `start` and `end` of the gap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ModelUnavailableError`                       | A model call of an embedding retriever, a reranker, `HydeRetriever`, `MultiQueryRetriever` or `MaximalMarginalRelevance` failed. The message says why, and `cause` is the `ModelCallError` of `@zukhruf/model-middleware/calls`, whose `failure` gives the kind. Each of them lists it in `unavailable`, so a fusion leaves the retriever out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `NoRetrieverAnsweredError`                    | No retriever of a `FusionRetriever` answered: each threw an error that it lists in `unavailable`. `failures` names each, by path when nested, and the cause is an `AggregateError` of them. A fusion lists it in `unavailable`, so the fusion above leaves it out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ApproximateSearchUnavailableError`           | SQL Server refused the SQL of `ApproximateSearch`, as SQL Server 2025 does: the engine has no DiskANN vector index of version 3. The cause is the engine's `SqlServerError` 102 near `APPROXIMATE`, the first error of the statement. Use `ExactSearch` there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `RangeError`                                  | An option out of its range: on the Postgres path, a schema, table or column name over 63 bytes in UTF-8, a `metadata.<column>` filter key included (Postgres would cut it short); on the SQLite path, a table or column name that holds a NUL, a `metadata.<column>` filter key included (`quoteIdentifier` of `@zukhruf/sql/sqlite`); a `FusionRetriever` of no retriever or with a name that holds `:`; a `rankWindowSize` of `FusionRetriever`, `RerankRetriever`, `EmbeddingRerankRetriever` or `PostprocessingRetriever` that is not a positive integer, when it is made, or that is smaller than the `topK` of the call, before any retriever or model is called; a `queryCount`, `topK` of MMR or `windowSize` that is not a positive integer; a `lambda` outside 0 to 1; a `topN` of `RerankRetriever` or `EmbeddingRerankRetriever` that is not a positive integer; a `scoreThreshold` of an embedding retriever, of `RerankRetriever` or of `EmbeddingRerankRetriever` that is not a finite number; a weight of a fusion input or of a `FusionRetriever` entry that is not a finite number of 0 or more (the message names the input or the retriever), or weights of which none is above 0; a `k` of `reciprocalRank` that is not an integer of 1 or more; a `k1` of `SqliteBM25Retriever` that is not a finite number of 0 or more, or a `b` outside 0 to 1; a `scored` of a host `SqliteMatch` that is not a whole number of 1 or more, or a weight of its hits that is not a finite number of 0 or more, before any statement; a `topK` of a call that is not a whole number of 0 or more (a negative, 2.5, NaN, Infinity), to any retriever, before any statement, retriever or model call; an information need that is empty or white space only, to `EmbeddingRerankRetriever`, `RerankRetriever`, `HydeRetriever`, `MultiQueryRetriever` or `MaximalMarginalRelevance`, before any retriever or model call |
| `TypeError`                                   | A filter field that is not a passage field or `metadata.<column>`, an `in` or `not in` value that is not an array, or a stored model identity that is not of the form `provider/model (n dimensions)`. A score that is not finite (NaN or an infinity): in an input of `ScoreFusion` (the message names the id and its input), from a normalizer (the id and its input) or a combination (the id and the inputs that hold it) of either fusion, or from the model of `RerankRetriever`; a cosine similarity that is not finite in `EmbeddingRerankRetriever`, as from a zero vector (the message names the passage). A host fusion in a `FusionRetriever` or a `MultiQueryRetriever` that gives an id of no input. A `SqliteKeywordIndex` over a connection that does not allow extensions: open it with `allowExtension: true` (the `cause` has the code `ERR_INVALID_STATE` of `node:sqlite`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

Any other error, of the engine, of the store's `metadata` or of a model, reaches the caller as it is: a bug, or an answer of the model that the AI SDK cannot use. An aborted call rejects with the reason of its `signal` ("Cancel a search").

## What the package does not do

- **It does not cut documents or write vectors.** elt loads, cuts and embeds them, and writes the passage contract (elt #5401). Cutting text moves to its own zukhruf package (#5414) ([ADR 0001](./docs/adr/0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md)). Only `EmbeddingRerankRetriever` embeds a passage, the candidates of one query when it runs, and it keeps no vector ([ADR 0022](./docs/adr/0022-a-reranker-may-embed-the-text-of-the-candidates-when-the-query-runs.md)).
- **It does not ship adapters for live sources.** A web search or the API of a product is an adapter of the host that implements `Retriever`, with its own fields in its own query bundle type ([ADR 0002](./docs/adr/0002-a-retriever-is-a-port-for-any-source.md), [ADR 0013](./docs/adr/0013-a-query-is-a-string-or-a-query-bundle-with-a-text-for-each-kind-of-search.md)).
- **It does not make agent tools.** An AI SDK tool over a retriever is the consumer's code.
- **It does not write the keyword index or the vector index.** elt writes both; this package only queries them ([ADR 0004](./docs/adr/0004-a-keyword-retriever-queries-the-keyword-index-that-elt-writes.md)).

## Who uses it

Each consumer moves to the fusions and the ranked and scored passages of #5400 when it takes this release.

| Consumer                                                                                           | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Record                     |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| April                                                                                              | its bridge's task search fuses `SqliteEmbeddingRetriever` and `SqliteBM25Retriever` with `FusionRetriever` over an elt Vectorizer's contract, then keeps one passage of each task with `Collapse`; its hand collapse of passages to documents became `Collapse`                                                                                                                                                                                                                                                                                                                                                                                                                                                | #5407                      |
| agent-backlog                                                                                      | its search (in agent-plugin until 2026-12-04) fuses the SQLite keyword and embedding retrievers with `FusionRetriever`, in place of the two `toFtsQuery` copies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | #5410                      |
| agent-plugin                                                                                       | the google-tasks search fuses the SQLite keyword and embedding retrievers with `FusionRetriever`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | #5410                      |
| elt                                                                                                | the tests of `@eltjs/vectorizer` read the passage contract that it writes with the retrievers of each engine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | elt #5401                  |
| deepagents                                                                                         | nothing moves: deepagents 9564ec80 (7.30.1, 2026-11-24) deleted `@deepagents/retrieval`, toolbox `search_content_tool` and the orchestrator code that used it, and no connector moved to elt (elt #5405)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | #5406                      |
| deepagents                                                                                         | `ContextStore.searchMessages` (FTS5, `ts_rank`, `CONTAINSTABLE`) moves to the keyword retrievers, with one score direction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | #5417, #4884               |
| `@zukhruf/mteb`                                                                                    | its hybrid search (`fuseRrf`, rsf, dbsf) moves onto `RankFusion`, `ScoreFusion` and `sum()` over ids after this release; MTEB's own edge values stay in its host normalizers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | #5400                      |
| capricious `@capricious/run`                                                                       | `Runner` answers one query of a system, a `Retriever<Q, Passage, RankedPassage<Passage>>`, and ranks each passage's source as the run's document; `InThread` and `OnWorkers` ask it every query of a collection's topics (`packages/run/src/runner.ts`, `answering.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                        | #7685                      |
| capricious `@capricious/cli`                                                                       | a system file declares a function that gives that `Retriever` (`packages/declarations/src/declarations.ts`, re-exported by `@capricious/cli`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | #7685                      |
| capricious `apps/scifact` (retrieval-eval until #8172)                                             | its systems rank with `SqliteBM25Retriever` and `OrMatch` over the `SqliteKeywordIndex` and `SqlitePassageStore` of an FTS5 index that it builds of the corpus (`src/indexing`, `src/systems`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | #7685                      |
| agent-backlog `apps/eval/search` (Nx eval-search; retrieval-eval `apps/agent-backlog` until #8172) | each system builds its own `SqlitePassageStore`, `SqliteKeywordIndex`, `SqliteBM25Retriever` with `OrMatch`, `AndMatch`, `CommonTermsMatch` or a `SqliteMatch` of the eval's own (`KeywordQuery`, `SqliteHits`, `Metadata`), `SqliteEmbeddingRetriever` with `MemoryExactSearch` over `SqlitePassageVectors`, `FusionRetriever` by rank or with `ScoreFusion` (`minMax()` or `distributionBased()`, and `sum()`), `FieldCollapse`, also with `SumScore` as its group score, `RerankRetriever` and `EmbeddingRerankRetriever`, or a `Retriever` of the eval's own (`RetrieveOptions`, `StoredPassage`), over the contract of agent-backlog's ELT index (retrieval-eval 368170d; agent-backlog 6db0747, 0a34b29) | #7685, agent-backlog #8281 |

## The same concepts in other systems

| Concept                                                 | Other systems                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Passage`                                               | LlamaIndex `TextNode` ([schema.py](https://raw.githubusercontent.com/run-llama/llama_index/main/llama-index-core/llama_index/core/schema.py)); LangChain `Document` ([document.ts](https://raw.githubusercontent.com/langchain-ai/langchainjs/main/libs/langchain-core/src/documents/document.ts)); Haystack `Document` ([document.py](https://raw.githubusercontent.com/deepset-ai/haystack/main/haystack/dataclasses/document.py))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `RankedPassage`, `ScoredPassage`                        | MongoDB's "Ranked Pipeline" of `$rankFusion` and the `$score` that `$scoreFusion` requires ([$rankFusion](https://www.mongodb.com/docs/manual/reference/operator/aggregation/rankFusion/), [$scoreFusion](https://www.mongodb.com/docs/manual/reference/operator/aggregation/scoreFusion/)); Lucene `ScoreDoc`; LlamaIndex `NodeWithScore`; .NET `VectorSearchResult<TRecord>{Record, Score}` ([vector search](https://learn.microsoft.com/en-us/dotnet/ai/vector-stores/vector-search))                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `Rescored`                                              | Elasticsearch's rescore changes the score of a hit and keeps the hit; LlamaIndex's rerankers set `node.score` on the same node; LangChain's `CohereRerank` copies a document's metadata and adds `relevance_score`; Haystack's `DocumentJoiner` keeps the other fields of the first document with an id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `Retriever.retrieve`                                    | LlamaIndex `BaseRetriever.retrieve` ([base_retriever.py](https://raw.githubusercontent.com/run-llama/llama_index/main/llama-index-core/llama_index/core/base/base_retriever.py)); LangChain `BaseRetriever` ([retrievers/index.ts](https://raw.githubusercontent.com/langchain-ai/langchainjs/main/libs/langchain-core/src/retrievers/index.ts)); Semantic Kernel `ITextSearch` ([text search](https://learn.microsoft.com/en-us/semantic-kernel/concepts/text-search/text-search-abstractions))                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `QueryBundle`, `QueryType`                              | LlamaIndex `QueryBundle` and `QueryType` (LlamaIndex.TS `@llamaindex/core` 0.6.22, `query-engine/dist/index.d.ts`; [schema.py](https://raw.githubusercontent.com/run-llama/llama_index/main/llama-index-core/llama_index/core/schema.py))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `keywords`                                              | .NET `HybridSearchAsync(searchValue, keywords)` ([IKeywordHybridSearchable.cs](https://raw.githubusercontent.com/dotnet/extensions/main/src/Libraries/Microsoft.Extensions.VectorData.Abstractions/IKeywordHybridSearchable.cs))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `customEmbeddings`                                      | LlamaIndex.TS `QueryBundle.customEmbeddings`; LlamaIndex `custom_embedding_strs`, whose mean the vector retriever searches ([schema.py](https://raw.githubusercontent.com/run-llama/llama_index/main/llama-index-core/llama_index/core/schema.py))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| engine retrievers                                       | Haystack's retrievers for each document store ([retrievers](https://docs.haystack.deepset.ai/docs/retrievers))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| passage store as the root                               | Haystack `PgvectorEmbeddingRetriever(document_store=...)` and `PgvectorKeywordRetriever(document_store=...)` over `PgvectorDocumentStore(schema_name, table_name, language)` ([embedding_retriever.py](https://raw.githubusercontent.com/deepset-ai/haystack-core-integrations/main/integrations/pgvector/src/haystack_integrations/components/retrievers/pgvector/embedding_retriever.py)); LlamaIndex `VectorStoreIndex.as_retriever()`; LangChain `VectorStore.asRetriever()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `topK`, `includeVectors`                                | Haystack `top_k` = 10 ([document_store.py](https://raw.githubusercontent.com/deepset-ai/haystack/main/haystack/document_stores/in_memory/document_store.py)), `return_embedding`; Mastra `topK` = 10 ([pg](https://mastra.ai/reference/vectors/pg)); .NET `IncludeVectors` ([VectorSearchOptions](https://learn.microsoft.com/en-us/dotnet/api/microsoft.extensions.vectordata.vectorsearchoptions-1))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Filter`                                                | Haystack filters ([metadata filtering](https://docs.haystack.deepset.ai/docs/metadata-filtering)); LlamaIndex `MetadataFilters` ([types.py](https://raw.githubusercontent.com/run-llama/llama_index/main/llama-index-core/llama_index/core/vector_stores/types.py)); Qdrant `filter` ([search](https://qdrant.tech/documentation/search/search/))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `FusionRetriever`                                       | LlamaIndex `QueryFusionRetriever` ([fusion_retriever.py](https://raw.githubusercontent.com/run-llama/llama_index/main/llama-index-core/llama_index/core/retrievers/fusion_retriever.py)); LangChain `EnsembleRetriever` ([ensemble.ts](https://raw.githubusercontent.com/langchain-ai/langchainjs/main/libs/langchain-classic/src/retrievers/ensemble.ts)); Elasticsearch `rrf` ([rrf retriever](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/rrf-retriever)); Qdrant `prefetch` ([hybrid queries](https://qdrant.tech/documentation/concepts/hybrid-queries/))                                                                                                                                                                                                                                                                                                                                                            |
| `RankFusion`, `ScoreFusion`, `FusionInput`              | MongoDB `$rankFusion` and `$scoreFusion`, each input pipeline by name with its weight ([$rankFusion](https://www.mongodb.com/docs/manual/reference/operator/aggregation/rankFusion/), [$scoreFusion](https://www.mongodb.com/docs/manual/reference/operator/aggregation/scoreFusion/)); Elasticsearch `rrf` and `linear` retrievers, `retrievers: [{ retriever, weight }]` ([rrf](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/rrf-retriever), [linear](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/linear-retriever)); OpenSearch normalization processor, a normalization and a combination ([normalization processor](https://docs.opensearch.org/latest/search-plugins/search-pipelines/normalization-processor/)); Qdrant `rrf` and `dbsf` ([hybrid queries](https://qdrant.tech/documentation/concepts/hybrid-queries/)); ranx `fuse` ([fusion](https://amenra.github.io/ranx/fusion/)) |
| `minMax`, `distributionBased`, `none`, `reciprocalRank` | Elasticsearch linear `normalizer` `minmax`, `l2_norm`, `none` ([linear](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/linear-retriever)); OpenSearch `min_max`, `l2`, `z_score` and the `rrf` technique ([normalization processor](https://docs.opensearch.org/latest/search-plugins/search-pipelines/normalization-processor/)); MongoDB `minMaxScaler`, `sigmoid`, `none`; Weaviate `relativeScoreFusion` ([hybrid](https://docs.weaviate.io/weaviate/search/hybrid)); Qdrant `dbsf`; Haystack `distribution_based_rank_fusion` ([document_joiner.py](https://raw.githubusercontent.com/deepset-ai/haystack/main/haystack/components/joiners/document_joiner.py)); Vespa `reciprocal_rank` ([phased ranking](https://docs.vespa.ai/en/ranking/phased-ranking.html))                                                                                                                                                       |
| `sum`, `max`, `arithmeticMean`                          | OpenSearch `arithmetic_mean`, `geometric_mean`, `harmonic_mean` ([normalization processor](https://docs.opensearch.org/latest/search-plugins/search-pipelines/normalization-processor/)); MongoDB `combination.method` `avg`; Milvus `sum`, `max`, `avg` ([multi-vector search](https://milvus.io/docs/multi-vector-search.md)); ranx `comb_sum`, `comb_max` ([fusion](https://amenra.github.io/ranx/fusion/)); the greatest score of an id: LlamaIndex `QueryFusionRetriever` `simple` mode, Haystack `DocumentJoiner` `concatenate`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `MultiQueryRetriever`, HyDE                             | LangChain `MultiQueryRetriever` ([multi_query.ts](https://raw.githubusercontent.com/langchain-ai/langchainjs/main/libs/langchain-classic/src/retrievers/multi_query.ts)), `HydeRetriever` ([HyDE](https://docs.langchain.com/oss/javascript/integrations/retrievers/hyde))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `scoreThreshold`                                        | Qdrant `score_threshold` of a search ([search](https://qdrant.tech/documentation/search/search/)); Elasticsearch knn retriever `similarity` ([knn retriever](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/knn-retriever)); LangChain `similarity_score_threshold` with `score_threshold` ([base.py](https://raw.githubusercontent.com/langchain-ai/langchain/master/libs/core/langchain_core/vectorstores/base.py)); Haystack rankers `score_threshold` ([sentence_transformers_similarity.py](https://github.com/deepset-ai/haystack-core-integrations/blob/main/integrations/sentence_transformers/src/haystack_integrations/components/rankers/sentence_transformers/sentence_transformers_similarity.py))                                                                                                                                                                                                              |
| `RerankRetriever`                                       | Elasticsearch `text_similarity_reranker` around a child retriever ([text similarity reranker](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/text-similarity-reranker-retriever)); LangChain `ContextualCompressionRetriever` with `CohereRerank` as its `baseCompressor` ([contextual_compression.ts](https://raw.githubusercontent.com/langchain-ai/langchainjs/main/libs/langchain-classic/src/retrievers/contextual_compression.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `EmbeddingRerankRetriever`                              | LangChain `EmbeddingsFilter` as the `baseCompressor` of a `ContextualCompressionRetriever` ([embeddings_filter.ts](https://raw.githubusercontent.com/langchain-ai/langchainjs/main/libs/langchain-classic/src/retrievers/document_compressors/embeddings_filter.ts)); LlamaIndex `SentenceEmbeddingOptimizer`, which embeds the sentences of each node ([optimizer.py](https://raw.githubusercontent.com/run-llama/llama_index/main/llama-index-core/llama_index/core/postprocessor/optimizer.py)); Haystack `SentenceTransformersDiversityRanker`, which embeds the documents itself ([sentence_transformers_diversity.py](https://github.com/deepset-ai/haystack-core-integrations/blob/main/integrations/sentence_transformers/src/haystack_integrations/components/rankers/sentence_transformers/sentence_transformers_diversity.py))                                                                                                              |
| `PostprocessingRetriever`                               | LangChain `ContextualCompressionRetriever` ([contextual_compression.ts](https://raw.githubusercontent.com/langchain-ai/langchainjs/main/libs/langchain-classic/src/retrievers/contextual_compression.ts)); LlamaIndex `node_postprocessors` ([types.py](https://raw.githubusercontent.com/run-llama/llama_index/main/llama-index-core/llama_index/core/postprocessor/types.py))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `MaximalMarginalRelevance`                              | Elasticsearch `diversify` `lambda` ([diversify retriever](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/diversify-retriever)); Weaviate `balance` ([1.39](https://weaviate.io/blog/weaviate-1-39-release)); Qdrant `mmr` `diversity`, 1 = diverse ([search relevance](https://qdrant.tech/documentation/search/search-relevance/))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `rankWindowSize`                                        | Elasticsearch `rank_window_size` of the `text_similarity_reranker`, `diversify`, `rrf` and `linear` retrievers, at least `size` ([text similarity reranker](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/text-similarity-reranker-retriever), [diversify retriever](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/diversify-retriever)); Elasticsearch and OpenSearch rescore `window_size`; Vespa `rerank-count` ([phased ranking](https://docs.vespa.ai/en/ranking/phased-ranking.html))                                                                                                                                                                                                                                                                                                                                                                                                      |
| `Collapse`                                              | Elasticsearch `collapse` ([standard retriever](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/retrievers/standard-retriever)); Vespa `collapsesize` ([query API](https://docs.vespa.ai/en/reference/api/query.html)); Qdrant `query_points_groups` ([search](https://qdrant.tech/documentation/search/search/)); Solr `nullPolicy` ([collapse and expand results](https://solr.apache.org/guide/solr/latest/query-guide/collapse-and-expand-results.html))                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `ContextWindow`                                         | Haystack `SentenceWindowRetriever` ([sentence_window_retriever.py](https://raw.githubusercontent.com/deepset-ai/haystack/main/haystack/components/retrievers/sentence_window_retriever.py)); LlamaIndex `PrevNextNodePostprocessor`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `LongContextReorder`                                    | LangChain `LongContextReorder` ([reference](https://reference.langchain.com/python/langchain-community/document_transformers/long_context_reorder/LongContextReorder)); Haystack `LostInTheMiddleRanker` ([rankers](https://docs.haystack.deepset.ai/docs/rankers))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| hybrid search in SQL                                    | Alex Garcia's sqlite-vec recipe, RRF k 60 in SQL ([hybrid search](https://alexgarcia.xyz/blog/2024/sqlite-vec-hybrid-search/index.html))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| passage contract                                        | pgai `create_vectorizer` ([API reference](https://raw.githubusercontent.com/timescale/pgai/main/docs/vectorizer/api-reference.md)); Airbyte pgvector ([destination](https://docs.airbyte.com/integrations/destinations/pgvector))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

## Why not an npm package

Checked on 2026-11-23 with `npm pack` of each candidate and no install. The requirements: **R1** takes AI SDK 7 models; **R2** reads tables that exist, on SQLite, Postgres and SQL Server; **R3** has the features (fusion, rerank, MMR, grouping); **R4** takes an `AbortSignal`. No candidate passes all four. R2 decides: every store creates its own tables, and none searches vectors in SQL Server. Node 26.13.0 has no built-in module for retrieval, reranking, BM25 or fusion.

| Package                                | R1                                                                | R2                                                                                              | R3                                                                                    | R4                                |
| -------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------- |
| `llamaindex` 0.12.1                    | fails: only `@llamaindex/vercel`, peer `ai` ^5                    | fails: `@llamaindex/postgres` creates fixed columns; no `node:sqlite` or SQL Server store       | in part: HYBRID and MMR modes, a cutoff, a reranker; no RRF                           | fails: `retrieve` takes no signal |
| `@langchain/core`, `/classic`          | fails: no `ai` import                                             | in part: `PGVectorStore` maps a table, with metadata in one JSONB column; no SQL Server store   | in part: RRF `c` 60, multi-query, HyDE, compression, MMR; no score fusion or collapse | passes: `RunnableConfig.signal`   |
| `@mastra/rag` 2.8.1                    | in part: own model types; `rerank` is not AI SDK `RerankingModel` | fails: `@mastra/pg` and `@mastra/libsql` create their tables; `@mastra/mssql` has no vector API | fails: no RRF or MMR                                                                  | fails: no `AbortSignal`           |
| `@orama/orama` 3.1.18                  | fails: own embedding plugins                                      | fails: an in-memory index of its own, no SQL                                                    | in part: a hybrid mode                                                                | fails: no `AbortSignal`           |
| `@convex-dev/rag` 0.7.9                | passes: peer `ai` ^7                                              | fails: it chunks and embeds into Convex storage                                                 | in part: RRF, filters, neighbour chunks; no rerank or MMR                             | fails: no `AbortSignal`           |
| `@reaatech/hybrid-rag-retrieval` 0.1.1 | fails: depends on `openai`, no `ai` import                        | fails: depends on Qdrant                                                                        | in part: RRF, own BM25, a reranker                                                    | fails: no signal                  |

## API

```ts
// @zukhruf/retrieval
import type { EmbeddingModel, LanguageModel, RerankingModel } from 'ai';

type Metadata = Readonly<Record<string, unknown>>; // the host's own fields
type Passage<M extends Metadata = Metadata> = {
  readonly id: string;
  readonly text: string;
  readonly source: string; // the key of the document that the passage comes from: a row, a file, a page id or a URL (ADR 0031)
  readonly metadata: M;
};
type StoredPassage<M extends Metadata = Metadata> = Passage<M> & {
  readonly seq: number; // the position of the passage in its source
  readonly start: number; // offsets in code points, end exclusive (ADR 0001)
  readonly end: number;
}; // the engine retrievers and the passage stores give it (ADR 0015)
// A list is best first; the place of a passage is its rank (ADR 0021).
type RankedPassage<P extends Passage = Passage> = {
  readonly passage: P;
  readonly vector?: readonly number[];
}; // an order only, such as a web search
type ScoredPassage<P extends Passage = Passage> = RankedPassage<P> & {
  readonly score: number; // finite, higher is better (ADR 0005)
}; // a scored passage is a ranked passage
// A rerank or a fusion replaces the score of an item and keeps its other
// fields (ADR 0024). Rescored<RankedPassage<P>> is ScoredPassage<P>.
type Rescored<I extends RankedPassage> = {
  [K in keyof I as Exclude<K, 'score' | 'vector'>]: I[K]; // each member of a union on its own
} & {
  readonly score: number; // the composite's
  readonly vector?: readonly number[]; // the composite's, when the call asks
};
type RetrievalResult<
  P extends Passage = Passage,
  I extends RankedPassage<P> = RankedPassage<P>, // the item of the list
> = {
  readonly passages: readonly I[]; // best first
  readonly failures: ReadonlyMap<string, UnavailableError>; // by name; empty when none failed (ADR 0014)
};
type UnavailableError = Error & {
  readonly name: `${string}Error` | `${string}Exception`;
}; // of the host or of the package
type UnavailableErrorClass = abstract new (...args: never[]) => UnavailableError; // Error and TypeError do not fit

// The stored fields of P and metadata.<key> of its metadata, with their types.
type StoredField = 'source' | 'seq' | 'start' | 'end';
type FilterFields<P extends Passage> = {
  readonly [F in keyof P & StoredField]: P[F];
} & {
  readonly [
    K in keyof P['metadata'] & string as `metadata.${K}`
  ]: P['metadata'][K];
};
type Filter<P extends Passage = Passage> =
  | {
      readonly operator: 'AND' | 'OR' | 'NOT';
      readonly conditions: readonly Filter<P>[];
    }
  | FilterComparison<P, Pick<P, keyof P & StoredField>> // the stored fields apart, so a composition generic over the metadata writes their values
  | FilterComparison<P>;
type FilterComparison<P extends Passage, Fields = FilterFields<P>> = // a condition on one field
  | {
      // for source and each metadata.<key>: a metadata field of a type parameter takes no value but null
      readonly field: F;
      readonly operator: '==' | '!=' | '>' | '>=' | '<' | '<=';
      readonly value: null;
    }
  | {
      // for each field F of Fields:
      readonly field: F;
      readonly operator: '==' | '!=' | '>' | '>=' | '<' | '<=';
      readonly value: Fields[F] | null;
    }
  | {
      readonly field: F;
      readonly operator: 'in' | 'not in';
      readonly value: readonly Fields[F][];
    };

type RetrieveOptions<P extends Passage = Passage> = {
  readonly topK?: number; // 10
  readonly filter?: Filter<P>;
  readonly includeVectors?: boolean; // false
  readonly signal?: AbortSignal; // rejects with its reason when it aborts
};

type QueryBundle = {
  readonly query: string; // the information need
  readonly keywords?: readonly [string, ...string[]]; // each one phrase; the words of query when absent
  readonly customEmbeddings?: readonly [string, ...string[]]; // [query] when absent; the mean of their vectors; a blank text is a RangeError
};
type QueryType = string | QueryBundle; // a string is { query }
type KeywordQuery =
  // what a keyword match matches: the keywords of the bundle, or its query when it has none
  | {
      readonly kind: 'keywords';
      readonly keywords: readonly [string, ...string[]];
    }
  | { readonly kind: 'text'; readonly text: string };

interface Retriever<
  in Q extends QueryType = QueryType,
  P extends Passage = Passage,
  out I extends RankedPassage<P> = RankedPassage<P>, // RankedPassage<P> or ScoredPassage<P>
> {
  readonly retrieve: (
    query: Q,
    options?: RetrieveOptions<P>,
  ) => Promise<RetrievalResult<P, I>>;
  // The errors that mean "this source did not answer" (ADR 0037). A composite
  // gives those of its retriever, and ModelUnavailableError when it calls a
  // model; a PostprocessingRetriever adds those of its postprocessors, and a
  // FusionRetriever gives NoRetrieverAnsweredError.
  readonly unavailable: readonly UnavailableErrorClass[];
} // a scored retriever is a ranked one; a ranked retriever is not a scored one
// Whether the retriever, postprocessor or store lists the class of the error, for a caller that runs it itself.
function isUnavailableError(
  error: unknown,
  source: { readonly unavailable: readonly UnavailableErrorClass[] },
): error is UnavailableError;
interface BatchRetriever<
  P extends Passage = Passage,
  I extends RankedPassage<P> = RankedPassage<P>,
> extends Retriever<QueryType, P, I> {
  readonly retrieveMany: (
    queries: readonly QueryType[],
    options?: RetrieveOptions<P>,
  ) => Promise<RetrievalResult<P, I>[]>; // one for each query, in their order
}

// A fusion fuses ids (ADR 0020). The ports are generic in their parameter
// only, not in their member (the island rule): a host's fusion, strategy or
// postprocessor is written for its own types with no assertion.
type RankedDoc = { readonly id: string }; // its place in the list is its rank
type ScoreDoc = RankedDoc & { readonly score: number }; // Lucene ScoreDoc
type FusionInput<D extends RankedDoc> = {
  readonly name: string; // every error names it
  readonly docs: readonly D[]; // best first
  readonly weight: number; // finite and 0 or more; at least one input above 0
};
interface Fusion<in D extends RankedDoc> {
  readonly fuse: (inputs: readonly FusionInput<D>[]) => ScoreDoc[]; // best first; a tie keeps the order of first appearance
} // a Fusion<RankedDoc> is a Fusion<ScoreDoc>

interface ListScores {
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly std: number; // population (ddof 0)
  readonly l2: number; // sqrt(Σ s²)
} // each computed on its first read, in the order of the list
interface ScoreNormalizer {
  readonly normalize: (score: number, list: ListScores) => number;
}
interface RankNormalizer {
  readonly normalize: (rank: number, length: number) => number; // rank from 1
}
interface Combination {
  readonly combine: (
    contributions: readonly {
      readonly score: number;
      readonly weight: number;
    }[], // the inputs that hold the id, in input order
  ) => number;
}
function reciprocalRank(options?: { readonly k?: number }): RankNormalizer; // 1 / (k + rank); k 60, an integer of 1 or more
function minMax(): ScoreNormalizer; // (s - min) / (max - min); 1 when all are equal
function distributionBased(): ScoreNormalizer; // mean ± 3σ, not clipped; 0.5 when σ is 0
function none(): ScoreNormalizer; // s
function sum(): Combination; // Σ w·s
function max(): Combination; // the greatest w·s
function arithmeticMean(): Combination; // Σ w·s / Σ w; 0 when Σ w is 0

// A normalized or a combined score that is not finite is a TypeError.
class RankFusion implements Fusion<RankedDoc> {
  constructor(options?: {
    readonly normalizer?: RankNormalizer; // reciprocalRank({ k: 60 })
    readonly combination?: Combination; // sum()
  }); // reads no score
}
class ScoreFusion implements Fusion<ScoreDoc> {
  constructor(options: {
    readonly normalizer: ScoreNormalizer;
    readonly combination: Combination;
  }); // an input score that is not finite is a TypeError
}

class FusionRetriever<
  in Q extends QueryType = QueryType,
  in out P extends Passage = Passage,
  F = unknown, // the fields of a doc besides its id: unknown under a RankFusion, { score: number } under a ScoreFusion
  K extends string = string, // the names of the retrievers
  out I extends RankedPassage<P> = RankedPassage<P>, // the common item of the retrievers; items that differ in fields of their own take a type argument that names their union
> implements Retriever<Q, P, Rescored<I>> {
  // The options are the exported type FusionRetrieverOptions<Q, P, F, K, I>; a
  // host names its lanes with FusionRetrieverOptions<…>['retrievers']. The
  // types that check them have names too: WeightedRetriever, an entry of the
  // record; RetrieverNames, the check of its names; RetrieverGiving, where P
  // and I are inferred; AnyHead, FusionItemKind, IsUnion and FusionRefusal,
  // why heads do not fuse.
  constructor(options: {
    readonly retrievers: Readonly<
      Record<
        K,
        {
          readonly retriever: Retriever<Q, P, I & F>; // each gets the query unchanged
          readonly weight?: number; // 1; finite and 0 or more, at least one above 0
        }
      >
    >; // at least one; no name holds ':'; the lists fuse in the order of the names
    readonly fusion?: Fusion<RankedDoc & F>; // new RankFusion()
    readonly rankWindowSize?: number; // the topK of the call; a positive integer, at least that topK
  }); // each fused item is the item of the first retriever that gives its id, with every field but its score and the first vector a retriever gives; an unavailable retriever is named in failures, 'outer:inner' when nested; none answered: NoRetrieverAnsweredError; a bug aborts the others and rejects once every retriever has settled; the caller's abort rejects with its reason once every retriever has settled
}
class MultiQueryRetriever<
  in out P extends Passage = Passage,
  F = unknown, // as for FusionRetriever
> implements Retriever<QueryType, P, ScoredPassage<P>> {
  constructor(options: {
    readonly retriever: Retriever<QueryType, P, RankedPassage<P> & F>; // gets the query, then each version as a string
    readonly model: LanguageModel;
    readonly queryCount?: number; // 4 versions, besides the query
    readonly fusion?: Fusion<RankedDoc & F>; // new RankFusion(); inputs 'query', 'version 1' … with weight 1
  }); // the failures of the searches merge by name, the first kept; an error of a search aborts the others and rejects once every search has settled; the caller's abort rejects with its reason once the model call or every search has settled
}
class HydeRetriever<
  in out P extends Passage = Passage,
  out I extends RankedPassage<P> = RankedPassage<P>, // the kind of its retriever
> implements Retriever<QueryType, P, I> {
  constructor(options: {
    readonly retriever: Retriever<QueryBundle, P, I>; // gets the query bundle with customEmbeddings: [passage]; its failures pass up
    readonly model: LanguageModel;
  });
}
class RerankRetriever<
  in Q extends QueryType = QueryType,
  in out P extends Passage = Passage,
  out I extends RankedPassage<P> = RankedPassage<P>, // the item of its retriever
> implements Retriever<Q, P, Rescored<I>> {
  constructor(options: {
    readonly retriever: Retriever<Q, P, I>; // any kind; gets the window as its topK; its failures pass up
    readonly model: RerankingModel;
    readonly rankWindowSize?: number; // the topK of the call; a positive integer, at least that topK
    readonly topN?: number; // a positive integer, or a RangeError; every passage when absent
    readonly scoreThreshold?: number; // keeps a relevance >= it; not finite is a RangeError
  }); // the relevance of the model is the score, best first, cut to the topK of the call; each item keeps every other field, its vector included; a relevance that is not finite is a TypeError
}
class EmbeddingRerankRetriever<
  in Q extends QueryType = QueryType,
  in out P extends Passage = Passage,
  out I extends RankedPassage<P> = RankedPassage<P>, // the item of its retriever
> implements Retriever<Q, P, Rescored<I>> {
  constructor(options: {
    readonly retriever: Retriever<Q, P, I>; // any kind; gets the window as its topK; its failures pass up
    readonly model: EmbeddingModel; // embeds the query of the bundle and the text of each passage
    readonly rankWindowSize?: number; // the topK of the call; a positive integer, at least that topK
    readonly topN?: number; // a positive integer, or a RangeError; every passage when absent
    readonly scoreThreshold?: number; // keeps a cosine similarity >= it; not finite is a RangeError
  }); // the cosine similarity is the score, best first, with the vector the model made when the call asks with includeVectors and no other, cut to the topK of the call; each item keeps every other field; a blank information need is a RangeError; a cosine that is not finite is a TypeError
}

interface Postprocessor<
  in out P extends Passage = Passage,
  in out I extends RankedPassage<P> = RankedPassage<P>, // the kind it takes and gives
> {
  readonly postprocess: (
    passages: readonly I[],
    query: string, // the query of the query bundle
    options?: { readonly signal?: AbortSignal },
  ) => Promise<I[]>;
  readonly unavailable: readonly UnavailableErrorClass[]; // the errors that mean that what it calls did not answer
}
class PostprocessingRetriever<
  in Q extends QueryType = QueryType,
  in out P extends Passage = Passage,
  in out I extends RankedPassage<P> = RankedPassage<P>,
> implements Retriever<Q, P, I> {
  constructor(
    options:
      | {
          readonly retriever: Retriever<Q, P, I>; // gets the topK of the call; its failures pass up
          readonly postprocessors: readonly Postprocessor<
            NoInfer<P>,
            NoInfer<I>
          >[]; // P and I come from the retriever
        }
      | {
          readonly retriever: Retriever<Q, P, I>; // gets the window as its topK
          readonly postprocessors: readonly [
            Postprocessor<NoInfer<P>, NoInfer<I>>,
            ...Postprocessor<NoInfer<P>, NoInfer<I>>[],
          ]; // at least one: they run on the window
          readonly rankWindowSize: number; // a positive integer, at least the topK of the call
        },
  ); // gives the first topK of the last postprocessor
}
// Each built-in keeps the kind it gets: postprocess<I extends RankedPassage>(…):
// Promise<I[]>, ContextWindow<M> postprocess<I extends RankedPassage<StoredPassage<M>>>(…),
// and Collapse<P, F> postprocess<I extends RankedPassage<PassageWithField<P, F>>>(…) of passages that have F.
class MaximalMarginalRelevance implements Postprocessor {
  constructor(options: {
    readonly model: EmbeddingModel; // the model of the passage vectors; it embeds the query
    readonly lambda?: number; // 0.5; 1 = relevance only
    readonly topK: number;
  });
}
type ScoreScale = 'additive' | 'similarity'; // keyword scores add up; similarities do not
interface GroupScore<in S extends ScoreScale> {
  readonly aggregate: (score: Fragment, sql: GroupingSqlOf<never, S>) => Fragment; // an SQL aggregate of the score column
}
class MaxScore implements GroupScore<ScoreScale> {} // the best passage; the default, and the one score of an approximate search
class SumScore implements GroupScore<'additive'> {} // the sum; keyword retrievers only
type NullPolicy = 'collapse' | 'expand'; // the passages without a value: one group, or each its own
type MembersShape = 'hits' | 'total'; // what a head carries of its members
type MembersShapeOf<Z extends number> = MembersShape; // 'total' for an InnerHits of size 0, 'hits' for another
type GroupKeys = { readonly field: string; readonly nullPolicy: NullPolicy; readonly over?: GroupKeys; readonly innerHits?: MembersShape }; // what a head carries, outermost first
type LevelKeys = GroupKeys & { readonly innerHits?: never }; // a grouping without members: what over takes
interface Grouping<P extends StoredPassage, in S extends ScoreScale, out K extends GroupKeys> {
  readonly keys: K; // what its heads carry; a host grouping states it, and its cells state the same
  // From a hits relation ("query", "id", "score") to a heads relation
  // ("query", "id", "score", "collapse"): one row per head, unique by id.
  readonly heads: (hits: Fragment, sql: GroupingSql<P, S>) => Fragment;
  // A members relation ("query", "head", "id", "score"): each hit with each
  // head whose groups it falls in, through every level; a head is its own.
  readonly members: (hits: Fragment, sql: GroupingSql<P, S>) => Fragment;
  // Only InnerHits: the heads cut to topK with their "innerHits" cells, and
  // a row for each member they give; the retriever runs it when it is set.
  readonly innerHits?: (hits: Fragment, heads: Fragment, sql: GroupingSql<P, S>) => Fragment;
}
type GroupingBelow<F extends string, S extends ScoreScale, K extends GroupKeys> = // what over takes: a grouping that reads the fields F of any passage
  { readonly keys: K; readonly heads: …; readonly members: … };
type GroupingSql<P extends StoredPassage, S extends ScoreScale = ScoreScale> = GroupingSqlOf<FieldOf<P>, S>;
type SqlValue = string | number | null; // a value that bind takes
interface GroupingSqlOf<in F extends string, out S extends ScoreScale = ScoreScale> { // the fields it reads, the scale of its scores
  readonly scale: S; // the scale of the scores of the search
  sql(text: TemplateStringsArray, ...holes: readonly Fragment[]): Fragment; // a string in a hole does not compile
  bind(value: SqlValue): Fragment; // a parameter
  alias(): Fragment; // a fresh name
  with(relations: readonly (readonly [name: Fragment, relation: Fragment])[], body: Fragment): Fragment; // a WITH; SQL Server puts it at the head of the statement
  query(row: Fragment): Fragment;
  id(row: Fragment): Fragment;
  score(row: Fragment): Fragment;
  collapseOf(row: Fragment): Fragment; // the "collapse" of a heads row
  head(row: Fragment): Fragment; // the "head" of a members row
  field(row: Fragment, field: F): Fragment; // a field of the row's passage
  values(row: Fragment, field: F): { readonly join: Fragment; readonly value: Fragment }; // one row per value; an array gives each element
  collect(value: Fragment, order: Fragment): Fragment; // the values of a group, as one cell
  collapse(options: { readonly field: F; readonly nullPolicy: NullPolicy; readonly values: Fragment; readonly over?: Fragment }): Fragment; // the "collapse" cell
  innerHits(options: { readonly total: Fragment; readonly hits?: Fragment }): Fragment; // the "innerHits" cell; no hits for size 0
}
type CollapseLevel<F extends string, N extends NullPolicy = NullPolicy> = {
  readonly field: F; // a field of the passages, checked by the retriever; an array-typed field is multi-valued
  readonly nullPolicy?: N; // 'collapse'
};
type FieldCollapseKeys<F, Over, N> = { readonly field: F; readonly nullPolicy: N; readonly over?: Over }; // over only for a chain
class FieldCollapse<
  const F extends string, // its field
  S extends ScoreScale = ScoreScale, // the scale it takes
  Over extends LevelKeys | undefined = undefined, // the fields the heads below carry
  B extends string = never, // the fields the grouping below reads
  Score extends GroupScore<S> = MaxScore, // its group score, which an approximate search reads
  const N extends NullPolicy = 'collapse', // its null policy, which a fusion reads
> {
  // The options are the exported type FieldCollapseOptions.
  constructor(
    options: CollapseLevel<F, N> & (
      | { readonly groupScore?: Score & GroupScore<S> } // MaxScore when absent
      | { readonly over: GroupingBelow } // collapses the heads of another grouping; no group score
    ),
  );
  readonly field: F;
  readonly nullPolicy: NullPolicy;
  readonly keys: FieldCollapseKeys<F, Over, N>; // what its heads carry
  readonly groupScore: Score;
  readonly heads: (hits: Fragment, sql: GroupingSqlOf<F | B, S>) => Fragment; // reads its field and those below
  readonly members: (hits: Fragment, sql: GroupingSqlOf<F | B, S>) => Fragment;
}
class InnerHits<
  const F extends string = never, // the field of collapse
  S extends ScoreScale = ScoreScale, // the scale it takes
  K extends LevelKeys = LevelKeys, // the fields the heads of over carry
  B extends string = never, // the fields over reads
  const Z extends number = 3, // the size
> {
  constructor(options: {
    readonly over: GroupingBelow; // a grouping without members; its heads stay
    readonly size?: Z; // 3; 0 gives the total only
    readonly collapse?: CollapseLevel<F>; // one member per value, none of the head's
  }); // the exported type InnerHitsOptions
  readonly keys: K & { readonly innerHits: MembersShapeOf<Z> }; // the keys of over, and its members
  readonly heads: (hits: Fragment, sql: GroupingSqlOf<B, S>) => Fragment; // those of over
  readonly members: (hits: Fragment, sql: GroupingSqlOf<B, S>) => Fragment; // those of over
  readonly innerHits: (hits: Fragment, heads: Fragment, sql: GroupingSqlOf<B | F, S>) => Fragment;
}
type Head<I extends ScoredPassage, K extends GroupKeys> = Rescored<I> & {
  readonly collapse: Collapsed<I['passage'], K>;
} & InnerHitsOf<I['passage'], K>;
type Collapsed<P, K> = {
  readonly field: K['field'];
  readonly nullPolicy: K['nullPolicy']; // what a null in values stands for
  readonly values: readonly GroupValue<P, K['field']>[];
  readonly over?: Collapsed; // the level below, only for a chain
};
type InnerHitsOf<P, K> = HeadMembers<P, K['innerHits']>; // only under an InnerHits
type HeadMembers<P, M extends MembersShape> =
  | { readonly innerHits: { readonly hits: readonly ScoredPassage<P>[]; readonly total: number } } // a size other than 0
  | { readonly innerHits: { readonly total: number } }; // size 0
type ItemOf<P, G> = G extends Grouping ? Head<ScoredPassage<P>, keys of G> : ScoredPassage<P>;
type PassageField<P> = keyof P & StoredField | `metadata.${keyof P['metadata']}`; // a field that a Collapse names
type PassageWithField<P, F> = Omit<P, 'metadata'> & { readonly metadata: { readonly [key of F's 'metadata.<key>']?: unknown } }; // the passages that hold F (ADR 0033)
type CollapseOptions<F> = {
  readonly field?: F; // a field of P, as in a filter; 'source' when absent, for every passage type (ADR 0031)
  readonly size?: number; // 1
  readonly nullPolicy?: 'collapse' | 'expand'; // 'collapse': the passages without a value are one group; 'expand': each is its own
};
class Collapse<
  P extends Passage = StoredPassage,
  F extends PassageField<P> = PassageField<P>, // the field as written: a stored field of P, or 'metadata.<key>' of its metadata
> implements Postprocessor<P> {
  // Keeps the first size passages of each value, in the order of the list;
  // reads no score.
  constructor(options?: CollapseOptions<F>);
  // Only passages that have F, of either kind: a constraint, so a composition
  // generic over its passage type holds a Collapse (ADR 0033).
  postprocess<I extends RankedPassage<PassageWithField<P, F>>>(
    passages: readonly I[],
  ): Promise<I[]>;
}
class LongContextReorder implements Postprocessor {}
// Its unavailable is that of its store.
class ContextWindow<M extends Metadata = Metadata> implements Postprocessor<
  StoredPassage<M>
> {
  constructor(options: {
    readonly store: PassageStore<M>; // M comes from the store
    readonly windowSize?: number; // 3
  });
}

interface PassageStore<M extends Metadata = Metadata> {
  get(
    ids: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<ReadonlyMap<string, StoredPassage<M>>>;
  neighbours(options: {
    readonly source: string;
    readonly seq: number;
    readonly windowSize: number;
    readonly signal?: AbortSignal;
  }): Promise<StoredPassage<M>[]>;
  readonly unavailable: readonly UnavailableErrorClass[]; // the errors that mean that the store did not answer
}

type ModelName = Pick<ModelIdentity, 'provider' | 'modelId'>;
class ModelMismatchError extends Error {
  readonly name: 'ModelMismatchError';
  readonly stored: ModelName;
  readonly query: ModelName;
}
class VectorMissingError extends Error {
  readonly name: 'VectorMissingError';
  readonly passageId: string;
}
class PassageGapError extends Error {
  readonly name: 'PassageGapError';
  readonly source: string;
  readonly start: number; // the end of the passages before the gap
  readonly end: number; // the start of the passage after it
}
// SQL Server refused the approximate search; cause: the error of the engine (ADR 0026).
class ApproximateSearchUnavailableError extends Error {
  readonly name: 'ApproximateSearchUnavailableError';
  constructor(options: { readonly cause: unknown });
}
// The package's own kinds of a retriever that could not answer: the family of the two classes below, never thrown itself (ADR 0014).
abstract class RetrieverUnavailableError extends Error {
  abstract readonly name:
    | 'ModelUnavailableError'
    | 'NoRetrieverAnsweredError';
}
// A model call of the package failed (ADR 0036).
class ModelUnavailableError extends RetrieverUnavailableError {
  readonly name: 'ModelUnavailableError';
  readonly cause: ModelCallError; // of @zukhruf/model-middleware/calls; its failure gives the kind
  constructor(failed: ModelCallError);
}
class NoRetrieverAnsweredError extends RetrieverUnavailableError {
  readonly name: 'NoRetrieverAnsweredError';
  readonly failures: ReadonlyMap<string, UnavailableError>; // cause: an AggregateError of them
  constructor(failures: ReadonlyMap<string, UnavailableError>);
}

// Each engine entry also exports, as types only, every type of
// @zukhruf/retrieval that its own declarations use, so a host that imports one
// entry can name each type it gets. Import the classes, such as FieldCollapse,
// from @zukhruf/retrieval.

// @zukhruf/retrieval/sqlite
class SqlitePassageStore<
  M extends Metadata = Metadata,
> implements PassageStore<M> {
  constructor(options: {
    readonly database: DatabaseSync; // node:sqlite
    readonly passages: string;
    readonly metadata: (columns: Metadata) => M; // the other columns of a row; (columns) => columns keeps them
  });
}
class SqliteEmbeddingRetriever<
  in out M extends Metadata = Metadata,
  G extends Grouping<StoredPassage<M>, 'similarity', GroupKeys> | undefined = undefined,
> implements BatchRetriever<StoredPassage<M>, ItemOf<StoredPassage<M>, G>> {
  constructor(options: {
    readonly model: EmbeddingModel;
    readonly search: SqliteVectorSearch<M, NoInfer<NonNullable<G>>>; // SqliteExactSearch or MemoryExactSearch
    readonly scoreThreshold?: number; // keeps a score >= it, from -1 to 1; not finite is a RangeError
    readonly grouping?: G; // topK counts heads; no SumScore
  });
}
class SqlitePassageVectors<M extends Metadata = Metadata> {
  constructor(options: {
    readonly store: SqlitePassageStore<M>;
    readonly table: string; // id, vector, model, in the database of the store
  });
}
interface SqliteVectorSearch<M extends Metadata, in G = never> {
  readonly vectors: SqlitePassageVectors<M>; // a search of another engine does not fit
  storedIdentities(signal: AbortSignal | undefined): Promise<ModelIdentity[]>;
  search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: G | undefined,
  ): Promise<(ScoredPassage<StoredPassage<M>> | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>)[][]>;
}
type SimilarityGrouping<M extends Metadata> = Grouping<StoredPassage<M>, 'similarity', GroupKeys>; // what an exact search groups
class SqliteExactSearch<M extends Metadata = Metadata>
  implements SqliteVectorSearch<M, SimilarityGrouping<M>> {
  constructor(vectors: SqlitePassageVectors<M>); // vec_distance_cosine in SQL: install() or sqlite-vec
}
class MemoryExactSearch<M extends Metadata = Metadata>
  implements SqliteVectorSearch<M, SimilarityGrouping<M>> {
  constructor(vectors: SqlitePassageVectors<M>); // the vectors of an identity in one Float32Array, read again after a change
}
class SqliteKeywordIndex<M extends Metadata = Metadata> {
  constructor(options: {
    readonly store: SqlitePassageStore<M>;
    readonly table: string; // the FTS5 table, in the database of the store
  }); // loads retrieval_bm25 into the connection of the store: open it with allowExtension: true, else a TypeError
}
type SqliteHits =
  | {
      readonly match: string; // the FTS5 query that finds the passages
      readonly scored: number; // how many of its first phrases score them
      readonly weights?: readonly number[]; // one weight for each column of the FTS5 table, in column order, as bm25(index, w1, w2, …); a missing one is 1
    }
  | 'none'; // no row can match, so no statement runs
interface SqliteCounts {
  holding(match: string, atMost: number): number; // units that hold the FTS5 query: passages, or heads under a grouping
  total(): number; // units of the passages
}
interface SqliteMatch<M extends Metadata> {
  readonly index: SqliteKeywordIndex<M>; // the index it searches; a match of another engine does not fit
  hits(query: KeywordQuery, counts: SqliteCounts): SqliteHits; // a match finds passages; the retriever scores, filters, groups, orders and cuts them
}
class AndMatch<M extends Metadata = Metadata> implements SqliteMatch<M> {
  constructor(index: SqliteKeywordIndex<M>); // every term
}
class OrMatch<M extends Metadata = Metadata> implements SqliteMatch<M> {
  constructor(index: SqliteKeywordIndex<M>); // any term
}
class CommonTermsMatch<
  M extends Metadata = Metadata,
> implements SqliteMatch<M> {
  constructor(
    index: SqliteKeywordIndex<M>,
    options: { readonly cutoffFrequency: number }, // a count, or a share under 1; not positive and finite is a RangeError
  );
}
class SqliteBM25Retriever<
  in out M extends Metadata = Metadata,
  G extends Grouping<StoredPassage<M>, 'additive', GroupKeys> | undefined = undefined,
> implements Retriever<QueryType, StoredPassage<M>, ItemOf<StoredPassage<M>, G>> {
  constructor(options: {
    readonly matching: SqliteMatch<M>;
    readonly grouping?: G; // topK counts heads
    readonly k1?: number; // how fast a repeated term stops adding; finite, 0 or more; 1.2 when absent
    readonly b?: number; // how much a long passage is pulled down; 0 to 1; 0.75 when absent
  });
}

// @zukhruf/retrieval/postgres
// PostgresQueryable is the port of @zukhruf/sql/postgres: query(sql, parameters, { signal }), $1 for the first.
class PostgresPassageStore<
  M extends Metadata = Metadata,
> implements PassageStore<M> {
  constructor(options: {
    readonly queryable: Pick<PostgresQueryable, 'query'>; // NodePostgresQueryable or PostgresJsQueryable
    readonly schema?: string; // the search_path of the session when absent
    readonly passages: string;
    readonly metadata: (columns: Metadata) => M; // the other columns of a row; (columns) => columns keeps them
  });
}
class PgvectorEmbeddingRetriever<
  in out M extends Metadata = Metadata,
  G extends Grouping<StoredPassage<M>, 'similarity', GroupKeys> | undefined = undefined,
> implements BatchRetriever<StoredPassage<M>, ItemOf<StoredPassage<M>, G>> {
  constructor(options: {
    readonly model: EmbeddingModel;
    readonly search: PostgresVectorSearch<M, NoInfer<NonNullable<G>>>; // such as new PgvectorExactSearch(vectors); one that runs G
    readonly scoreThreshold?: number; // keeps a score >= it, from -1 to 1; not finite is a RangeError
    readonly grouping?: G; // topK counts heads; no SumScore; HnswSearch takes one FieldCollapse of MaxScore
  });
}
class PostgresPassageVectors<M extends Metadata = Metadata> {
  constructor(options: {
    readonly store: PostgresPassageStore<M>;
    readonly table: string; // the passage vectors (id, vector, model), in the schema of the store
  });
}
interface PostgresVectorSearch<M extends Metadata, in G = never> { // G: the groupings it runs
  readonly vectors: PostgresPassageVectors<M>; // the vectors it reads; a search of another engine does not fit
  readonly groupings?: (grouping: G) => void; // a type only, never set
  storedIdentities(signal: AbortSignal | undefined): Promise<ModelIdentity[]>;
  search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: G | undefined,
  ): Promise<(ScoredPassage<StoredPassage<M>> | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>)[][]>; // one list per query vector, best first; heads under a grouping
}
type SimilarityGrouping<M extends Metadata> = Grouping<StoredPassage<M>, 'similarity', GroupKeys>; // what an exact search groups
type ApproximateGrouping<M extends Metadata> = FieldCollapse<FieldOf<StoredPassage<M>>, 'similarity', undefined, never, MaxScore, NullPolicy>; // what an approximate search groups
class PgvectorExactSearch<
  M extends Metadata = Metadata,
> implements PostgresVectorSearch<M, SimilarityGrouping<M>> {
  constructor(vectors: PostgresPassageVectors<M>); // <=> over every vector, also beside an HNSW index; groups every hit
}
class HnswSearch<
  M extends Metadata = Metadata,
> implements PostgresVectorSearch<M, ApproximateGrouping<M>> {
  constructor(vectors: PostgresPassageVectors<M>); // ORDER BY <=> LIMIT, which an HNSW index serves; iterative scan in strict order; groups by the exclude-seen walk, best effort
}
class PostgresKeywordIndex<M extends Metadata = Metadata> {
  constructor(options: {
    readonly store: PostgresPassageStore<M>;
    readonly column: string; // the tsvector column of the passages
    readonly configuration?: string; // 'english'
  });
}
type PostgresHits =
  | { readonly sql: string; readonly parameters: readonly unknown[] } // columns "id" and "score"; not ordered, cut or filtered
  | 'none'; // no row can match, so no statement runs
interface PostgresCounts {
  holding(query: string, atMost: number): Promise<number>; // units under the call's filter that hold the tsquery: passages, or heads under a grouping
}
interface PostgresMatch<M extends Metadata> {
  readonly index: PostgresKeywordIndex<M>; // the index it searches; a match of another engine does not fit
  hits(
    query: KeywordQuery,
    options: Omit<RetrieveOptions<StoredPassage<M>>, 'topK'>,
    counts: PostgresCounts, // DropMostFrequent counts through it
  ): Promise<PostgresHits>; // the retriever filters, groups, orders and cuts them
}
// no OR on Postgres
class AllWords<M extends Metadata = Metadata> implements PostgresMatch<M> {
  constructor(index: PostgresKeywordIndex<M>); // every term, by ts_rank_cd
}
class DropMostFrequent<
  M extends Metadata = Metadata,
> implements PostgresMatch<M> {
  constructor(
    index: PostgresKeywordIndex<M>,
    options?: { readonly dropTokensThreshold?: number }, // 10, passages or heads under a grouping; not positive and finite is a RangeError
  );
}
class PgvectorKeywordRetriever<
  in out M extends Metadata = Metadata,
  G extends Grouping<StoredPassage<M>, 'additive', GroupKeys> | undefined = undefined,
> implements Retriever<QueryType, StoredPassage<M>, ItemOf<StoredPassage<M>, G>> {
  constructor(options: {
    readonly matching: PostgresMatch<M>;
    readonly grouping?: G; // topK counts heads
  });
}

// @zukhruf/retrieval/sqlserver
// SqlServerQueryable is the port of @zukhruf/sql/sqlserver: query(sql, parameters, { signal }), @p0 for the key p0.
class SqlServerPassageStore<
  M extends Metadata = Metadata,
> implements PassageStore<M> {
  constructor(options: {
    readonly queryable: Pick<SqlServerQueryable, 'query'>; // MssqlDataSource
    readonly schema?: string; // the default schema of the user when absent
    readonly passages: string;
    readonly metadata: (columns: Metadata) => M; // the other columns of a row; (columns) => columns keeps them
  });
}
class SqlServerEmbeddingRetriever<
  in out M extends Metadata = Metadata,
  G extends Grouping<StoredPassage<M>, 'similarity', GroupKeys> | undefined = undefined,
> implements BatchRetriever<StoredPassage<M>, ItemOf<StoredPassage<M>, G>> {
  constructor(options: {
    readonly model: EmbeddingModel;
    readonly search: SqlServerVectorSearch<M, NoInfer<NonNullable<G>>>; // such as new ExactSearch(vectors); one that runs G
    readonly scoreThreshold?: number; // keeps a score >= it, from -1 to 1; not finite is a RangeError
    readonly grouping?: G; // topK counts heads; no SumScore; ApproximateSearch takes one FieldCollapse of MaxScore
  });
}
class SqlServerPassageVectors<M extends Metadata = Metadata> {
  constructor(options: {
    readonly store: SqlServerPassageStore<M>;
    readonly table: string; // the passage vectors (id, vector, model), in the schema of the store
  });
}
interface SqlServerVectorSearch<M extends Metadata, in G = never> { // G: the groupings it runs
  readonly vectors: SqlServerPassageVectors<M>; // the vectors it reads; a search of another engine does not fit
  readonly groupings?: (grouping: G) => void; // a type only, never set
  storedIdentities(signal: AbortSignal | undefined): Promise<ModelIdentity[]>;
  search(
    vectors: readonly (readonly number[])[],
    identity: ModelIdentity,
    options: CheckedRetrieveOptions<StoredPassage<M>>,
    grouping: G | undefined,
  ): Promise<(ScoredPassage<StoredPassage<M>> | Head<ScoredPassage<StoredPassage<M>>, GroupKeys>)[][]>; // one list per query vector, best first; heads under a grouping
}
type SimilarityGrouping<M extends Metadata> = Grouping<StoredPassage<M>, 'similarity', GroupKeys>; // what an exact search groups
type ApproximateGrouping<M extends Metadata> = FieldCollapse<FieldOf<StoredPassage<M>>, 'similarity', undefined, never, MaxScore, NullPolicy>; // what an approximate search groups
class ExactSearch<
  M extends Metadata = Metadata,
> implements SqlServerVectorSearch<M, SimilarityGrouping<M>> {
  constructor(vectors: SqlServerPassageVectors<M>); // VECTOR_DISTANCE over every vector; groups every hit
}
class ApproximateSearch<
  M extends Metadata = Metadata,
> implements SqlServerVectorSearch<M, ApproximateGrouping<M>> {
  constructor(vectors: SqlServerPassageVectors<M>); // VECTOR_SEARCH over a DiskANN index of version 3; groups by the exclude-seen walk, best effort
}
class SqlServerKeywordIndex<M extends Metadata = Metadata> {
  constructor(options: {
    readonly store: SqlServerPassageStore<M>;
    readonly table: string; // the base table with the full-text index on [text], in the schema of the store
  });
}
type SqlServerHits =
  | {
      readonly sql: string;
      readonly parameters: Readonly<Record<string, unknown>>;
    } // columns [id] and [score]; not ordered, filtered or cut to the call's topK
  | 'none'; // no row can match, so no statement runs
interface SqlServerMatch<M extends Metadata> {
  readonly index: SqlServerKeywordIndex<M>; // the index it searches; a match of another engine does not fit
  hits(
    query: KeywordQuery,
    options: { readonly topK?: number }, // the hits may stop at the best topK; given only when the call has no filter and no grouping
  ): Promise<SqlServerHits>; // the retriever filters, orders and cuts them
}
class FreeText<M extends Metadata = Metadata> implements SqlServerMatch<M> {
  constructor(index: SqlServerKeywordIndex<M>); // FREETEXTTABLE, or an ISABOUT of the keywords
}
class ContainsAll<M extends Metadata = Metadata> implements SqlServerMatch<M> {
  constructor(index: SqlServerKeywordIndex<M>); // CONTAINSTABLE, phrases joined by AND
}
class ContainsAny<M extends Metadata = Metadata> implements SqlServerMatch<M> {
  constructor(index: SqlServerKeywordIndex<M>); // CONTAINSTABLE, phrases joined by OR
}
class SqlServerKeywordRetriever<
  in out M extends Metadata = Metadata,
  G extends Grouping<StoredPassage<M>, 'additive', GroupKeys> | undefined = undefined,
> implements Retriever<QueryType, StoredPassage<M>, ItemOf<StoredPassage<M>, G>> {
  constructor(options: {
    readonly matching: SqlServerMatch<M>;
    readonly grouping?: G; // topK counts heads
  });
}
```

## Documentation

**Recipes**

- [Search with an instruction-tuned embedding model](./docs/recipes/search-with-an-instruction-tuned-model.md)
- [Make your own retriever, store or queryable stop when the signal aborts](./docs/recipes/make-your-own-retriever-store-or-session-stop-when-the-signal-aborts.md)
- [Tune BM25's k1 and b for your corpus](./docs/recipes/tune-bm25-k1-and-b-for-your-corpus.md)

**Decisions**

- [ADR 0001](./docs/adr/0001-the-package-is-the-query-side-of-rag-and-reads-a-passage-contract-that-elt-writes.md): the package is the query side of RAG and reads a passage contract that elt writes (superseded in part by ADR 0015, ADR 0022, ADR 0026 and ADR 0027).
- [ADR 0002](./docs/adr/0002-a-retriever-is-a-port-for-any-source.md): a retriever is a port for any source (superseded in part by ADR 0013, ADR 0014, ADR 0015 and ADR 0021).
- [ADR 0003](./docs/adr/0003-an-embedding-retriever-runs-the-vector-search-in-the-sql-of-its-engine-one-query-or-a-batch.md): an embedding retriever runs the vector search in the SQL of its engine, one query or a batch (superseded in part by ADR 0013, ADR 0014, ADR 0026 and ADR 0032).
- [ADR 0004](./docs/adr/0004-a-keyword-retriever-queries-the-keyword-index-that-elt-writes.md): a keyword retriever queries the keyword index that elt writes (superseded in part by ADR 0013, ADR 0018, ADR 0027 and ADR 0034).
- [ADR 0005](./docs/adr/0005-a-score-is-higher-for-a-better-passage.md): a score is higher for a better passage (superseded in part by ADR 0016, ADR 0019, ADR 0021 and ADR 0034).
- [ADR 0006](./docs/adr/0006-a-retriever-gives-10-passages-when-the-caller-gives-no-topk.md): a retriever gives 10 passages when the caller gives no topK.
- [ADR 0007](./docs/adr/0007-reciprocal-rank-fusion-is-the-default-fusion-with-k-60-and-ranks-from-1.md): reciprocal rank fusion is the default fusion, with k 60 and ranks from 1 (superseded in part by ADR 0014, ADR 0016, ADR 0020 and ADR 0023, amended by ADR 0024).
- [ADR 0008](./docs/adr/0008-a-search-is-composed-of-retrievers-that-wrap-retrievers-and-a-list-of-postprocessors.md): a search is composed of retrievers that wrap retrievers and a list of postprocessors (superseded in part by ADR 0013, ADR 0014, ADR 0016, ADR 0017, ADR 0019, ADR 0020, ADR 0021, ADR 0023 and ADR 0037).
- [ADR 0009](./docs/adr/0009-a-filter-has-the-shape-of-haystacks-filters.md): a filter has the shape of Haystack's filters (superseded in part by ADR 0015).
- [ADR 0010](./docs/adr/0010-an-embedding-retriever-refuses-a-query-model-whose-identity-differs-from-the-stored-vectors.md): an embedding retriever refuses a query model whose identity differs from the stored vectors.
- [ADR 0011](./docs/adr/0011-the-package-is-in-the-base-layer.md): the package is in the base layer (superseded in part by ADR 0020, amended by ADR 0036).
- [ADR 0012](./docs/adr/0012-the-package-is-zukhruf-retrieval-and-its-port-is-retriever-with-retrieve-after-go.md): the package is @zukhruf/retrieval, and its port is Retriever with retrieve, after Go.
- [ADR 0013](./docs/adr/0013-a-query-is-a-string-or-a-query-bundle-with-a-text-for-each-kind-of-search.md): a query is a string or a query bundle, with a text for each kind of search (superseded in part by ADR 0015, ADR 0018, ADR 0020 and ADR 0021).
- [ADR 0014](./docs/adr/0014-a-retrieve-call-answers-with-the-retrievers-that-answered-and-names-those-that-were-unavailable.md): a retrieve call answers with the retrievers that answered and names those that were unavailable (superseded in part by ADR 0020, ADR 0029, ADR 0036 and ADR 0037).
- [ADR 0015](./docs/adr/0015-a-passage-is-typed-by-its-metadata-and-only-a-stored-passage-has-source-seq-start-and-end.md): a passage is typed by its metadata, and only a stored passage has source, seq, start and end (superseded in part by ADR 0020, ADR 0021, ADR 0031 and ADR 0033).
- [ADR 0016](./docs/adr/0016-a-scored-passage-may-have-no-score-and-a-list-is-in-the-retrievers-order.md): a scored passage may have no score, and a list is in the retriever's order (superseded by ADR 0021).
- [ADR 0017](./docs/adr/0017-every-async-port-takes-an-optional-abort-signal-and-a-composite-rejects-at-once-when-it-aborts.md): every async port takes an optional abort signal, and a composite rejects at once when it aborts (superseded in part by ADR 0021, ADR 0029 and ADR 0030).
- [ADR 0018](./docs/adr/0018-each-keyword-retriever-matches-in-the-strongest-form-of-its-engine.md): each keyword retriever matches in the strongest form of its engine (superseded in part by ADR 0027 and ADR 0034).
- [ADR 0019](./docs/adr/0019-a-score-threshold-belongs-to-the-embedding-retriever-or-to-rerank-where-the-scale-of-the-score-is-known.md): a score threshold belongs to the embedding retriever or to Rerank, where the scale of the score is known (superseded in part by ADR 0021 and ADR 0022).
- [ADR 0020](./docs/adr/0020-a-fusion-is-a-rank-fusion-or-a-score-fusion-over-ids-with-a-normalizer-for-each-list-and-a-combination.md): a fusion is a rank fusion or a score fusion over ids, with a normalizer for each list and a combination.
- [ADR 0021](./docs/adr/0021-a-retriever-says-whether-it-gives-scores-a-ranked-passage-has-none-and-a-scored-passage-always-has-one.md): a retriever says whether it gives scores: a ranked passage has none, and a scored passage always has one (superseded in part by ADR 0023, amended by ADR 0024).
- [ADR 0022](./docs/adr/0022-a-reranker-may-embed-the-text-of-the-candidates-when-the-query-runs.md): a reranker may embed the text of the candidates when the query runs (superseded in part by ADR 0023, amended by ADR 0024).
- [ADR 0023](./docs/adr/0023-a-composite-that-fuses-reranks-or-diversifies-asks-its-retriever-for-a-rank-window-and-gives-the-topk-of-the-call.md): a composite that fuses, reranks or diversifies asks its retriever for a rank window and gives the topK of the call.
- [ADR 0024](./docs/adr/0024-a-composite-that-reranks-or-fuses-keeps-the-fields-of-each-item-and-replaces-only-its-score.md): a composite that reranks or fuses keeps the fields of each item and replaces only its score.
- [ADR 0025](./docs/adr/0025-a-collapse-puts-the-passages-without-a-value-in-one-group-or-each-in-its-own-group.md): a collapse puts the passages without a value in one group, or each in its own group.
- [ADR 0026](./docs/adr/0026-the-sql-server-embedding-retriever-holds-a-vector-search-exact-or-approximate.md): the SQL Server embedding retriever holds a vector search, exact or approximate.
- [ADR 0027](./docs/adr/0027-a-keyword-retriever-holds-a-match-of-its-engine-over-its-keyword-index.md): a keyword retriever holds a match of its engine over its keyword index (superseded in part by ADR 0028 and ADR 0034).
- [ADR 0028](./docs/adr/0028-field-collapsing-runs-in-the-sql-of-the-engine-and-topk-counts-groups.md): field collapsing runs in the SQL of the engine, and topK counts groups.
- [ADR 0029](./docs/adr/0029-a-fan-out-rejects-only-when-every-search-has-settled.md): a fan-out rejects only when every search has settled (superseded in part by ADR 0030 and ADR 0037).
- [ADR 0030](./docs/adr/0030-a-call-settles-only-after-the-work-it-started-has-settled.md): a call settles only after the work it started has settled.
- [ADR 0031](./docs/adr/0031-every-passage-carries-the-document-it-comes-from-as-its-source.md): every passage carries the document it comes from, as its source.
- [ADR 0032](./docs/adr/0032-the-sqlite-embedding-retriever-holds-a-vector-search-in-sql-or-in-memory.md): the SQLite embedding retriever holds a vector search, in SQL or in memory.
- [ADR 0033](./docs/adr/0033-a-collapse-checks-its-field-by-a-constraint-of-postprocess-so-a-generic-composition-holds-one.md): a Collapse checks its field by a constraint of postprocess, so a generic composition holds one.
- [ADR 0034](./docs/adr/0034-the-sqlite-keyword-retriever-scores-with-lucenes-bm25-through-a-native-fts5-function-and-takes-k1-and-b.md): the SQLite keyword retriever scores with Lucene's BM25 through a native FTS5 function, and takes k1 and b (superseded in part by ADR 0035).
- [ADR 0035](./docs/adr/0035-a-sqlite-match-states-per-column-weights-and-retrieval-bm25-applies-them-as-fts5-does.md): a SQLite match states per-column weights, and retrieval_bm25 applies them as FTS5 does.
- [ADR 0036](./docs/adr/0036-a-failed-model-call-makes-the-retriever-that-made-it-unavailable.md): a failed model call makes the retriever that made it unavailable (superseded in part by ADR 0037).
- [ADR 0037](./docs/adr/0037-a-retriever-declares-the-error-classes-that-mean-its-source-did-not-answer.md): a retriever declares the error classes that mean its source did not answer.

## Development

- `npx nx run retrieval:test` runs the tests, SQL Server, Postgres and the others in Docker.
- `npx nx run retrieval:test-azure` runs the tests of `ApproximateSearch` (`src/**/*.azure.spec.ts`) against an Azure SQL Database, by hand and never on CI, because no container builds a DiskANN index of version 3. It reads `AZURE_SQL_SERVER`, `AZURE_SQL_DATABASE`, `AZURE_SQL_USER` and `AZURE_SQL_PASSWORD` from `~/.config/zukhruf/azure-sql.env`. The firewall of the server admits one IP address, so when the public address of the machine changes the run fails with "Client with IP address … is not allowed to access the server" until the rule takes the new address (`az sql server firewall-rule update … --start-ip-address <ip> --end-ip-address <ip>`). Each test makes its own schema of 3,000 passages and drops it.
- `npx nx run retrieval:native` builds the native library `retrieval_bm25` of `src/sqlite/native/retrieval_bm25.c` with zig, for the six platforms, into `lib/<platform>-<arch>/` (`.so`, `.dylib` or `.dll`), as [sqlite-open](../sqlite/open/README.md#development) builds its own. `build` runs it first. The build script is a copy of sqlite-open's ([docs/copied-from-sqlite-open.md](./docs/copied-from-sqlite-open.md)).
