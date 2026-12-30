import { RefusedValueError } from '../refused-data-error.ts';
import type { Weighted } from '../scoring/scorecard-scorer.ts';
import { NON_EMPTY } from './empty-id.ts';
import { WHOLE_GRADE } from './whole-grade.ts';

// What one query gives the scorers of a ranked list: its qrels, the grade of
// each document of the pool by its id, and its weight. A grade is a safe
// integer (ranking ADR 0007): 0 is judged nonrelevant, a grade below 0 is in
// the pool but unjudged, and a measure reads a grade at or above its relevance
// level as relevant. An id is never the empty string (ranking ADR 0029).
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
    if (expected.has(''))
      throw new RefusedValueError({
        what: 'a document id of the qrels',
        expected: NON_EMPTY,
        given: '',
      });
    for (const [id, grade] of expected)
      if (!Number.isSafeInteger(grade))
        throw new RefusedValueError({
          what: `the grade of "${id}"`,
          expected: WHOLE_GRADE,
          given: grade,
        });
    this.expected = expected;
    this.weight = weight;
  }
}
