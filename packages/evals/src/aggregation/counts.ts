// The counts of one comparison that precision, recall and F1 read: the hits,
// the actual values and the expected values (scikit-learn's tp, tp + fp and
// tp + fn).
export class Counts {
  readonly hits: number;
  readonly actual: number;
  readonly expected: number;

  constructor({
    hits,
    actual,
    expected,
  }: {
    readonly hits: number;
    readonly actual: number;
    readonly expected: number;
  }) {
    this.hits = hits;
    this.actual = actual;
    this.expected = expected;
  }
}
