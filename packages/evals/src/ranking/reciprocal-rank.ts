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

// The options that ReciprocalRank reads; with no k, it reads the whole list.
export type ReciprocalRankOptions = {
  readonly k?: number;
  readonly judgedOnly?: boolean;
  readonly relevanceLevel?: number;
};

// Ratio(1, rank) of the first relevant document of the first k ranks, else
// Ratio(0, 1); with no k, of the whole list: trec_eval's recip_rank. A query
// with no relevant document gives Ratio(0, 0). A document is relevant from a
// grade of relevanceLevel (trec_eval's -l, 1 by default).
// With judgedOnly, it scores the condensed list (Ranking.judgedOnly), as
// ir_measures' judged_only and trec_eval's -J do. Its name is ir_measures':
// RR, RR@k, RR(rel=2)@k; never its alias MRR.
export class ReciprocalRank<
  const O extends ReciprocalRankOptions = NoOptions<ReciprocalRankOptions>,
> implements Measure<MeasureName<'RR', O, EveryOption>> {
  readonly higherIsBetter = true;
  readonly name: MeasureName<'RR', O, EveryOption>;
  readonly #k: number;
  readonly #judgedOnly: boolean;
  readonly #level: number;

  constructor(given?: OnlyOptions<O, ReciprocalRankOptions>) {
    const options: O | undefined = given;
    const k = options?.k;
    this.#k = k === undefined ? Infinity : cutoff(k);
    this.#judgedOnly = options?.judgedOnly ?? false;
    this.#level = relevanceLevel(options?.relevanceLevel ?? 1);
    this.name = irMeasuresName('RR', options, everyOption);
  }

  score(ranking: Ranking): Ratio {
    const scored = scoredRanking(ranking, this.#judgedOnly);
    if (scored.relevant(this.#level) === 0) return new Ratio(0, 0);
    const index = scored.grades
      .slice(0, this.#k)
      .findIndex((grade) => isRelevant(grade, this.#level));
    return index === -1 ? new Ratio(0, 1) : new Ratio(1, index + 1);
  }
}
