import { Counts } from '../aggregation/counts.ts';
import type { Matches } from '../scorers/matches.ts';
import { type Ranking, cutoff, isRelevant, scoredRanking } from './ranking.ts';

// The counts of the first k ranks of one ranked list: the hits are the
// relevant documents in them, the actual is k (nonrelevant documents fill a
// shorter list), and the expected is the relevant documents of the qrels.
// So Precision gives trec_eval's P_k and Recall its recall_k.
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do.
export class RankedMatches implements Matches<Ranking> {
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

  counts(ranking: Ranking): Counts {
    const { grades, relevant } = scoredRanking(ranking, this.#judgedOnly);
    return new Counts({
      hits: grades.slice(0, this.#k).filter(isRelevant).length,
      actual: this.#k,
      expected: relevant,
    });
  }
}
