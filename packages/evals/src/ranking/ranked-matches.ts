import { Counts } from '../aggregation/counts.ts';
import type { Matches } from '../scorers/matches.ts';
import {
  type Ranking,
  cutoff,
  isRelevant,
  relevanceLevel,
  scoredRanking,
} from './ranking.ts';

// The counts of the first k ranks of one ranked list: the hits are the
// relevant documents in them, the actual is k (nonrelevant documents fill a
// shorter list), and the expected is the relevant documents of the qrels.
// So Precision gives trec_eval's P_k and Recall its recall_k. A document is
// relevant from a grade of relevanceLevel (trec_eval's -l, 1 by default).
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do.
export class RankedMatches implements Matches<Ranking> {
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

  counts(ranking: Ranking): Counts {
    const scored = scoredRanking(ranking, this.#judgedOnly);
    return new Counts({
      hits: scored.grades
        .slice(0, this.#k)
        .filter((grade) => isRelevant(grade, this.#level)).length,
      actual: this.#k,
      expected: scored.relevant(this.#level),
    });
  }
}
