import { RefusedDataError } from '../refused-data-error.ts';
import type { Weighted } from '../scoring/scorecard-scorer.ts';

// What one query gives the scorers of a ranked list: its qrels, the grade of
// each document of the pool by its id, and its weight. A grade is a whole
// number, as trec_eval reads it: 0 is judged nonrelevant, a grade below 0 is
// in the pool but unjudged, and a measure reads a grade at or above its
// relevance level as relevant.
export class QrelsCase implements Weighted {
  readonly expected: ReadonlyMap<string, number>;
  readonly weight: number;

  constructor({
    expected,
    weight,
  }: {
    readonly expected: ReadonlyMap<string, number>;
    readonly weight: number;
  }) {
    for (const [id, grade] of expected)
      if (!Number.isInteger(grade))
        throw new RefusedDataError(
          `The grade of "${id}" is a whole number, not ${JSON.stringify(grade)}`,
        );
    this.expected = expected;
    this.weight = weight;
  }
}
