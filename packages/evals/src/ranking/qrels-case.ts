import type { Weighted } from '../scoring/scorecard-scorer.ts';

// What one query gives the scorers of a ranked list: its qrels, the grade of
// each judged document by its id, and its weight. A grade is a whole number,
// as trec_eval reads it; a grade of 1 or more is relevant (the relevance
// level 1), and a grade of 0 or less is judged nonrelevant.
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
        throw new TypeError(
          `The grade of "${id}" is a whole number, not ${JSON.stringify(grade)}`,
        );
    this.expected = expected;
    this.weight = weight;
  }
}
