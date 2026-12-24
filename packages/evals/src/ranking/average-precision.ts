import { Ratio } from '../aggregation/ratio.ts';
import {
  type EveryOption,
  type Measure,
  type MeasureName,
  type NoOptions,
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

// The options that AveragePrecision reads; with no k, it reads the whole list.
export type AveragePrecisionOptions = {
  readonly k?: number;
  readonly judgedOnly?: boolean;
  readonly relevanceLevel?: number;
};

// The sum of the precision at the rank of each relevant document of the
// first k ranks, over the relevant documents of the qrels: trec_eval's
// map_cut_k, and with no k its map, over the whole list. A query with no
// relevant document gives Ratio(0, 0). A document is relevant from a grade
// of relevanceLevel (trec_eval's -l, 1 by default).
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do. Its name is ir_measures':
// AP, AP@k, AP(rel=2)@k; never its alias MAP.
export class AveragePrecision<
  const O extends AveragePrecisionOptions = NoOptions<AveragePrecisionOptions>,
> implements Measure<MeasureName<'AP', O, EveryOption>> {
  readonly higherIsBetter = true;
  readonly name: MeasureName<'AP', O, EveryOption>;
  readonly #k: number;
  readonly #judgedOnly: boolean;
  readonly #level: number;

  constructor(given?: OnlyOptions<O, AveragePrecisionOptions>) {
    const options: O | undefined = given;
    const k = options?.k;
    this.#k = k === undefined ? Infinity : cutoff(k);
    this.#judgedOnly = options?.judgedOnly ?? false;
    this.#level = relevanceLevel(options?.relevanceLevel ?? 1);
    this.name = irMeasuresName('AP', options, everyOption);
  }

  score(ranking: Ranking): Ratio {
    const scored = scoredRanking(ranking, this.#judgedOnly);
    let found = 0;
    let sum = 0;
    for (const [index, grade] of scored.grades.slice(0, this.#k).entries())
      if (isRelevant(grade, this.#level)) {
        found++;
        sum += found / (index + 1);
      }
    return new Ratio(sum, scored.relevant(this.#level));
  }
}
