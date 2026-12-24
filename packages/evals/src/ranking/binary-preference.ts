import { Ratio } from '../aggregation/ratio.ts';
import {
  type Measure,
  type MeasureName,
  type NoOptions,
  type OnlyOptions,
  irMeasuresName,
} from './measure.ts';
import {
  type Ranking,
  isJudged,
  isRelevant,
  relevanceLevel,
} from './ranking.ts';

// The options that BinaryPreference reads: its relevance level only. It has
// no cut-off and no judged-only flag.
export type BinaryPreferenceOptions = { readonly relevanceLevel?: number };

// trec_eval's bpref (m_bpref.c; Buckley and Voorhees, SIGIR 2004): for each
// relevant document of the list, 1 - min(n, R) / min(N, R), where n is the
// judged nonrelevant documents above it, R the relevant and N the judged
// nonrelevant documents of the qrels; summed, of R. It skips each document
// that is not judged, so it reads only the judged part of the list. A query
// with no relevant document gives Ratio(0, 0). A document is relevant from a
// grade of relevanceLevel (trec_eval's -l, 1 by default), and a judged
// document below it is nonrelevant, so N is the grades 0 to level - 1
// (m_bpref.c). Its name is ir_measures': Bpref, Bpref(rel=2).
export class BinaryPreference<
  const O extends BinaryPreferenceOptions = NoOptions<BinaryPreferenceOptions>,
> implements Measure<MeasureName<'Bpref', O, 'relevanceLevel'>> {
  readonly higherIsBetter = true;
  readonly name: MeasureName<'Bpref', O, 'relevanceLevel'>;
  readonly #level: number;

  constructor(given?: OnlyOptions<O, BinaryPreferenceOptions>) {
    const options: O | undefined = given;
    this.#level = relevanceLevel(options?.relevanceLevel ?? 1);
    this.name = irMeasuresName('Bpref', options, ['relevanceLevel']);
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
