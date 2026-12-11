import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import {
  type Ranking,
  cutoff,
  isRelevant,
  relevanceLevel,
  scoredRanking,
} from './ranking.ts';

// Ratio(1, rank) of the first relevant document of the first k ranks, else
// Ratio(0, 1); with no k, of the whole list: trec_eval's recip_rank. A query
// with no relevant document gives Ratio(0, 0). A document is relevant from a
// grade of relevanceLevel (trec_eval's -l, 1 by default).
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do.
export class ReciprocalRank implements Scorer<Ranking> {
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
    if (scored.relevant(this.#level) === 0) return new Ratio(0, 0);
    const index = scored.grades
      .slice(0, this.#k)
      .findIndex((grade) => isRelevant(grade, this.#level));
    return index === -1 ? new Ratio(0, 1) : new Ratio(1, index + 1);
  }
}
