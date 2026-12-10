# The samples of a run take a scorer and name trec_eval's query set

Status: Accepted 2026-12-10 by Ezz ("Build it", backlog #7501).

Decision-makers: the zukhruf session 0271221c, from core ADR 0012, the `PromptfooSamples` adapter and trec_eval's source.

A **sample** is one answer of a run to one test, in one epoch ([core ADR 0012](../0012-a-sample-is-a-core-and-the-parts-that-its-runner-knows.md)). Its core holds `test`, `epoch`, `case`, `scorecard`, `metadata` and `outcome` (`src/scoring/run-log.ts:142-160`). `RunLog` takes the samples and builds the scorecards of the run from them. `PromptfooSamples` is the adapter that gives the samples of a promptfoo run: a class that is `Iterable` over the samples, built from the rows and a set of readers (`src/promptfoo/promptfoo-samples.ts:58-63`, `:79-145`). promptfoo has scored each row, so the adapter reads the scorecard from `namedScores`.

A TREC run holds no scores of measures. Its samples need a scorer to give each scorecard. The first draft of this paper gave `rankings.samples({ qrels, weight })`, which cannot build a core sample.

trec_eval has two **query sets** (`trec_eval.c:46-52`):

- The default: "the queries in the intersection of relevance judgements and results". A query of the qrels that the run lacks is not scored.
- `-c`: "the complete set of queries in the relevance judgements". A missing query is scored with an empty ranking (`trec_eval.c:406-411`), so each measure gives it 0.

In both sets, a query of the run that the qrels lack is not scored. The two copies use `-c`: retrieval-eval (`packages/score/src/run-scorer.ts:44-60`, "A query the run lacks scores 0, not skipped") and memory-curator (`score.ts:129-145`, `run.get(query._id) ?? []`). The recipe check of #7501 (2026-12-07) measured nDCG@10 0.6349 and 0.4232 for one run and one qrels in the two sets. ranx makes a run and its qrels comparable before it scores, and pytrec_eval scores the run's queries only.

## Decision

1. `RunSamples` gives the samples of a run against its qrels, for `new RunLog(info, samples)`. It has the shape of `PromptfooSamples`: a class that is `Iterable` over the samples, with the input first and the parts that read it second.

   ```ts
   class RunSamples implements Iterable<
     Sample<readonly ScoredDocument[], QrelsCase>
   > {
     constructor(
       run: Run,
       options: {
         readonly qrels: Qrels;
         readonly scorer: ScorecardScorer<QrelsCase>;
         readonly queries: 'intersection' | 'complete';
       },
     );
   }
   ```

2. `queries` is required and has no default. `'intersection'` is trec_eval's default. `'complete'` is trec_eval's `-c`. The names are the words of trec_eval's help text.
3. Each query gives one answered sample. Its `test` is the query id, its `epoch` is 0, its `case` is `qrels.case(query)`, its `answer` is `run.ranked(query)`, its `scorecard` is `scorer.score(answer, case)` and its `metadata` is `{}`. In `'complete'`, a query that the run lacks gives the answer `[]`. The samples come in the order of the queries of the qrels.
4. Each case weighs 1. trec_eval and every leader give each query the same weight in the mean, and both copies build their cases with `weight: 1` (`run-scorer.ts:59`, `score.ts:142`, `:151`).
5. A sample has no call part. A TREC run holds no latency. A host that measured a latency for each query adds `{ call: { replayed: false, latencyMs } }` to each sample itself, and then `Latency` can show it (core ADR 0012).
6. The run's `name` is the label of the run log: `new RunLog({ id, label: run.name, createdAt }, samples)`.

## Considered Options

- **`rankings.samples({ qrels, weight })`, the first draft.** It gives no scorecard, so it builds no core sample.
- **A method `run.samples(...)`.** The package's one adapter of samples is a class, `PromptfooSamples`. A second shape for the same job would make two patterns.
- **A default query set.** trec_eval defaults to the intersection, and both copies use `-c`. Each default is wrong for some caller, and the two sets give other numbers with no error. A required option makes the choice show in the code.
- **A boolean `complete`.** The word for the other mode would be missing, and a reader of `complete: false` must know trec_eval to read it.
- **A weight for each query.** No leader and no copy weighs queries. It stays out until a caller needs it.
- **A class with a scorer and a named query set.** This option is chosen.

## Consequences

- The scorer is the host's: usually a `ScorerSet` of `./ranking`'s measures with `RankingComparer`, as the recipe "Score a ranked list at a relevance level" builds it.
- memory-curator's second 0/1 `QrelsCase` (`score.ts:137-147`, for the grade 2 and up) goes away. One raw `QrelsCase` for each query is enough, because each binary measure takes its `relevanceLevel` ([ranking ADR 0005](./0005-a-binary-measure-reads-its-relevance-level-and-ndcg-reads-the-grade.md)).

## Confirmation

- `src/ranking/run.golden.test.ts` scores `src/fixtures/test-collections/inputs/sets` (a qrels query that the run lacks, a run query that the qrels lack, a query with no relevant document) through `RunLog` with AP, RR, P@5, R@5 and nDCG@5. With `'intersection'`, each sample and the mean of each measure equal trec_eval at 5a3423cf without `-c`, to its 4 printed decimals; with `'complete'`, they equal trec_eval `-c`.
- `src/ranking/run-samples.test.ts` checks each part of a sample: the test, the epoch 0, the case, the answer, the scorecard, `metadata` `{}`, no call, the order of the qrels, and the empty answer of a missing query in `'complete'`.
