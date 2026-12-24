import { Ratio } from '../aggregation/ratio.ts';
import {
  type Measure,
  type MeasureName,
  type NoOptions,
  type OnlyOptions,
  irMeasuresName,
} from './measure.ts';
import { type Ranking, isRelevant, relevanceLevel } from './ranking.ts';

// INFAP_EPSILON of trec_eval.h.
const EPSILON = 0.00001;

// The options that InferredAveragePrecision reads: its relevance level only. It has
// no cut-off and no judged-only flag.
export type InferredAveragePrecisionOptions = {
  readonly relevanceLevel?: number;
};

// trec_eval's infAP (m_infap.c; Yilmaz and Aslam, CIKM 2006): average
// precision estimated from a pool that was judged by a random sample. A
// document with a negative grade is in the pool but unjudged: it is taken to
// be relevant as often as the judged documents above it are. A document that
// the qrels do not hold adds a 0 to the share of the documents above each
// relevant one ("average in 0's from higher docs that were not in the
// judgment pool"). Of the relevant documents of the qrels; a query with no
// relevant document gives Ratio(0, 0). A document is relevant from a grade
// of relevanceLevel (trec_eval's -l, 1 by default), and a judged document
// below it is nonrelevant (m_infap.c). Its name is ir_measures': infAP,
// infAP(rel=2).
export class InferredAveragePrecision<
  const O extends InferredAveragePrecisionOptions =
    NoOptions<InferredAveragePrecisionOptions>,
> implements Measure<MeasureName<'infAP', O, 'relevanceLevel'>> {
  readonly higherIsBetter = true;
  readonly name: MeasureName<'infAP', O, 'relevanceLevel'>;
  readonly #level: number;

  constructor(given?: OnlyOptions<O, InferredAveragePrecisionOptions>) {
    const options: O | undefined = given;
    this.#level = relevanceLevel(options?.relevanceLevel ?? 1);
    this.name = irMeasuresName('infAP', options, ['relevanceLevel']);
  }

  score(ranking: Ranking): Ratio {
    let relevantAbove = 0;
    let nonrelevantAbove = 0;
    let unjudgedAbove = 0;
    let sum = 0;
    for (const [index, grade] of ranking.grades.entries()) {
      if (grade === undefined) continue;
      if (grade < 0) {
        unjudgedAbove++;
        continue;
      }
      if (!isRelevant(grade, this.#level)) {
        nonrelevantAbove++;
        continue;
      }
      sum +=
        index === 0
          ? 1
          : 1 / (index + 1) +
            (index / (index + 1)) *
              ((relevantAbove + nonrelevantAbove + unjudgedAbove) / index) *
              ((relevantAbove + EPSILON) /
                (relevantAbove + nonrelevantAbove + 2 * EPSILON));
      relevantAbove++;
    }
    return new Ratio(sum, ranking.relevant(this.#level));
  }
}
