import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import {
  type Ranking,
  cutoff,
  isRelevant,
  relevanceLevel,
  scoredRanking,
} from './ranking.ts';

// Ratio(1, 1) when a relevant document is in the first k ranks, else
// Ratio(0, 1): trec_eval's success_k, which MTEB reports as HitRate@k. A
// query with no relevant document gives Ratio(0, 0). A document is relevant
// from a grade of relevanceLevel (trec_eval's -l, 1 by default).
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do.
export class HitRate implements Scorer<Ranking> {
  readonly higherIsBetter = true;
  readonly #k: number;
  readonly #judgedOnly: boolean;
  readonly #level: number;

  constructor({
    k,
    judgedOnly = false,
    relevanceLevel: level = 1,
  }: {
    readonly k: number;
    readonly judgedOnly?: boolean;
    readonly relevanceLevel?: number;
  }) {
    this.#k = cutoff(k);
    this.#judgedOnly = judgedOnly;
    this.#level = relevanceLevel(level);
  }

  score(ranking: Ranking): Ratio {
    const scored = scoredRanking(ranking, this.#judgedOnly);
    if (scored.relevant(this.#level) === 0) return new Ratio(0, 0);
    const hit = scored.grades
      .slice(0, this.#k)
      .some((grade) => isRelevant(grade, this.#level));
    return new Ratio(hit ? 1 : 0, 1);
  }
}
