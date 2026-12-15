import { sum } from '../sum/sum.ts';
import type { KappaWeights } from './kappa-weights.ts';

// Cohen's kappa of two raters who label the same items: the agreement
// beyond chance, 1 - (weighted observed disagreement) / (weighted
// disagreement that chance gives). The labels are the classes a rater can
// give, in their order: the weights read the index of a label in them, as
// cohen_kappa_score(first, second, labels=labels, weights=weights) of
// scikit-learn 1.10.0 does. The value is scikit-learn's to the last bit: the
// confusion matrix, the outer product of its column and row sums divided by
// the number of pairs, and NumPy's pairwise sum of each weighted matrix
// (ADR 0008).
export class CohenKappa<T> {
  // Keyed by unknown, so a label of the data that is not T finds no index.
  readonly #labels: ReadonlyMap<unknown, number>;
  readonly #weights: KappaWeights;

  constructor({
    labels,
    weights,
  }: {
    readonly labels: readonly T[];
    readonly weights: KappaWeights;
  }) {
    if (labels.length < 2)
      throw new RangeError(
        `Cohen's kappa needs at least two labels, not ${labels.length}`,
      );
    const indices = new Map<unknown, number>(
      labels.map((label, index) => [label, index]),
    );
    if (indices.size !== labels.length)
      throw new RangeError(
        `Each label comes once, so ${labels.length} labels are not ${indices.size} labels`,
      );
    this.#labels = indices;
    this.#weights = weights;
  }

  // The kappa of the labels that two raters give, paired by index. It is
  // undefined when chance gives no weighted disagreement: both raters give
  // one and the same label, where scikit-learn gives replace_undefined_by
  // (NaN by default).
  of(first: readonly T[], second: readonly T[]): number | undefined {
    if (first.length !== second.length)
      throw new RangeError(
        `The two raters label the same items, so they give as many labels, not ${first.length} and ${second.length}`,
      );
    if (first.length === 0)
      throw new RangeError("Cohen's kappa needs at least one pair of labels");
    const size = this.#labels.size;
    // The confusion matrix, row by row: the first rater's label is the row
    // and the second rater's label is the column. A copy of the confusion
    // matrix of @zukhruf/evals (ClassCounts), which depends on this package:
    // docs/copied-code.md records both places.
    const confusion = Array.from({ length: size * size }, () => 0);
    for (const [item, label] of first.entries()) {
      const cell =
        this.#index(label, item, 'first') * size +
        this.#index(second[item], item, 'second');
      confusion[cell] = (confusion[cell] ?? 0) + 1;
    }
    // sum0 is the sum of each column (the second rater) and sum1 the sum of
    // each row (the first rater), as scikit-learn names them. The counts are
    // whole numbers, so any order of the additions gives them.
    const indices = Array.from({ length: size }, (_, index) => index);
    const at = (row: number, column: number) =>
      confusion[row * size + column] ?? 0;
    const sum0 = indices.map((column) =>
      indices.reduce((total, row) => total + at(row, column), 0),
    );
    const sum1 = indices.map((row) =>
      indices.reduce((total, column) => total + at(row, column), 0),
    );
    const observed: number[] = [];
    const expected: number[] = [];
    for (const row of indices)
      for (const column of indices) {
        const weight = this.#weights.weight(row, column);
        observed.push(weight * at(row, column));
        expected.push(
          weight * (((sum0[row] ?? 0) * (sum1[column] ?? 0)) / first.length),
        );
      }
    const disagreement = sum(expected);
    if (disagreement === 0) return undefined;
    return 1 - sum(observed) / disagreement;
  }

  #index(label: unknown, item: number, rater: 'first' | 'second'): number {
    const index = this.#labels.get(label);
    if (index === undefined)
      throw new RangeError(
        `The ${rater} rater gives ${String(label)} to item ${item}, which is not one of the labels`,
      );
    return index;
  }
}
