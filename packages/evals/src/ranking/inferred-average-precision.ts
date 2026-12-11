import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import { type Ranking, isRelevant, relevanceLevel } from './ranking.ts';

// INFAP_EPSILON of trec_eval.h.
const EPSILON = 0.00001;

// trec_eval's infAP (m_infap.c; Yilmaz and Aslam, CIKM 2006): average
// precision estimated from a pool that was judged by a random sample. A
// document with a negative grade is in the pool but unjudged: it is taken to
// be relevant as often as the judged documents above it are. A document that
// the qrels do not hold adds a 0 to the share of the documents above each
// relevant one ("average in 0's from higher docs that were not in the
// judgment pool"). Of the relevant documents of the qrels; a query with no
// relevant document gives Ratio(0, 0). A document is relevant from a grade
// of relevanceLevel (trec_eval's -l, 1 by default), and a judged document
// below it is nonrelevant (m_infap.c).
export class InferredAveragePrecision implements Scorer<Ranking> {
  readonly higherIsBetter = true;
  readonly #level: number;

  constructor({
    relevanceLevel: level = 1,
  }: { readonly relevanceLevel?: number } = {}) {
    this.#level = relevanceLevel(level);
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
