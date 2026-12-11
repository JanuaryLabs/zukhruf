import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import {
  type Ranking,
  cutoff,
  isRelevant,
  relevanceLevel,
  scoredRanking,
} from './ranking.ts';

// The sum of the precision at the rank of each relevant document of the
// first k ranks, over the relevant documents of the qrels: trec_eval's
// map_cut_k, and with no k its map, over the whole list. A query with no
// relevant document gives Ratio(0, 0). A document is relevant from a grade
// of relevanceLevel (trec_eval's -l, 1 by default).
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do.
export class AveragePrecision implements Scorer<Ranking> {
  readonly higherIsBetter = true;
  readonly #k: number;
  readonly #judgedOnly: boolean;
  readonly #level: number;

  constructor({
    k,
    judgedOnly = false,
    relevanceLevel: level = 1,
  }: {
    readonly k?: number;
    readonly judgedOnly?: boolean;
    readonly relevanceLevel?: number;
  } = {}) {
    this.#k = k === undefined ? Infinity : cutoff(k);
    this.#judgedOnly = judgedOnly;
    this.#level = relevanceLevel(level);
  }

  score(ranking: Ranking): Ratio {
    const scored = scoredRanking(ranking, this.#judgedOnly);
    let found = 0;
    let sum = 0;
    for (const [index, grade] of scored.grades.slice(0, this.#k).entries())
      if (isRelevant(grade, this.#level)) {
        found++;
        sum += found / (index + 1);
      }
    return new Ratio(sum, scored.relevant(this.#level));
  }
}
