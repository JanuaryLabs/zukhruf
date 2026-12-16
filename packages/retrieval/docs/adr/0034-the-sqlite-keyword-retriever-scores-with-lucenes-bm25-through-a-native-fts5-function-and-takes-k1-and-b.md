# The SQLite keyword retriever scores with Lucene's BM25 through a native FTS5 function, and takes k1 and b

Superseded in part on 2026-12-16 (#8401) for column weights. A match states one weight for each column of the FTS5 table, and `retrieval_bm25(index, k1, b, scored, w1, w2, …)` weights the hits of each column as FTS5's `bm25()` does ([ADR 0035](./0035-a-sqlite-match-states-per-column-weights-and-retrieval-bm25-applies-them-as-fts5-does.md)).

Status: Accepted 2026-12-10 (backlog #7499).

Decision-makers: Ezz, on one split that the evidence did not decide: a native library that every host must load, so each host opens its keyword index connection with `allowExtension: true` (#7499 decision 324, 2026-12-10: "go, the native FTS5 auxiliary function retrieval_bm25 (hosts must open SQLite with allowExtension: true)"); the zukhruf session retrieval-eval-report-page (the design and the probe, 2026-12-10) and the zukhruf session zukhruf-32 (the measurements of 2026-12-16), from the evidence below.

`SqliteBM25Retriever` scored with FTS5's `bm25()`. That function has two faults when you compare it with Lucene, Elasticsearch, OpenSearch, Solr and Anserini (#7499, reproduced on 2026-12-10):

- `k1` and `b` are constants: `const double k1 = 1.2; const double b = 0.75;` (sqlite `ext/fts5/fts5_aux.c`, `fts5Bm25Function`). Every engine leader lets a caller set them (Lucene `BM25Similarity(k1, b)`, Anserini `-bm25.k1` and `-bm25.b`).
- The IDF is `log((N - n + 0.5) / (n + 0.5))`, and FTS5 sets it to `1e-6` when it is 0 or less (`fts5Bm25GetData`). A term in half of the passages or more adds about 0 to the score. Lucene's IDF is `log(1 + (N - n + 0.5) / (n + 0.5))`, which is always positive (`BM25Similarity.idf`).

`node:sqlite` cannot register an FTS5 auxiliary function. It has `function`, `aggregate`, `createModule` and `loadExtension`, and the FTS5 API needs `sqlite3_bind_pointer`, which it does not expose (Node 26 `doc/api/sqlite.md`). FTS5 itself names a custom auxiliary function as the way to change its ranking (sqlite.org/fts5.html, section 7).

## Decision

The package ships a native FTS5 auxiliary function, `retrieval_bm25(index, k1, b, scored)`, and `SqliteBM25Retriever` takes `k1?` and `b?`.

- `retrieval_bm25` is `fts5Bm25Function` and `fts5Bm25GetData` of `fts5_aux.c` with four changes: `k1` and `b` come from the arguments; the IDF is Lucene's, with no clamp; only the first `scored` phrases add to the score; there are no column weights. It is built by zig for the six platforms of `@zukhruf/sqlite-open`, as that package builds `persist_wal` ([sqlite-open ADR 0006](../../../sqlite/open/docs/adr/0006-zig-builds-every-native-library-in-one-linux-job.md)).
- `SqliteKeywordIndex` loads the library into the connection of its store when it is made. SQLite keeps the function on the connection, not on the `DatabaseSync` object, so after `close()` and `open()` the function is gone: `SqliteBM25Retriever` runs its statement, and only when SQLite answers "no such function: retrieval_bm25" it loads the library and runs the statement once more (EAFP). It does not load before each statement, because SQLite keeps one handle for each load on the connection (review of 2026-12-16). A connection that does not allow extensions is a `TypeError` that names `allowExtension: true`. There is no fallback to `bm25()`.
- `SqliteBM25Retriever` takes `k1?` (finite, 0 or more; default 1.2) and `b?` (0 to 1; default 0.75), as Lucene's defaults. A value out of range is a `RangeError`, and so is a `scored` of a host match that is not a whole number of 1 or more.
- A match finds passages, and the retriever scores them. `SqliteHits` is `{ match, scored } | 'none'`. `CommonTermsMatch` writes `(held OR …) AND (rare OR …)` with `scored` = the held phrases, so each phrase scores once, as Lucene's `CommonTermsQuery` scores each term once. Before, a rare phrase scored twice.
- The function differs from Lucene's `BM25Similarity` in three ways, each kept from FTS5's `bm25()`. The length of a passage is exact, where Lucene keeps it in one byte (Anserini's `AccurateBM25Similarity` and bm25s also use the exact length). A keyword of more than one token has its own document frequency, the rows that hold the whole phrase, where Lucene's `PhraseQuery` adds the IDF of each term. `N` and `avgdl` count every row of the index, a row of no tokens too, where Lucene's `docCount` counts only the documents that hold a term of the field: with one row of text `!!!` beside three real passages, `memory` scores 0.4816 against Lucene's 0.4458 (review of 2026-12-16). Counting only rows with tokens would cost a scan of the index for each query.

The value of this change is the tunable `k1` and `b`. Lucene's IDF comes with it as the leaders' formula, not as a gain: on the six sets below it changes no score significantly.

## Considered Options

- **BM25 in SQL** (`n` from a `MATCH` count, `f` from `highlight()`, `D` from the `%_docsize` shadow table). It gives the same top-10 lists, but it is 65 times slower (294 ms against 4.4 ms median per SciFact query), and it reads shadow tables, which fts5.html section 9 says "should not be accessed directly by the user".
- **BM25 from the `fts5vocab` tables.** The `instance` table has no constraint on `doc`, so `D` for a row needs a scan of every token of the index.
- **A virtual table or a scalar function in JavaScript.** Neither gets an FTS5 context, so each needs the statistics of the SQL option, at its cost.
- **Keep `bm25()` and document it.** `k1` and `b` stay fixed, and the measurements below show that a tuned `k1` and `b` gain on agent-backlog's search.
- **A fallback to `bm25()`** when the connection does not allow extensions. It gives two scorers, and the caller does not know which one ranked the passages.
- **`k1` and `b` on the match.** The scorer belongs to the searcher (Lucene `IndexSearcher.setSimilarity`). On the match, two matches over one index could score with different settings in one fusion.
- **A variant option** (bm25s `method=`). No engine leader has one, and Kamphuis, de Vries, Boytsov and Lin (ECIR 2020, "Which BM25 Do You Mean?") found no variant better by a significant margin.
- **Default 0.9/0.4** (Anserini). Every engine defaults to 1.2/0.75, and 0.9/0.4 is significantly worse on three of the six sets below.
- **`tokenchars '-_'`** for the third fault of #7499 (unicode61 splits `memory-curator` at `-`). It gains on no set, and it loses on SciFact (−0.0148, p 0.015). The tokenizer stays `unicode61`; elt's DDL already lets a host choose another one (elt #7977).

## Consequences

- Each host opens the connection of its keyword index with `allowExtension: true`. The hosts land that line before the release: agent-plugin #7774, elt #7775, mteb #7776, agent-backlog #7777, capricious #7778, April #8569. A read-only connection can load it: `open(path, { readOnly: true, allowExtension: true })` of `@zukhruf/sqlite-open` loads the library, scores, and still refuses a write (probe of 2026-12-16).
- A host that runs under Node's permission model (`--permission`) cannot load an extension, so it cannot use `SqliteKeywordIndex`.
- The scores of every SQLite keyword search change. The top-10 list changes for 277 of SciFact's 300 queries (2026-12-10 probe: 23 of 300 stay the same). The quality does not change significantly at the defaults.
- A host gains only when it tunes `k1` and `b` on its own queries. agent-backlog does that after the release (agent-backlog #8567).
- The build script and the loader copy sqlite-open's. This is strike 2 of the Rule of Three: [docs/copied-from-sqlite-open.md](../copied-from-sqlite-open.md), and backlog #8568 until a third consumer.

## Confirmation

The measurements of 2026-12-16 use a paired randomization test (two-sided, 20,000 seeded sign flips) on per-query nDCG@10. The index is FTS5 with `porter unicode61` and external content, and the query is `OrMatch`'s. The sets are SciFact (mteb/scifact d56462d0, 300 test queries, 5,183 passages) and five sets of ezzabuzaid/agent-backlog-search (fa8776b5, 6,987 items). Probes and outputs are in the scratch folder named on #7499.

| Set                        | Queries | `bm25()` | Lucene IDF 1.2/0.75 (p) | `k1`/`b` tuned, held out (p) |
| -------------------------- | ------- | -------- | ----------------------- | ---------------------------- |
| agent-backlog search       | 96      | 0.4516   | 0.4554 (1.00)           | **0.4904 (0.027)**           |
| agent-backlog similar      | 25      | 0.5332   | 0.4971 (0.061)          | 0.5667 (0.29)                |
| agent-backlog duplicate    | 46      | 0.4405   | 0.4347 (0.56)           | 0.4238 (0.40)                |
| similar, synthetic queries | 300     | 0.8604   | 0.8605 (1.00)           | 0.8659 (0.18)                |
| duplicate, synthetic       | 300     | 0.9120   | 0.9135 (0.61)           | **0.9181 (0.019)**           |
| SciFact                    | 300     | 0.6863   | 0.6835 (0.48)           | 0.6836 (0.55)                |

- "Tuned, held out" is 2-fold cross-validation: `k1` in {0.5, 0.9, 1.2, 1.5, 2.0} and `b` in {0.3, 0.5, 0.75, 0.9} are chosen on one half of the queries and scored on the other half, over 10 seeded splits.
- Stop words (Lucene's 33 English stop words) out of the query, or out of the index and the query, gain significantly on no set. FTS5's IDF clamp acts as a stop-word filter: on SciFact, Lucene's IDF with the stop words out of the query is 0.6859, against 0.6863.
- The cost is the cost of `bm25()`: 4.36 ms against 4.50 ms median per SciFact query (2026-12-10 probe, one core of the devbox).
- Golden scores: on the 4 passages of the #7499 review, the function gives the hand-computed Lucene score of each passage with a difference of 0, at 1.2/0.75, 0.9/0.4, 1.2/0 and 1.2/1. The step-1 mutation proofs caught 12 of 12 mutants, of the C source and of the loader.
- Sources: sqlite `ext/fts5/fts5_aux.c` (`fts5Bm25GetData`, `fts5Bm25Function`); Lucene `BM25Similarity.java` (`idf`, defaults 1.2 and 0.75); Anserini `SearchCollection.java` (`-bm25.k1` 0.9, `-bm25.b` 0.4); Tantivy `src/query/bm25.rs` (`const K1`, `const B`).
