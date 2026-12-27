# A relevance evaluator also scores runs on qrels alone, as pytrec_eval does

Superseded in part on 2026-12-27 (#11270) for the `TestCollection` of decision 1. The constructor takes `Qrels` alone, and scores them as this record says. A host whose query ids and document ids share a namespace gives its `TestCollection` to `RetrievalEvaluator` of [`@capricious/collections`](https://github.com/ezzabuzaid/capricious/tree/main/packages/collections#readme), so the flag still lives only in a collection ([ranking ADR 0030](./0030-evals-holds-judgments-runs-and-measures-and-no-test-collection.md)).

Status: Accepted 2026-12-17 (backlog #8963). It changes [ranking ADR 0016](./0016-a-relevance-evaluator-scores-runs-on-a-test-collection-and-a-depth-pool-pools-them-as-the-leaders-of-ranked-lists-do.md), decision 1, in part: the constructor takes `Qrels` or a `TestCollection`.

Decision-makers: the zukhruf session that closed the gaps of agent-plugin #8963, from the sources of the leaders and the measurements below.

`new RelevanceEvaluator(collection, measures)` took a `TestCollection` (ranking ADR 0016), and read only two of its parts: the qrels and `ignoreIdenticalIds`. agent-plugin's optimize skill scores stored runs against stored grades, with no corpus and no query text (#8963). To build the evaluator it built a stand-in collection, `collection(qrels)` of `scripts/score.ts`: a corpus of each judged id with an empty text, each query as its own text, and `ignoreIdenticalIds: false`.

| Leader             | What the evaluator holds                                                                                                                                                           | Source                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| pytrec_eval 0.5.11 | `RelevanceEvaluator(query_relevance, measures)`: the qrels and the measures, no corpus                                                                                             | `pytrec_eval/__init__.py:107-149`    |
| ir_measures 0.4.3  | `evaluator(measures, qrels)`: the qrels and the measures                                                                                                                           | `ir_measures/__init__.py`, `util.py` |
| ranx 0.3.21        | `evaluate(qrels, run, metrics)`: the qrels and the run                                                                                                                             | `ranx/meta/evaluate.py:65-79`        |
| BEIR 2.2.0         | `EvaluateRetrieval.evaluate(qrels, results, k_values, ignore_identical_ids=True)`: the qrels, and the flag of its datasets, whose queries and documents share one namespace of ids | `beir/retrieval/evaluation.py:69-84` |

No leader needs a corpus to score a run. `ignoreIdenticalIds` is a fact of a collection whose query ids and document ids share a namespace (ranking ADR 0014), which BEIR passes for its own datasets.

## Decision

1. **`new RelevanceEvaluator(judged: Qrels | TestCollection, measures)`.** Given `Qrels`, it scores as pytrec_eval does from its qrels: every judged query, trec_eval's `-c`, with every document of the run at its rank. Given a `TestCollection`, it also applies the collection's `ignoreIdenticalIds`, as before. The constructor routes by the type of `judged`, not by a flag, so no evaluator holds a flag with no collection behind it.
2. **Everything else stays as ranking ADR 0016 decided it**: the measures, `evaluate(run)`, the query set `'complete'`, `SampleAveraged(measure, { whenEmpty: 0 })`, and `Totals` for each mean.
3. **A judged query with no relevant document still scores 0 and counts in the mean.** Every leader does so (Considered Options), and ranking ADR 0001, decision 6, stays.

## Considered Options

- **A static `RelevanceEvaluator.fromQrels(qrels, measures)`.** It gives one class two entry points for one concept; pytrec_eval's constructor takes the qrels.
- **A parameter of the shape the evaluator reads, `{ qrels, ignoreIdenticalIds }`.** It lets a host write `ignoreIdenticalIds: true` with no collection, the state that decision 1 makes unrepresentable.
- **An option to drop a judged query with no relevant document, as the MTEB rule (agent-plugin #8963 named it so, from a mean of 0.808 against 0.785 under trec_eval on the same per-query values).** No leader drops such a query. MTEB 2.26.28's `_filter_queries_without_positives` drops a query whose qrels are empty, `len(relevant_docs[idx]) == 0` (`mteb/abstasks/retrieval.py:63-76`), and keeps one whose every grade is 0: the case "a query whose qrels judge no document relevant scores 0 and counts in the mean" of `fixtures/mteb/expected.json`, which MTEB made, scores q2 0 on each measure, and its means count q2 (nDCG@2 0.31546487678572877, half of q1's). BEIR keeps the queries that its qrels hold (`beir/datasets/data_loader.py:63`, `:87`; `data_loader_hf.py:85`), trec_eval ignores a query with no relevance information (`trec_eval.c:102`), and ranx gives such a query 0 (`ranx/metrics/ndcg.py:13-15`) and takes `np.mean` over all. A query with no judgment at all is the query that each leader drops, and `Qrels` cannot hold one: it refuses a query with no judged document. A gap between two means on the same per-query values is then a gap between the qrels, such as grades of 0 that one file holds and the other leaves out, not between the rules. Wait for a leader that drops such a query.

## Consequences

- agent-plugin's optimize skill deletes `collection(qrels)` of `scripts/score.ts` and calls `new RelevanceEvaluator(qrels, measures)`.
- A host that scores qrels alone cannot drop a query's own document; a host whose ids share a namespace builds a `TestCollection`, which holds that fact.

## Confirmation

- `src/ranking/relevance-evaluator.test.ts`: on qrels alone, the means of nDCG@3, RR and P@2 equal those that pytrec_eval 0.5.11 gave for the collection with the same qrels (2026-12-13, ranking ADR 0016); a query's own document stays at its rank (RR 0.5, where a collection with `ignoreIdenticalIds` gives 1), and a judged query that the run lacks scores 0.
- `src/ranking/mteb.golden.test.ts`: the MTEB case of a query with no relevant document passes, unchanged, bit for bit.
- The sources in the table and in the Considered Options, read on 2026-12-17: MTEB 2.26.28, BEIR 2.2.0 and ranx 0.3.21 from the packages of the MTEB golden test, trec_eval 10.0 from its release tarball (ranking ADR 0016).
