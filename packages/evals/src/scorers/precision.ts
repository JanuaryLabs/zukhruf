import { Ratio } from '../aggregation/ratio.ts';
import type { Matches } from './matches.ts';
import type { Scorer } from './scorer.ts';

// The hits of the actual values: Ratio(hits, actual).
export class Precision<Input> implements Scorer<Input> {
  readonly higherIsBetter = true;
  readonly #matches: Matches<Input>;

  constructor(matches: Matches<Input>) {
    this.#matches = matches;
  }

  score(input: Input): Ratio {
    const { hits, actual } = this.#matches.counts(input);
    return new Ratio(hits, actual);
  }
}
