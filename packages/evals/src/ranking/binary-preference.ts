import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import {
  type Ranking,
  isJudged,
  isRelevant,
  relevanceLevel,
} from './ranking.ts';

// trec_eval's bpref (m_bpref.c; Buckley and Voorhees, SIGIR 2004): for each
// relevant document of the list, 1 - min(n, R) / min(N, R), where n is the
// judged nonrelevant documents above it, R the relevant and N the judged
// nonrelevant documents of the qrels; summed, of R. It skips each document
// that is not judged, so it reads only the judged part of the list. A query
// with no relevant document gives Ratio(0, 0). A document is relevant from a
// grade of relevanceLevel (trec_eval's -l, 1 by default), and a judged
// document below it is nonrelevant, so N is the grades 0 to level - 1
// (m_bpref.c).
export class BinaryPreference implements Scorer<Ranking> {
  readonly higherIsBetter = true;
  readonly #level: number;

  constructor({
    relevanceLevel: level = 1,
  }: { readonly relevanceLevel?: number } = {}) {
    this.#level = relevanceLevel(level);
  }

  score(ranking: Ranking): Ratio {
    const relevant = ranking.relevant(this.#level);
    const nonrelevant = ranking.nonrelevant(this.#level);
    let nonrelevantAbove = 0;
    let sum = 0;
    for (const grade of ranking.grades) {
      if (!isJudged(grade)) continue;
      if (!isRelevant(grade, this.#level)) {
        nonrelevantAbove++;
        continue;
      }
      sum +=
        nonrelevantAbove > 0
          ? 1 -
            Math.min(nonrelevantAbove, relevant) /
              Math.min(nonrelevant, relevant)
          : 1;
    }
    return new Ratio(sum, relevant);
  }
}
