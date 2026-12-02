# Field collapsing runs in the SQL of the engine, and topK counts groups

Status: Accepted 2026-12-01 (backlog #5789, #6863).

Amended on 2026-12-02 (S2, #5789) for the columns of the hits. The hits carry the key of a passage and its score only (on SQLite `"rowid"` and `"score"`), and the retriever joins the passages table to them, as a Lucene Query gives document ids and scores and the Collector loads each document by its id. A relation that also held every passage column renamed a metadata column called `score` to `"score:1"` when the retriever wrapped it (probe `~/.claude/scratch/5789-s2a/probe.mjs`), and `passageRows` keeps each metadata column under its own name. A grouping reads its field through the same join. Without a grouping the statement is new text, and its query plan is the same as before (`EXPLAIN QUERY PLAN`: the FTS5 scan, then the passages by primary key, then the sort). On Postgres the plans stay the same on Postgres 18, the version the package tests and ADR 0018 names, because its self-join elimination removes the join back to the passages on their unique `id`; with `enable_self_join_elimination = off`, as on Postgres 17 and older, the results stay the same and the plan gains that join (probe `~/.claude/scratch/5789-s2b/probe.ts`, `after-sje-off.json`). On SQL Server the hits are `[id]` and `[score]` of the full-text table function, and the retriever gives `topK` to the match only when the call has no filter (and, from S4, no grouping), so `FreeText` keeps `top_n_by_rank`. In one database the old and the new statement get the same actual plans; across fresh databases the plan of a filtered search with many hits varies from run to run, with the same results (probe `~/.claude/scratch/5789-s2c/probe.ts`, `ab.json`).

Decision-makers: Ezz, on four splits that the evidence did not decide: the shape of the API, against an option object shaped by one host ("we force the host into our design. we don't design for the host. this is std package. what we offer is composable and extensible design"); the vector search of Postgres ("cannot we support both and make this host choice just like sql server?"); the short result of a postprocessor ("Named error"); and the approval of the API on paper, with its ports, a public `GroupingSql`, the adapter for a mixed fusion, and the reach of the error to host filters. The zukhruf session mutex-57, from the probes and the sources below. The papers are in `~/.agent-backlog/handoff/zukhruf-retrieval-collapse-5789/`: `paper.md` (the mechanism and the leaders), `survey.md` (every use case and consumer), `api.md` with `api-sketch/` (the approved API, tsc-clean), and `probes/`.

**Field collapsing** (result grouping) keeps the best passage of each value of a field, so that one document, product or person fills one place in the list. Before this record the package had one collapse: `Collapse`, a postprocessor in `PostprocessingRetriever` ([ADR 0008](./0008-a-search-is-composed-of-retrievers-that-wrap-retrievers-and-a-list-of-postprocessors.md), [ADR 0025](./0025-a-collapse-puts-the-passages-without-a-value-in-one-group-or-each-in-its-own-group.md)). It drops passages inside the rank window, so the call can give fewer than `topK` with no error (#6863):

- `probes/composites.mjs`, against the built package: ranks a1..a4, b1, c1; `Collapse({ size: 1 })`, `topK: 3`. A window of 3 gives `['A']`. A window of 6 gives `['A', 'B', 'C']`.
- A window cannot be chosen in advance. On a skewed corpus (52,000 passages; one source owns the 1,000 best, 5 sources own the next 1,000), windows of 10, 50, 100, 500 and 1,000 all give 1 group. The window must be 2,560 to give 10 groups (`probes/sqlite-collapse.out.json`, `postprocessorAtWindow` and `postprocessorWindowNeeded`).
- [ADR 0023](./0023-a-composite-that-fuses-reranks-or-diversifies-asks-its-retriever-for-a-rank-window-and-gives-the-topk-of-the-call.md) refuses a window under `topK` because "the call would give fewer passages than it asked for with no error". A collapse inside the window gives the same result, unchecked.

Two consumers need the count of groups. datahub's proposal search gives the 10 nearest chunks, so a user can see fewer than 10 proposals (datahub #6837); its staff search reads 30 passages and groups them by `user_id` in JS. Meddit collapses in its own Postgres statement on a multi-valued key, with a sum score, a second collapse and members, and its `limit` counts groups (`survey.md` §2, C1 to C5).

The leaders split a search in two. Lucene, and so Elasticsearch, has a **Query** that finds and scores hits, and a **Collector** that decides what is kept: the top N hits, or the top N groups (`SinglePassGroupingCollector`, which Elasticsearch puts in place when `collapse` is set: `sources/es-QueryPhaseCollectorManager.java:575-590`; the group key is its own port, `GroupSelector`, `sources/es-SinglePassGroupingCollector.java:39,314-315`). Each Strategy of this package (`SqliteMatch`, `PostgresMatch`, `SqlServerMatch` of [ADR 0027](./0027-a-keyword-retriever-holds-a-match-of-its-engine-over-its-keyword-index.md), `SqlServerVectorSearch` of [ADR 0026](./0026-the-sql-server-embedding-retriever-holds-a-vector-search-exact-or-approximate.md)) did both jobs: it wrote its own `ORDER BY … LIMIT topK`.

| Parameter                                   | What the leaders do                                                                                                                                                                                    | Count     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| What `topK` counts when a collapse is on    | groups: Elasticsearch, OpenSearch distinct groups, Solr, Milvus, Qdrant, Weaviate, Typesense `per_page`, Vespa `max(n)`; items with a cap per group: 3                                                 | 8 / 3     |
| The key                                     | one stored field: Elasticsearch, OpenSearch, Solr collapse, Milvus, Qdrant, Weaviate, Algolia, Meilisearch, Chroma, Vespa `collapsefield`                                                              | 10        |
| A multi-valued key                          | each value its own group: Vespa, Qdrant, Weaviate; the whole array: Typesense; rejected: Elasticsearch, OpenSearch, Solr, Milvus                                                                       | 3 / 1 / 4 |
| The group score                             | the best member, by default: 8 engines; an aggregate (sum, avg): Elasticsearch `score_mode`, Vespa `order(-sum())`, LlamaIndex, Dai and Callan's SumP                                                  | 8 / 4     |
| The group score of vectors                  | the best only: Elasticsearch nested kNN ("Nested kNN queries only support score_mode=max"), Vespa multi-vector HNSW                                                                                    | 2 of 2    |
| Members (inner hits)                        | opt-in, heads only by default: Elasticsearch `inner_hits` (size 3), OpenSearch, Solr expand (`expand.rows=0` for a count)                                                                              | 3 of 3    |
| A second collapse                           | on the members: Elasticsearch's second level; on the heads: Solr's chained collapse filters                                                                                                            | 2         |
| A collapse as a postprocessor, short result | OpenSearch's collapse processor documents it ("will likely result in fewer than size results"); Vespa `FieldCollapsingSearcher` retries 5 times, then trims                                            | 2 of 2    |
| A fusion of collapsed lists                 | per child, then fused on the group: OpenSearch 3.10 `hybrid_collapse_distinct_groups_enabled`, Elasticsearch `collapse` on a child `standard` retriever                                                | 2         |
| An approximate grouped vector search        | best effort: Qdrant (5 "collect" and 5 "fill" searches that exclude full groups, `sources/qdrant-grouping-driver.rs:7-8,95-135`); in the graph walk: Elasticsearch nested kNN, Vespa multi-vector HNSW | 1 / 2     |

The sources of each row are in `survey.md` §1.2, §3.2 and §5, and `paper.md` §2.

## Decision

The collapse runs in the SQL of the engine retriever, so `topK` counts groups. A Strategy gives its **hits**, a **grouping** turns hits into **heads**, and the retriever orders and cuts. M strategies and N groupings compose through one relation, with no class for each pair, as Lucene's Query and Collector do.

- **A match and an exact vector search give `hits(...)`.** The hits are an unordered SQL relation that is not cut, with fixed columns: `"query"` (the index in a batch), `"score"` (higher is better), `"id"`, each passage column, and `"groups"`. `SqliteMatch`, `PostgresMatch` and `SqlServerMatch` give `hits(...)` in place of `retrieve(...)`. `AndMatch`, `OrMatch`, `CommonTermsMatch`, `AllWords`, `DropMostFrequent`, `ContainsAll`, `ContainsAny` and `FreeText` drop their `ORDER BY` and `LIMIT`. A SQL Server match passes `top_n_by_rank` only when no grouping is set, because that cut counts keys, not groups. The exact vector searches (`ExactSearch` on SQL Server, the new `PgvectorExactSearch`, and SQLite's built-in scan) give hits too.
- **The retriever writes one statement.** It applies its optional `grouping`, then `ORDER BY score DESC, id`, then the top `topK` for each query. Without a grouping, the SQL is the same text as before. Each engine retriever takes `grouping?`, and its item is a `ScoredPassage` without one, a `Head` with one.
- **The ports.** `Grouping<P, S, Shape>` (the Collector) turns hits into heads. `GroupScore<S>` gives the score of a group as an SQL aggregate. `GroupingSql<P>` is a public, typed SQL builder that the package implements for each engine. A host writes a `Grouping` or a `GroupScore` only through it: values are always parameters, and a string in a hole does not compile.
- **The parts are classes**, as the rest of the package (`new Collapse(…)`, `new DropMostFrequent(…)`), not curried factories:
  - `FieldCollapse { field, groupScore?, over? }`. The key is one stored field. The type of the field decides whether it is multi-valued: an array-typed field (`readonly string[]`) puts a passage in the group of each value, as Vespa, Qdrant and Weaviate do. There is no flag. Passages without a value follow [ADR 0025](./0025-a-collapse-puts-the-passages-without-a-value-in-one-group-or-each-in-its-own-group.md). A passage that heads several groups is one head, which carries every value it stands for, because a list of this package is unique by id. `over` nests one collapse over the heads of another, as Solr chains collapse filters.
  - `MaxScore`, the default, takes the best passage of the group. `SumScore` (SumP) adds the scores, and it takes keyword scores only: a sum over every vector ranks the document with the most passages (`survey.md` §1.3.6), and Elasticsearch and Vespa allow only the best for vectors.
  - `InnerHits { over, size = 3, collapse? }` adds the members of each head: the other hits of its group, best first, at most `size`, with a `total`. `size: 0` gives the total only, as Solr's `expand.rows=0`. `collapse` is Elasticsearch's second level. It is a decorator over any grouping, a host grouping too, because Elasticsearch runs inner hits as a phase after the collapse.
- **Exact or approximate, as the host picks for each engine.** The grouping is exact on SQLite, on the Postgres keyword retriever and `PgvectorExactSearch`, and on the SQL Server keyword retriever and `ExactSearch`. An HNSW or DiskANN index serves only `ORDER BY distance LIMIT`, so it cannot give a relation of hits. `HnswSearch` and `ApproximateSearch` run the grouping inside their walk instead, as Qdrant does: each step takes the nearest passage whose value is not yet headed. This is best effort: the search can give fewer groups, or other groups, than the exact search, with no error, and each class says so in its doc comment. On an approximate search the types refuse a chain, a `SumScore` and a host aggregate. The SQL Server walk must fit the limits of `VECTOR_SEARCH`: the inner `ORDER BY` names only the distance (42271), `TOP` with `OFFSET` is refused (10741), and it never sends `FORCE_ANN_ONLY` (ADR 0026; `~/.claude/scratch/v3-5475/REPORT.md`).
- **Postgres gets a vector search strategy.** `PgvectorEmbeddingRetriever` takes `{ model, search }`, with `PgvectorExactSearch` or `HnswSearch`, in place of `{ store, vectors }`. This supersedes the part of ADR 0026 that says Postgres needs no strategy because the planner picks the HNSW index for the same SQL. A grouped exact search and the HNSW walk that excludes the groups it has seen are different SQL, and a grouped plan cannot use the HNSW order in one pass (`paper.md` §3.2). So the choice changes the SQL, and on SQL Server that made it a Strategy.
- **A fusion merges on the group value.** `FusionRetriever` compiles for two forms only: every child plain, which fuses on `Passage.id` as before; or every child grouped on one single-valued field, which fuses on the value of that field. A merged group takes its head (and its members) from the child that ranks the group higher. The score is the fusion's ([ADR 0024](./0024-a-composite-that-reranks-or-fuses-keeps-the-fields-of-each-item-and-replaces-only-its-score.md)). A mix of grouped and plain children, two fields, or a multi-valued field is a named type error. An explicit adapter turns groups back into plain passages, so a host can fuse a grouped child with a plain one on purpose.
- **A rerank needs no change.** `RerankRetriever` and `EmbeddingRerankRetriever` rerank the heads, as Elasticsearch's rescore and Solr's ReRank do after a collapse.
- **`Collapse` stays as a postprocessor, for lists that no engine holds**: a live source, a host retriever over an API, a fusion of mixed sources (Meddit's DOI collapse, `survey.md` C2).
- **#6863: a named error.** `Postprocessor` gets an optional `readonly topK`, the most items it gives, as Elasticsearch's `diversify` retriever has a `size` beside its `rank_window_size`. `MaximalMarginalRelevance` declares its `topK`. `Collapse` declares none. `PostprocessingRetriever` rejects with `RankWindowTooSmallError { topK, rankWindowSize, kept }` when its retriever gave the whole window, so more matches can lie past it, and the postprocessors leave fewer than the smaller of the call's `topK` and every declared `topK`. When the retriever gave less than the window, the source has no more, the short list is true, and the call gives it. The rule reads declared numbers, not classes, so a host postprocessor that drops is held to it. A host relevance filter is caught on purpose: a threshold belongs to a retriever or a rerank that knows the scale ([ADR 0019](./0019-a-score-threshold-belongs-to-the-embedding-retriever-or-to-rerank-where-the-scale-of-the-score-is-known.md)).
- **`DropMostFrequent` counts groups for its threshold** when its retriever groups. Step S4 measures it.

```ts
const byProposal = new InnerHits({
  over: new FieldCollapse<ProposalChunk>({ field: 'source' }),
  size: 3,
});
new FusionRetriever({
  retrievers: {
    vector: new SqlServerEmbeddingRetriever({
      model,
      search: new ExactSearch(vectors),
      grouping: byProposal,
    }),
    keyword: new SqlServerKeywordRetriever({
      matching: new FreeText(index),
      grouping: byProposal,
    }),
  },
}); // topK: 10 gives 10 proposals, each with its best chunk, 3 more and a total
```

Supersedes in part:

- [ADR 0008](./0008-a-search-is-composed-of-retrievers-that-wrap-retrievers-and-a-list-of-postprocessors.md), for `Collapse`: it serves lists that no engine holds; an engine retriever collapses in its SQL.
- [ADR 0020](./0020-a-fusion-is-a-rank-fusion-or-a-score-fusion-over-ids-with-a-normalizer-for-each-list-and-a-combination.md), for the key of a fusion of grouped children.
- [ADR 0023](./0023-a-composite-that-fuses-reranks-or-diversifies-asks-its-retriever-for-a-rank-window-and-gives-the-topk-of-the-call.md), for a postprocessor that drops passages inside the window.
- [ADR 0026](./0026-the-sql-server-embedding-retriever-holds-a-vector-search-exact-or-approximate.md), for "Postgres needs no search strategy".
- [ADR 0027](./0027-a-keyword-retriever-holds-a-match-of-its-engine-over-its-keyword-index.md), for the port of a match: `hits(...)` in place of `retrieve(...)`.

## Considered Options

- **`collapse: { stages, innerHits }` on each engine retriever** (`survey.md` §4.2). Rejected by Ezz: one option object whose array encodes the steps of one host (Meddit). Members are not a decorator, so a host grouping cannot get them, and each new kind of step is a new field in the package.
- **One scalar field with the best score only** (`paper.md` §6). Meddit stays outside: its key is multi-valued, its score is a sum, and it collapses twice.
- **`collapse` in `RetrieveOptions`, for each call** (Elasticsearch's request-level `collapse`). The options of a call reach every retriever below it, also those that cannot honour it: `LiveRetriever`, a host retriever, `HydeRetriever` and `MultiQueryRetriever`. ADR 0023 rejected a window for each call for the same reason.
- **A decorator that collapses any retriever** (the withdrawn `CollapseRetriever` of #5759). It cannot change the SQL of its child, so it collapses a window and is short again, or it guesses. 0 leaders build a counted collapse from a window.
- **A refill loop in `PostprocessingRetriever`** (Vespa's `FieldCollapsingSearcher`, `sources/vespa-FieldCollapsingSearcher.java:101-137`). The `Retriever` port has no offset, so each retry asks for a larger `topK`. On the skewed corpus Vespa's loop made 5 queries, read 682 rows and ended with 1 group of 10 (`probes/sqlite-collapse.out.json`, `vespaRefill`). It stays short, at more cost.
- **Document the short result**, as OpenSearch's collapse processor does. It contradicts ADR 0023 inside one package. Ezz chose the named error.
- **A class for each Strategy and grouping** (`GroupedAllWords`, `GroupedExactSearch`, …). That is M×N classes, and a host grouping cannot join. Lucene splits Query from Collector to avoid this.
- **A grouping as a closed union of tags** (`{ kind: 'max' | 'sum' | 'fold' }`). Each host rule becomes a change in the package.
- **Exact search only on Postgres, or a choice by the index that exists.** The grouped exact search at 1M rows costs 1,432 ms against 356 ms for the walk (`probes/postgres-1m.out.json`), and the two are different SQL, so the planner cannot pick. Ezz chose both, as on SQL Server.
- **For #6863, `instanceof MaximalMarginalRelevance`, a flag `drops: 'cap' | 'data'`, or postprocessors that return `{ passages, exhausted }`.** A class check shuts out a host cap. A flag without its number lets the two disagree. A new return type changes every postprocessor for one fact.

## Consequences

- Breaking changes, with no alias. A host match implements `hits(...)`, not `retrieve(...)`. `PgvectorEmbeddingRetriever` takes `{ model, search }`. A `PostprocessingRetriever` whose postprocessors drop inside a full window now rejects. The hosts change after the release: datahub #6837 and #6885, Meddit #6884.
- `topK` counts heads on every exact plan. The rows read do not change, because an exact plan already reads every match; the cost is a sort for each group in place of a top-N sort. The ratios to the ungrouped search, on the 52,000-passage corpus (`survey.md` §4.5, medians on a loaded machine, so ratios only):

  | Shape                                    | SQLite keyword | SQLite exact vectors | Postgres keyword | Postgres exact vectors | SQL Server keyword | SQL Server exact vectors |
  | ---------------------------------------- | -------------- | -------------------- | ---------------- | ---------------------- | ------------------ | ------------------------ |
  | Best passage of each source (`MaxScore`) | 2.8×           | 5.8×                 | 1.7×             | 2.4×                   | 1.5×               | 0.8×                     |
  | Sum of each source (`SumScore`)          | 4.8×           | 9.0×                 | 2.6×             | 2.8×                   | 1.8×               | 1.8×                     |
  | Multi-valued key                         | 7.2×           | 15.6×                | 3.6×             | 5.7×                   | 3.1×               | 4.4×                     |
  | Best passage + 3 members + total         | 4.2×           | 8.7×                 | not run          | not run                | not run            | not run                  |

- On an HNSW table a grouped search has a real price. At 1M rows (`probes/postgres-1m.out.json`), the ungrouped HNSW search takes 1.3 ms. The exact grouped search takes about 1,100× that, with every true group. The walk takes about 270×, and finds 7 of the 10 true groups (8 with `hnsw.max_scan_tuples` at 100,000). The host picks.
- A later collapse on a finer key than an earlier one compiles and does nothing useful. A host `Grouping` can break the contract of the hits (lose `"groups"`, give a row twice), and a host can declare a `shape` that its SQL does not give: its own tests must check it.
- `GroupingSql` is the first public SQL surface of the package.

What stays UNVERIFIED:

- **SQL Server's approximate grouped search** (the walk with `TOP (1) WITH APPROXIMATE` over a DiskANN index of version 3). That index exists only on Azure SQL Database, Fabric and Managed Instance (ADR 0026), and no container gives it. Step S6 tests what can run.
- **The recall of the Postgres walk at 1M rows with a multi-valued key.** At 52,000 rows its recall is 1.0 (`probes/survey-postgres-shapes.out.json`, shape H); at 1M rows with a single-valued key it is 0.7.
- **`DropMostFrequent` counting groups.** Typesense's behaviour with `group_by` was not read; step S4 measures it.
- **The SQL Server form of members and a total in one statement.** The probe used two temp tables (23.7× the ungrouped exact search).

## Confirmation

- The design compiles: `npx tsc --noEmit -p api-sketch/tsconfig.json` exits 0 with TypeScript 7.0.2 (`api.md` §8). `api-sketch/illegal.ts` holds 14 `@ts-expect-error` lines, and a run with the directives stripped showed each error for its reason: a sum over vectors, a key the passage lacks, a chain or a sum or a host aggregate on an approximate search, grouped and plain children fused, two keys fused, a multi-valued key fused, `group` read on a plain item, members read without `InnerHits`, `.hits` read under `size: 0`, an `InnerHits` key outside its chain, `elements` on a scalar field, and a raw string as SQL.
- One grouping composes over two Strategies: `api-sketch/probe/generic-heads.mjs` (Node 26.13.1, SQLite 3.54.1) renders each grouping once and runs it over an FTS5 match (876 hits) and an exact scan (1,053 hits). All 7 cases give 10 heads that equal a JS oracle in ids and scores (`generic-heads.out.json`).
- Every grouped shape equals its JS oracle on SQLite, on Postgres 18.7 with pgvector 0.8.7, on SQL Server 2022 full-text, and on SQL Server 2025 `VECTOR_DISTANCE` (`probes/survey-sqlite-shapes.mjs`, `survey-postgres-shapes.mjs`, `survey-sqlserver-keyword.mjs`, `survey-sqlserver-shapes.mjs`).
- A fusion on `Passage.id` breaks the count: two children that each give one passage per source fuse at `topK: 4` to `a2, a1, b1, c2`, 3 sources with A twice, and a `Collapse` after the fusion gives 3 for 4 (`probes/composites.out.json`).
- The sources of the leaders are saved in `sources/` (Elasticsearch, Qdrant, Vespa, pgvector) and `probes/survey-sources/`, with the lines cited in `paper.md` §2 and `survey.md` §1-§5.
- The implementation lands in steps S1 to S8 of `~/.claude/plans/retrieval-field-collapsing-5789.md`. Each illegal state of `illegal.ts` becomes a `@ts-expect-error` line of `type-tests/published-types.ts`, and each oracle case of the probes becomes a package test on each engine.
