import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import { type Ranking, cutoff, isRelevant } from './ranking.ts';

// The sum of the precision at the rank of each relevant document of the
// first k ranks, over the relevant documents of the qrels: trec_eval's
// map_cut_k, and with no k its map, over the whole list. A query with no
// relevant document gives Ratio(0, 0).
export class AveragePrecision implements Scorer<Ranking> {
  readonly #k: number;

  constructor({ k }: { readonly k?: number } = {}) {
    this.#k = k === undefined ? Infinity : cutoff(k);
  }

  score({ grades, relevant }: Ranking): Ratio {
    let found = 0;
    let sum = 0;
    for (const [index, grade] of grades.slice(0, this.#k).entries())
      if (isRelevant(grade)) {
        found++;
        sum += found / (index + 1);
      }
    return new Ratio(sum, relevant);
  }
}
