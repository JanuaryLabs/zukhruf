import type { Ratio } from '../aggregation/ratio.ts';
import { Recall } from '../scorers/recall.ts';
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

// The options that RankedRecall reads, those of RankedMatches.
export type RankedRecallOptions = {
  readonly k: number;
  readonly judgedOnly?: boolean;
  readonly relevanceLevel?: number;
};

// Recall over the RankedMatches of the first k ranks: trec_eval's recall_k.
// Recall stays generic over its input; this is the pair that has an
// ir_measures name: R@k, R(rel=2)@k, R(rel=2,judged_only=True)@k.
export class RankedRecall<
  const O extends RankedRecallOptions = RankedRecallOptions,
> implements Measure<MeasureName<'R', O, EveryOption>> {
  readonly higherIsBetter = true;
  readonly name: MeasureName<'R', O, EveryOption>;
  readonly #recall: Recall<Ranking>;

  constructor(given: OnlyOptions<O, RankedRecallOptions>) {
    const options: O = given;
    this.#recall = new Recall(new RankedMatches(options));
    this.name = irMeasuresName('R', options, everyOption);
  }

  score(ranking: Ranking): Ratio {
    return this.#recall.score(ranking);
  }
}
