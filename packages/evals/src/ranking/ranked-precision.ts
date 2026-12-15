import type { Ratio } from '../aggregation/ratio.ts';
import { Precision } from '../scorers/precision.ts';
import {
  type EveryOption,
  type Measure,
  type MeasureName,
  type OnlyOptions,
  everyOption,
  irMeasuresName,
} from './measure.ts';
import { RankedMatches } from './ranked-matches.ts';
import type { Ranking } from './ranking.ts';

// The options that RankedPrecision reads, those of RankedMatches.
export type RankedPrecisionOptions = {
  readonly k: number;
  readonly judgedOnly?: boolean;
  readonly relevanceLevel?: number;
};

// Precision over the RankedMatches of the first k ranks: trec_eval's P_k.
// Precision stays generic over its input; this is the pair that has an
// ir_measures name: P@k, P(rel=2)@k, P(rel=2,judged_only=True)@k.
export class RankedPrecision<
  const O extends RankedPrecisionOptions = RankedPrecisionOptions,
> implements Measure<MeasureName<'P', O, EveryOption>> {
  readonly higherIsBetter = true;
  readonly name: MeasureName<'P', O, EveryOption>;
  readonly #precision: Precision<Ranking>;

  constructor(given: OnlyOptions<O, RankedPrecisionOptions>) {
    const options: O = given;
    this.#precision = new Precision(new RankedMatches(options));
    this.name = irMeasuresName('P', options, everyOption);
  }

  score(ranking: Ranking): Ratio {
    return this.#precision.score(ranking);
  }
}
