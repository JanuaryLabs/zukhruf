import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import { type Ranking, cutoff, isRelevant, scoredRanking } from './ranking.ts';

// Ratio(1, 1) when a relevant document is in the first k ranks, else
// Ratio(0, 1): trec_eval's success_k, which MTEB reports as HitRate@k. A
// query with no relevant document gives Ratio(0, 0).
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do.
export class HitRate implements Scorer<Ranking> {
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
    const { grades, relevant } = scoredRanking(ranking, this.#judgedOnly);
    if (relevant === 0) return new Ratio(0, 0);
    return new Ratio(grades.slice(0, this.#k).some(isRelevant) ? 1 : 0, 1);
  }
}
