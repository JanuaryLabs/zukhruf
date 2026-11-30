import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import { type Ranking, cutoff, isRelevant } from './ranking.ts';

// Ratio(1, rank) of the first relevant document of the first k ranks, else
// Ratio(0, 1); with no k, of the whole list: trec_eval's recip_rank. A query
// with no relevant document gives Ratio(0, 0).
export class ReciprocalRank implements Scorer<Ranking> {
  readonly #k: number;

  constructor({ k }: { readonly k?: number } = {}) {
    this.#k = k === undefined ? Infinity : cutoff(k);
  }

  score({ grades, relevant }: Ranking): Ratio {
    if (relevant === 0) return new Ratio(0, 0);
    const index = grades.slice(0, this.#k).findIndex(isRelevant);
    return index === -1 ? new Ratio(0, 1) : new Ratio(1, index + 1);
  }
}
