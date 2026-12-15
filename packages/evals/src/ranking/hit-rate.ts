import { Ratio } from '../aggregation/ratio.ts';
import {
  type EveryOption,
  type Measure,
  type MeasureName,
  type OnlyOptions,
  everyOption,
  irMeasuresName,
} from './measure.ts';
import {
  type Ranking,
  cutoff,
  isRelevant,
  relevanceLevel,
  scoredRanking,
} from './ranking.ts';

// The options that HitRate reads.
export type HitRateOptions = {
  readonly k: number;
  readonly judgedOnly?: boolean;
  readonly relevanceLevel?: number;
};

// Ratio(1, 1) when a relevant document is in the first k ranks, else
// Ratio(0, 1): trec_eval's success_k, which MTEB reports as HitRate@k. A
// query with no relevant document gives Ratio(0, 0). A document is relevant
// from a grade of relevanceLevel (trec_eval's -l, 1 by default).
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do. Its name is ir_measures':
// Success@k, Success(rel=2)@k, Success(rel=2,judged_only=True)@k.
export class HitRate<
  const O extends HitRateOptions = HitRateOptions,
> implements Measure<MeasureName<'Success', O, EveryOption>> {
  readonly higherIsBetter = true;
  readonly name: MeasureName<'Success', O, EveryOption>;
  readonly #k: number;
  readonly #judgedOnly: boolean;
  readonly #level: number;

  constructor(given: OnlyOptions<O, HitRateOptions>) {
    const options: O = given;
    const { k, judgedOnly = false, relevanceLevel: level = 1 } = options;
    this.#k = cutoff(k);
    this.#judgedOnly = judgedOnly;
    this.#level = relevanceLevel(level);
    this.name = irMeasuresName('Success', options, everyOption);
  }

  score(ranking: Ranking): Ratio {
    const scored = scoredRanking(ranking, this.#judgedOnly);
    if (scored.relevant(this.#level) === 0) return new Ratio(0, 0);
    const hit = scored.grades
      .slice(0, this.#k)
      .some((grade) => isRelevant(grade, this.#level));
    return new Ratio(hit ? 1 : 0, 1);
  }
}
