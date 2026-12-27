import { SampleAveraged } from '../scorers/sample-averaged.ts';
import { byName } from '../scoring/by-name.ts';
import { ScorerSet } from '../scoring/scorer-set.ts';
import { Totals } from '../scoring/totals.ts';
import type { Measure } from './measure.ts';
import type { QrelsCase } from './qrels-case.ts';
import type { Qrels } from './qrels.ts';
import { RankingComparer } from './ranking-comparer.ts';
import type { Ranking } from './ranking.ts';
import { RunSamples } from './run-samples.ts';
import type { RunEvaluation } from './run-scores.ts';
import type { Run } from './run.ts';

/**
 * Scores runs on qrels with a list of measures, each under its own name, as
 * pytrec_eval's `RelevanceEvaluator(qrels, measures).evaluate(run)` and
 * ir_measures' `evaluator(measures, qrels)` do. Every run is scored on each
 * query that the qrels judge, trec_eval's `-c`: a query that the run lacks
 * scores 0, so two runs compare paired. A list that names one measure twice is
 * a RangeError.
 */
export class RelevanceEvaluator {
  readonly #qrels: Qrels;
  readonly #scorer: ScorerSet<QrelsCase, Ranking>;

  constructor(qrels: Qrels, measures: readonly Measure[]) {
    this.#qrels = qrels;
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
   * qrels, and its mean over them.
   */
  evaluate(run: Run): RunEvaluation {
    const samples = new RunSamples(run, {
      qrels: this.#qrels,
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
