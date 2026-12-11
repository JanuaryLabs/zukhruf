import { NeumaierSum } from '@zukhruf/python';

import { Ratio } from '../aggregation/ratio.ts';
import type { Scorer } from './scorer.ts';

// The mean of the values of some scorers for one record, over 1, with
// CPython's sum, such as a category of a benchmark. It takes one scorer or
// more, because the mean of no value has no value. Its scorers share one
// direction, which is its direction: a mean of a value where higher is better
// and a value where lower is better is better in neither direction.
export class MeanOf<Input> implements Scorer<Input> {
  readonly higherIsBetter: boolean;
  readonly #scorers: readonly Scorer<Input>[];

  constructor(scorer: Scorer<Input>, ...scorers: readonly Scorer<Input>[]) {
    if (scorers.some((other) => other.higherIsBetter !== scorer.higherIsBetter))
      throw new RangeError(
        'The scorers of a MeanOf have both directions: higher is better for some, and lower for others.',
      );
    this.higherIsBetter = scorer.higherIsBetter;
    this.#scorers = [scorer, ...scorers];
  }

  score(input: Input): Ratio {
    return new Ratio(
      NeumaierSum.mean(
        this.#scorers.map((scorer) => scorer.score(input).value),
      ),
      1,
    );
  }
}
