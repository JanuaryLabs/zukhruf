import { Ratio } from '../aggregation/ratio.ts';
import {
  type Measure,
  type MeasureName,
  type OnlyOptions,
  irMeasuresName,
} from './measure.ts';
import { type Ranking, cutoff, isJudged } from './ranking.ts';

// The options that Unjudged reads: its cut-off only.
export type UnjudgedOptions = { readonly k: number };

// The unjudged documents of the first k ranks (not in the qrels, or with a
// negative grade), of k: trec_eval's unj_k (m_unjudged.c), a red flag that a
// run finds documents that the qrels do not cover. Judged documents fill a
// shorter list, so its whole stays k. Fewer unjudged documents is better.
// Its name is Unjudged@k, a custom name in ir_measures' grammar: ir_measures'
// Judged@k is not its complement, as it divides by the length of a shorter
// list and counts a negative grade as judged (ranking ADR 0020).
export class Unjudged<
  const O extends UnjudgedOptions = UnjudgedOptions,
> implements Measure<MeasureName<'Unjudged', O, 'k'>> {
  readonly higherIsBetter = false;
  readonly name: MeasureName<'Unjudged', O, 'k'>;
  readonly #k: number;

  constructor(given: OnlyOptions<O, UnjudgedOptions>) {
    const options: O = given;
    this.#k = cutoff(options.k);
    this.name = irMeasuresName('Unjudged', options, ['k']);
  }

  score({ grades }: Ranking): Ratio {
    return new Ratio(
      grades.slice(0, this.#k).filter((grade) => !isJudged(grade)).length,
      this.#k,
    );
  }
}
