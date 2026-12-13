import { SampleAveraged } from '../scorers/sample-averaged.ts';
import type { Scorer } from '../scorers/scorer.ts';
import { ScorerSet } from '../scoring/scorer-set.ts';
import { Totals } from '../scoring/totals.ts';
import type { QrelsCase } from './qrels-case.ts';
import { RankingComparer } from './ranking-comparer.ts';
import type { Ranking } from './ranking.ts';
import { RunSamples } from './run-samples.ts';
import type { RunEvaluation } from './run-scores.ts';
import { Run } from './run.ts';
import type { TestCollection } from './test-collection.ts';

/**
 * Scores runs on one test collection with named measures, as pytrec_eval's
 * `RelevanceEvaluator(qrels, measures).evaluate(run)` does. Every run is
 * scored on each query that the qrels judge, trec_eval's `-c`: a query that
 * the run lacks scores 0, so two runs compare paired.
 */
export class RelevanceEvaluator {
  readonly #collection: TestCollection;
  readonly #scorer: ScorerSet<QrelsCase, Ranking>;

  constructor(
    collection: TestCollection,
    measures: Readonly<Record<string, Scorer<Ranking>>>,
  ) {
    this.#collection = collection;
    this.#scorer = new ScorerSet(
      Object.fromEntries(
        Object.entries(measures).map(([name, measure]) => [
          name,
          new SampleAveraged(measure, { whenEmpty: 0 }),
        ]),
      ),
      { comparer: new RankingComparer() },
    );
  }

  /**
   * The value of each measure for each judged query, in the order of the
   * qrels, and its mean over them. When the collection sets
   * `ignoreIdenticalIds`, the query's own document leaves the run before any
   * measure, so the next one moves up a rank.
   */
  evaluate(run: Run): RunEvaluation {
    const { qrels, ignoreIdenticalIds } = this.#collection;
    const scored = ignoreIdenticalIds ? withoutQueryIds(run) : run;
    // A run whose every document was its query's own has no query left,
    // which new Run refuses, so each judged query is answered with none, as
    // RunSamples answers a query that a run lacks (pytrec_eval scores a query
    // with no results 0, probed 2026-12-12).
    const samples =
      scored === undefined
        ? qrels.queries.values().map((query) => ({
            test: query,
            scorecard: this.#scorer.score([], qrels.case(query)),
          }))
        : new RunSamples(scored, {
            qrels,
            scorer: this.#scorer,
            queries: 'complete',
          });
    const totals = new Totals();
    const scores = new Map<string, Map<string, number>>();
    for (const { test, scorecard } of samples) {
      totals.add(scorecard, 1);
      for (const [name, ratio] of scorecard.ratios)
        scores
          .getOrInsertComputed(name, () => new Map<string, number>())
          .set(test, ratio.value);
    }
    return {
      run: run.name,
      scores,
      meanScores: new Map(
        scores.keys().map((name) => [name, totals.get(name).value]),
      ),
    };
  }
}

// BEIR's EvaluateRetrieval.evaluate(ignore_identical_ids=True): the query's
// own document leaves the run before any measure, so the next one moves up a
// rank. A query left with no document leaves the run, and RunSamples answers
// it with none; a run left with no query is undefined.
function withoutQueryIds(run: Run): Run | undefined {
  const queries = new Map(
    run.queries
      .values()
      .map(
        (query) =>
          [query, run.ranked(query).filter(({ id }) => id !== query)] as const,
      )
      .filter(([, documents]) => documents.length > 0),
  );
  return queries.size === 0 ? undefined : new Run(queries, { name: run.name });
}
