import { NeumaierSum } from '@zukhruf/python';

import {
  CountsForm,
  type FMeasureForm,
} from '../../aggregation/f-measure-form.ts';
import { Ratio } from '../../aggregation/ratio.ts';
import type { Scorer } from '../../scorers/scorer.ts';
import { BagOfWords } from '../comparison/bag-of-words.ts';
import type { Comparison } from '../comparison/comparison.ts';
import type { LeafValue } from '../comparison/leaf-pair.ts';

// The sum of the token F1 of each expected leaf and the actual value at its
// path, over the expected leaves (mean_token_f1 of evaluate.py). Words are
// read as SQuAD's normalize_answer reads them. A leaf where neither value has
// a word gives whenNoWords (evaluate.py gives 1), and a path that the actual
// value does not have is read as absentAs (evaluate.py reads None), as is a
// actual null when the comparison reads null as missing. The form is the
// arithmetic of each F1: evaluate.py's is PrecisionRecallForm.
export class TokenF1 implements Scorer<Comparison> {
  readonly higherIsBetter = true;
  readonly #whenNoWords: number;
  readonly #absentAs: LeafValue;
  readonly #form: FMeasureForm;

  constructor({
    whenNoWords,
    absentAs,
    form = new CountsForm(),
  }: {
    readonly whenNoWords: number;
    readonly absentAs: LeafValue;
    readonly form?: FMeasureForm;
  }) {
    this.#whenNoWords = whenNoWords;
    this.#absentAs = absentAs;
    this.#form = form;
  }

  score(comparison: Comparison): Ratio {
    // CPython's sum, so the mean of the floats is that of evaluate.py.
    const sum = new NeumaierSum();
    let expected = 0;
    for (const pair of comparison.leaves()) {
      if (pair.expected === undefined) continue;
      expected++;
      sum.add(
        this.#tokenF1(
          pair.expected.value,
          pair.actual === undefined ? this.#absentAs : pair.actual.value,
        ),
      );
    }
    return new Ratio(sum.value, expected);
  }

  // token_f1 of evaluate.py: the F1 of the shared words, in the form.
  #tokenF1(expected: LeafValue, actual: LeafValue): number {
    const expectedWords = BagOfWords.of(expected);
    const actualWords = BagOfWords.of(actual);
    if (expectedWords.size === 0 && actualWords.size === 0)
      return this.#whenNoWords;
    return this.#form.of(expectedWords.shared(actualWords), 1);
  }
}
