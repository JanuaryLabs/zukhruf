import { Ratio } from '../aggregation/ratio.ts';
import { Experiment } from '../scoring/experiment.ts';
import type { Sample } from '../scoring/run-log.ts';
import type { Weighted } from '../scoring/scorecard-scorer.ts';
import type { Scorecard } from '../scoring/scorecard.ts';
import { emptyId } from './empty-id.ts';
import type { RunScores } from './run-scores.ts';
import type { Run } from './run.ts';
import type { ScoredDocument } from './scored-document.ts';

/**
 * The scorecards of a run's per-query scores (ranking ADR 0017): one for each
 * query, in the order that the measures first give it, whose ratio of a
 * measure is `Ratio(value, 1)`. So the ratio of sums of a measure is its mean
 * over the queries, and each query is a test of weight 1, as trec_eval weighs
 * each query the same. The comparison reads them as an `Experiment`, and a
 * report as the samples of a `RunLog`. An empty query id is a `RangeError`
 * (ranking ADR 0029).
 */
export class RunScorecards {
  readonly #run: string;
  readonly #scorecards: ReadonlyMap<string, Pick<Scorecard, 'ratios'>>;

  constructor({ run, scores }: RunScores) {
    const ratios = new Map<string, Map<string, Ratio>>();
    for (const [measure, queries] of scores)
      for (const [query, value] of queries)
        ratios
          .getOrInsertComputed(query, () => new Map<string, Ratio>())
          .set(measure, new Ratio(value, 1));
    if (ratios.has(''))
      throw new RangeError(emptyId(`A query id of the scores of ${run}`));
    this.#run = run;
    this.#scorecards = new Map(
      [...ratios].map(([query, scorecard]) => [query, { ratios: scorecard }]),
    );
  }

  /** Each query a test of weight 1, with its scorecard, for PairedComparison. */
  experiment(): Experiment {
    const experiment = new Experiment();
    for (const [query, scorecard] of this.#scorecards)
      experiment.add(query, scorecard, 1);
    return experiment;
  }

  /**
   * One answered sample for each query, for new RunLog(info, samples): the
   * query's ranking in the run, or an empty one when the run lacks the query,
   * as `RunSamples` answers it, and its scorecard. The run is the one that the
   * scores are of, so its name is the scores' run.
   */
  samples(run: Run): Sample<readonly ScoredDocument[], Weighted>[] {
    if (run.name !== this.#run)
      throw new TypeError(
        `The scorecards and the run of the samples are of one run; the scorecards are of ${this.#run} and the run is ${run.name}`,
      );
    return [...this.#scorecards].map(([query, scorecard]) => ({
      test: query,
      epoch: 0,
      case: { weight: 1 },
      scorecard,
      metadata: {},
      outcome: 'answered',
      answer: run.queries.has(query) ? run.ranked(query) : [],
    }));
  }
}
