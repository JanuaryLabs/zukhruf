import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import { type Ranking, cutoff, isRelevant } from './ranking.ts';

// Ratio(1, 1) when a relevant document is in the first k ranks, else
// Ratio(0, 1): trec_eval's success_k, which MTEB reports as HitRate@k. A
// query with no relevant document gives Ratio(0, 0).
export class HitRate implements Scorer<Ranking> {
  readonly #k: number;

  constructor({ k }: { readonly k: number }) {
    this.#k = cutoff(k);
  }

  score({ grades, relevant }: Ranking): Ratio {
    if (relevant === 0) return new Ratio(0, 0);
    return new Ratio(grades.slice(0, this.#k).some(isRelevant) ? 1 : 0, 1);
  }
}
