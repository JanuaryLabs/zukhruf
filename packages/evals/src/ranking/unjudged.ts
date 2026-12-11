import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import { type Ranking, cutoff, isJudged } from './ranking.ts';

// The unjudged documents of the first k ranks (not in the qrels, or with a
// negative grade), of k: trec_eval's unj_k (m_unjudged.c), a red flag that a
// run finds documents that the qrels do not cover. Judged documents fill a
// shorter list, so its whole stays k. Fewer unjudged documents is better.
export class Unjudged implements Scorer<Ranking> {
  readonly higherIsBetter = false;
  readonly #k: number;

  constructor({ k }: { readonly k: number }) {
    this.#k = cutoff(k);
  }

  score({ grades }: Ranking): Ratio {
    return new Ratio(
      grades.slice(0, this.#k).filter((grade) => !isJudged(grade)).length,
      this.#k,
    );
  }
}
