import { Counts } from '../aggregation/counts.ts';
import type { Matches } from '../scorers/matches.ts';
import { type Ranking, cutoff, isRelevant } from './ranking.ts';

// The counts of the first k ranks of one ranked list: the hits are the
// relevant documents in them, the actual is k (nonrelevant documents fill a
// shorter list), and the expected is the relevant documents of the qrels.
// So Precision gives trec_eval's P_k and Recall its recall_k.
export class RankedMatches implements Matches<Ranking> {
  readonly #k: number;

  constructor({ k }: { readonly k: number }) {
    this.#k = cutoff(k);
  }

  counts({ grades, relevant }: Ranking): Counts {
    return new Counts({
      hits: grades.slice(0, this.#k).filter(isRelevant).length,
      actual: this.#k,
      expected: relevant,
    });
  }
}
