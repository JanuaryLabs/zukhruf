import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from '../scorers/scorer.ts';
import { type Ranking, isJudged, isRelevant } from './ranking.ts';

// trec_eval's bpref (m_bpref.c; Buckley and Voorhees, SIGIR 2004): for each
// relevant document of the list, 1 - min(n, R) / min(N, R), where n is the
// judged nonrelevant documents above it, R the relevant and N the judged
// nonrelevant documents of the qrels; summed, of R. It skips each document
// that is not judged, so it reads only the judged part of the list. A query
// with no relevant document gives Ratio(0, 0).
export class BinaryPreference implements Scorer<Ranking> {
  score({ grades, relevant, nonrelevant }: Ranking): Ratio {
    let nonrelevantAbove = 0;
    let sum = 0;
    for (const grade of grades) {
      if (!isJudged(grade)) continue;
      if (!isRelevant(grade)) {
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
