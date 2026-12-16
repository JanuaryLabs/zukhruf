# A SQLite match states per-column weights, and retrieval_bm25 applies them as FTS5 does

Status: Accepted 2026-12-16 (backlog #8401).

Decision-makers: Ezz, on one split that the evidence did not decide: whether to start the column-weights part of #8401 now, before the rest of the package's completeness work ("Start #8401 weights now", 2026-12-16); the zukhruf session zukhruf-32, from the evidence below.

ADR 0034 moved the score of the SQLite keyword retriever into `retrieval_bm25`, a native FTS5 auxiliary function, and made a match give `SqliteHits` = `{ match, scored }`: an FTS5 query and the count of its phrases that score. It dropped FTS5's column weights, because the keyword index that elt writes has one column, `text`. Before ADR 0034, a host match gave its own SQL and could call `bm25(index, w1, w2)`. agent-backlog's eval did that: its `TitleWeightMatch` ranks a title hit above a body hit over an FTS5 table of two columns, title and body, and #8401's screen (agent-backlog #8281) found that a title weight beats any-word-windows on lookup-search dev. After `@zukhruf/retrieval` 0.8.580, that match no longer compiles, and no `SqliteHits` can state a weight.

#8401 had already found that field weights pass the zero-consumer test: field weight is a fact of BM25F and of FTS5's `bm25(idx, w1, w2, …)`, not of one host, and the leaders put it in the text ranker (Elasticsearch `combined_fields` with per-field boosts, FTS5 column weights, Meilisearch `attributeRank`).

## Decision

`SqliteHits` gains an optional `weights`: one weight for each column of the FTS5 table, in column order, as the arguments of FTS5's `bm25(idx, w1, w2, …)`. A missing weight is 1, as in FTS5. `retrieval_bm25(index, k1, b, scored, w1, w2, …)` weights the count of each phrase in each column by that column's weight before the BM25 saturation, as `fts5Bm25Function` does: the term frequency of a phrase is the sum over the columns of weight × hits, with one document length for the row. Its IDF stays Lucene's (ADR 0034), and `scored` still cuts the phrases that add.

- `SqliteBM25Retriever` passes `weights` after its other parameters, on every path that runs `retrieval_bm25`. A weight that is not a finite number of 0 or more is a `RangeError` before any statement; more weights than columns is an SQL error of the function.
- The built-in matches (`AndMatch`, `OrMatch`, `CommonTermsMatch`) give no weights, so their scores do not change.
- A phrase or proximity boost needs no new field: a host match writes it into its FTS5 query and counts its phrases in `scored`, as agent-backlog's `PhraseBoostMatch` does.

## Considered Options

- **Re-express a column weight in the host as extra title-only clauses** (`title : "term"`, as Lucene's `most_fields`). It runs on 0.8.580 with no package change, but it is a different ranking from the one #8401's screen measured, and every host that weighs a field would write the same clauses.
- **Weights on the retriever** (`new SqliteBM25Retriever({ weights })`), as `k1` and `b`. Weights belong to the columns of the index that a match searches, and two matches over two indexes can share one retriever's `k1` and `b` but not one weight list; ADR 0034 keeps what a match finds on the match.
- **Weights on `SqliteKeywordIndex`.** The same index serves a title-weighted and an unweighted match in agent-backlog's eval, so the weight is a property of the search, not of the table.
- **BM25F with a length per field** (Robertson and Zaragoza). FTS5 keeps one length for each row and column, but its own `bm25()` uses the row length; following FTS5 keeps `retrieval_bm25` equal to `bm25()` at Lucene's IDF, which the golden tests of ADR 0034 rest on.

## Consequences

- agent-backlog's `TitleWeightMatch` gives `{ match, scored, weights: [titleWeight, 1] }` and its seven eval systems run again; its `PhraseBoostMatch` gives `{ match, scored }`.
- `SqliteHits` is still a closed shape for hosts: a host match states what to find and how to weigh the columns, and the package scores.
- The rest of #8401 (column weights for the index that elt writes, which keeps one column) waits for elt's keyword index to keep columns.

## Confirmation

- Golden scores, computed by a JavaScript evaluation of the formula that is independent of the C and matched within 1e-12 (`src/sqlite/sqlite-bm25-retriever.test.ts`): the query `cache eviction` over an FTS5 table `fts5(title, body)` of four rows, k1 1.2 and b 0.75. With no weights and with `[1, 1]`, the order is t2 t1 t3 (0.5458, 0.4549, 0.1545). With `[2, 1]` and with `[2]` (the body weighs 1), the title hit t1 rises to 0.6347 and leads; with `[10, 1]` it scores 0.9284; with `[0, 1]` it scores 0 and drops to last. The golden tables of ADR 0034 (four k1 and b settings, `AndMatch`, `CommonTermsMatch`) pass with no line changed, so the built-in matches score as before.
- The weights hold on every path that runs `retrieval_bm25`: no grouping, `FieldCollapse` and `InnerHits`, each after the store is closed and opened again, at `[10, 1]`.
- Errors: NaN, -1 and Infinity as a weight are each a `RangeError` before any statement compiles; through direct SQL, -1, Infinity, NULL and the text `'2'` are each an SQLite error that names the column; more weights than columns is `ERR_SQLITE_ERROR` with the function's message. A query that matches no row raises no weight error, because FTS5 calls an auxiliary function only for a row; the `RangeError` check catches the bad values before that.
- Type test: `weights: ['2']` on `SqliteHits` does not compile (`type-tests/published-types.ts`, 109 marked errors). No mutation proves it, because the type tests read the built declarations.
- Mutation proofs (write-test's mutate.mjs, 2026-12-16; the C mutants built with zig with the Linux flags of the native target): 13 of 13 caught, over a baseline of 95 of 95. In the C: the weight ignored, title and body weights swapped, a missing weight read as 0, extra weights ignored, no check of weight < 0, of finiteness, or of the type, the weights read one argument early. In the retriever: the weights dropped from the SQL, no `RangeError` check, a check that takes -1, a check that refuses only NaN, and a check of only the first weight.
