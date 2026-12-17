import { SampleAveraged } from '../scorers/sample-averaged.ts';
import { byName } from '../scoring/by-name.ts';
import { ScorerSet } from '../scoring/scorer-set.ts';
import { Totals } from '../scoring/totals.ts';
import type { Measure } from './measure.ts';
import type { QrelsCase } from './qrels-case.ts';
import { Qrels } from './qrels.ts';
import { RankingComparer } from './ranking-comparer.ts';
import type { Ranking } from './ranking.ts';
import { RunSamples } from './run-samples.ts';
import type { RunEvaluation } from './run-scores.ts';
import { Run } from './run.ts';
import type { TestCollection } from './test-collection.ts';

/**
 * Scores runs on one test collection, or on qrels alone, with a list of
 * measures, each under its own name, as pytrec_eval's
 * `RelevanceEvaluator(qrels, measures).evaluate(run)` and ir_measures'
 * `evaluator(measures, qrels)` do. Every run is scored on each query that the
 * qrels judge, trec_eval's `-c`: a query that the run lacks scores 0, so two
 * runs compare paired. A list that names one measure twice is a RangeError.
 */
export class RelevanceEvaluator {
  readonly #qrels: Qrels;
  readonly #ignoreIdenticalIds: boolean;
  readonly #scorer: ScorerSet<QrelsCase, Ranking>;

  /**
   * `qrels` alone, as pytrec_eval takes them, or a `TestCollection`, whose
   * `ignoreIdenticalIds` BEIR applies (ranking ADR 0026): qrels hold no
   * corpus, so their ids keep every document of a run.
   */
  constructor(
    judged: Qrels | TestCollection<unknown>,
    measures: readonly Measure[],
  ) {
    if (judged instanceof Qrels) {
      this.#qrels = judged;
      this.#ignoreIdenticalIds = false;
    } else {
      this.#qrels = judged.qrels;
      this.#ignoreIdenticalIds = judged.ignoreIdenticalIds;
    }
    this.#scorer = new ScorerSet(
      Object.fromEntries(
        byName(measures)
          .entries()
          .map(([name, measure]) => [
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
    const samples = new RunSamples(
      this.#ignoreIdenticalIds ? withoutQueryIds(run) : run,
      { qrels: this.#qrels, scorer: this.#scorer, queries: 'complete' },
    );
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
// it with none.
function withoutQueryIds(run: Run): Run {
  const queries = new Map(
    run.queries
      .values()
      .map(
        (query) =>
          [query, run.ranked(query).filter(({ id }) => id !== query)] as const,
      )
      .filter(([, documents]) => documents.length > 0),
  );
  return new Run(queries, { name: run.name });
}
