import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import { type Ranking, cutoff, scoredRanking } from './ranking.ts';

// The discounted cumulative gain of the first k ranks over that of the
// ideal ranking, trec_eval's ndcg_cut_k: the gain of a document is its grade,
// discounted by log2(rank + 1), and the ideal ranking orders the positive
// grades of the qrels from the highest, also those of documents that the
// list does not hold. It reads the grade, not a relevance level, as
// trec_eval's nDCG does (m_ndcg_cut.c): a query with no positive grade gives
// Ratio(0, 0).
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do.
export class NormalizedDcg implements Scorer<Ranking> {
  readonly higherIsBetter = true;
  readonly #k: number;
  readonly #judgedOnly: boolean;

  constructor({
    k,
    judgedOnly = false,
  }: {
    readonly k: number;
    readonly judgedOnly?: boolean;
  }) {
    this.#k = cutoff(k);
    this.#judgedOnly = judgedOnly;
  }

  score(ranking: Ranking): Ratio {
    const { grades, ideal } = scoredRanking(ranking, this.#judgedOnly);
    return new Ratio(
      discountedGain(grades.slice(0, this.#k)),
      discountedGain(ideal.slice(0, this.#k)),
    );
  }
}

function discountedGain(grades: readonly (number | undefined)[]): number {
  let sum = 0;
  for (const [index, grade] of grades.entries())
    if (grade !== undefined && grade > 0) sum += grade / Math.log2(index + 2);
  return sum;
}
