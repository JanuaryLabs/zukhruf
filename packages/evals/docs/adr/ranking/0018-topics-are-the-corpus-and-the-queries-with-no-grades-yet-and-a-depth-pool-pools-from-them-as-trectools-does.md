# Topics are the corpus and the queries with no grades yet, and a depth pool pools from them, as trectools does

Status: Accepted 2026-12-14 (backlog #8128).

Decision-makers: Ezz, on 2026-12-14 (#8128, the dialog after the leaders survey): a collection may start with no human grades, `DepthPool` pools from the queries and the runs with no qrels, as trectools' `make_pool` does, and the shape `new Topics({ corpus, queries, ignoreIdenticalIds })`, `new DepthPool({ depth }).pool(topics, runs)` and an unchanged `TestCollection`; later the same day, that `pool` routes by type, so a `TestCollection` keeps its human grades with no third argument. The zukhruf session of #8128, on `readTopics` and `TopicsData`, from the sources below.

`DepthPool.pool(collection: TestCollection, runs)` (ranking ADR 0016, decision 6) needed qrels for every query before the pool, the step that makes the grades. `TestCollection` refuses a query that its qrels do not judge, and `Qrels` refuses a query with no document (`test-collection.ts`, `qrels.ts`). A host with a new collection and no grades had to invent a judgment for each query: capricious' Meddit host seeded each query with a stand-in document `seed:no-passage` graded 0 (#8128).

| Leader                   | Topics without qrels                                                                                                                                                        | Pool or judge input                                                        | Source                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| trectools (master)       | no type: the topics are the runs' topics                                                                                                                                    | `TrecPoolMaker.make_pool(runs)`: the runs only, no qrels and no topic list | `trectools/trec_pool_maker.py:40`, `:132-145`; `trec_pool.py:9-12`           |
| ir_datasets (master)     | a `Dataset` whose `has_qrels()` is false: `msmarco-passage/eval` is docs and queries, "Relevance judgments are hidden"; `trec-dl-2019/judged` filters to the judged queries | not a pool                                                                 | `ir_datasets/datasets/base.py:23-35`, `:85-89`; `msmarco_passage.py:206-209` |
| PyTerrier (master)       | `get_topics()` and `get_qrels()` are separate methods of a dataset, and each may be unsupported                                                                             | not a pool                                                                 | `pyterrier/datasets/_core.py:65-89`                                          |
| UMBRELA, nuggetizer      | none                                                                                                                                                                        | `{ query, candidates }` for each request: no qrels                         | the castorini READMEs, `umbrela` README `:133-140`, `nuggetizer` `:105-119`  |
| BEIR `GenericDataLoader` | no: `load()` needs the qrels file and keeps the queries that the qrels hold                                                                                                 | not a pool                                                                 | `beir/datasets/data_loader.py:37-39`, `:85-87`                               |

## Decision

`./ranking` gives `Topics`, the corpus and the queries of a collection with no grades yet, and `DepthPool` pools from them.

1. **`new Topics({ corpus, queries, ignoreIdenticalIds })` holds the corpus, every query and `ignoreIdenticalIds`.** The name is TREC's word for the queries of a collection before any judgment, as trectools and PyTerrier's `get_topics()` use it; ir_datasets' `msmarco-passage/eval` is the same parts. It refuses an empty corpus, as BEIR's `load()` does (ranking ADR 0014), and refuses no query.
2. **`TestCollection` extends `Topics`.** It adds the qrels and the checks that are about them: each judged query is a query, each query is judged, and each judged document is in the corpus. The check of the corpus is in `Topics` alone, and the messages of every refusal stay as they were. A `TestCollection` is `Topics` too, so a judged collection pools as `pool(collection, runs)`.
3. **`new DepthPool({ depth }).pool(topics, runs)` pools from the topics and the runs**, as trectools' `make_pool(runs)` does: for each query of the topics, the union of each run's first `depth` documents. The grades come from the type of `topics`: of a `TestCollection`, a pair that its qrels grade keeps its human grade and every other pooled pair gets -1, in the pool but not judged (ranking ADR 0004); of plain `Topics`, which have no grades yet, every pooled pair gets -1. `pool` has no qrels argument, so qrels that judge a query the topics lack, or a document their corpus lacks, cannot reach it: `new TestCollection` refuses them.
4. **`layout.readTopics(fileSystem)` gives a `TopicsData`, `{ corpus, queries }`, from a folder that has no qrels file yet.** It opens the corpus and the queries only, and keeps every query in the order of its file. `layout.read(fileSystem)` still gives a `SplitData`, now `TopicsData & { qrels }`, with only the judged queries, as BEIR keeps them. `HfDatasetLayout.readTopics` needs no `default` or `qrels` config in the card.

## Considered Options

- **`pool(topics, runs, judged?)`, an optional third argument with the human grades.** `pool(collection, runs)` then compiled and silently dropped every human grade of the collection, so each of its pairs became a hole to pay for; the caller had to know to give `collection.qrels` again, and `pool` had to refuse qrels that did not agree with the topics. Routing by the type of `topics`, one `instanceof TestCollection` branch, has no argument to forget and no qrels to check: the collection checked its own when it was built.
- **An optional `qrels` on `SplitData`, or `read` that gives the parts with no qrels when the file is missing.** Every reader of a `SplitData` would then have to ask whether it holds qrels, and a missing qrels file of a judged collection would read as a collection with no grades. Two methods give two types, and the host picks the one it needs.
- **A stand-in judgment for each query, as the Meddit host did.** No leader asks for one; the seed is a document that no system returns, and the judge would skip its pair as graded.
- **A `TestCollection` that holds a query with no grade**, as the types of ir_datasets and MTEB can. Every leader's evaluator then drops that query with no message (BEIR, MTEB, trec_eval, ir_measures) or refuses it (ranx), and `TestCollection` refuses it to stop that silent drop.
- **`TestCollection` that holds a `Topics` in a field.** The scorers and every host read `collection.corpus`, `collection.queries` and `collection.ignoreIdenticalIds`; a field would change each of them, and the shape keeps `TestCollection` unchanged.

## Consequences

- `pool(collection, runs)` with a `TestCollection` keeps its human grades, as before #8128, so capricious' `poolRuns` (`packages/cli/src/stages.ts`) keeps that call. Pooling a judged collection with no human grades means building plain `Topics` from its corpus and queries.
- A host with a new collection reads `layout.readTopics(fileSystem)`, builds `new Topics({ ...parts, ignoreIdenticalIds })`, pools, judges the pairs to grade, and builds the `TestCollection` from the filled qrels.
- `Layout` has one more method, so a host's own layout implements `readTopics`.
- `TestCollection` checks the qrels in the order: a judged query that the queries lack, a judged document that the corpus lacks, then a query that the qrels do not judge. Before, the last two were in the other order; only parts with both problems see the other message.

## Confirmation

- `src/ranking/topics.test.ts`: `new Topics` holds every query with no grade and its `ignoreIdenticalIds`, and refuses an empty corpus.
- `src/ranking/depth-pool.test.ts`: plain topics pool every pair as -1 and give no entry to a query that no run answers; a test collection keeps its human grades and gives -1 to a pooled pair its qrels do not grade, while the same corpus and queries as plain topics give -1 to every pooled pair.
- `src/ranking/layouts.test.ts` and `src/ranking/hf-dataset-layout.test.ts`: `readTopics` of a folder with no qrels file gives the corpus and every query in file order, and closes the two files it opened; SciFact's card with no `default` config reads.
- The leaders' sources in the table were read on 2026-12-14 at their default branch for #8128.
