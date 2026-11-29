import { sum } from '@zukhruf/statistics';

import { Counts } from '../aggregation/counts.ts';
import {
  CountsForm,
  type FMeasureForm,
} from '../aggregation/f-measure-form.ts';
import type { Average } from './average.ts';
import { ConfusionMatrix } from './confusion-matrix.ts';
import { LabelComparison } from './label-comparison.ts';
import type { Label } from './label.ts';

// The options of a score of the classes: the average and the score of a
// class whose denominator is 0 (0, as scikit-learn's "warn" gives, 1 or NaN).
type ScoreOptions = {
  readonly average: Average;
  readonly zeroDivision?: 0 | 1 | number;
};

// The running counts of one class, added in the order of the answers.
class Tally {
  hits = 0;
  actual = 0;
  expected = 0;

  counts(): Counts {
    return new Counts(this);
  }
}

// The counts of each class of the class set over many answers, as
// scikit-learn's multilabel_confusion_matrix gives them with its labels: the
// true positives (hits), the predicted (actual) and the true (expected), each
// the sum of the weights of the answers in their order, as numpy's bincount
// adds them. Add each
// comparison, then read the metrics of a whole run (torchmetrics' update and
// compute). It also keeps the weight of each right answer for the accuracy,
// and the weight of each pair of labels for the confusion matrix. The counts
// are of one class for each answer (multiclass) or of a set of classes
// (multilabel), as torchmetrics has a multiclass and a multilabel class.
// The class set is the classes of the task, in the order that the caller
// gives (scikit-learn's labels). A label outside it counts in no class, on
// either side, and the confusion matrix has no pair with it. The accuracy
// still reads it: the answer is wrong.
export class ClassCounts {
  readonly #multilabel: boolean;
  readonly #classes: ReadonlyMap<Label, Tally>;
  readonly #rights: number[] = [];
  readonly #weights: number[] = [];
  readonly #pairs = new Map<Label, Map<Label, number>>();

  constructor({
    labels,
    multilabel,
  }: {
    readonly labels: readonly Label[];
    readonly multilabel: boolean;
  }) {
    this.#multilabel = multilabel;
    this.#classes = new Map(labels.map((label) => [label, new Tally()]));
  }

  // The counts of two arrays of labels, one label for each answer
  // (multiclass), with the weight of each answer (1 when none is given).
  static of({
    labels,
    expected,
    actual,
    weights,
  }: {
    readonly labels: readonly Label[];
    readonly expected: readonly Label[];
    readonly actual: readonly Label[];
    readonly weights?: readonly number[];
  }): ClassCounts {
    const counts = new ClassCounts({ labels, multilabel: false });
    for (const [expectedLabel, actualLabel, weight] of ClassCounts.#answers(
      expected,
      actual,
      weights,
    ))
      counts.add(
        new LabelComparison({
          actual: new Set([actualLabel]),
          expected: new Set([expectedLabel]),
          labels,
        }),
        weight,
      );
    return counts;
  }

  // The counts of two label indicator matrices (multilabel): a row of 0 and 1
  // for each answer, a column for each label. Each column is a class, also
  // when no answer has it.
  static ofIndicators({
    expected,
    actual,
    weights,
  }: {
    readonly expected: readonly (readonly number[])[];
    readonly actual: readonly (readonly number[])[];
    readonly weights?: readonly number[];
  }): ClassCounts {
    const columns = expected[0]?.length ?? 0;
    const classes = Array.from({ length: columns }, (_, column) => column);
    const counts = new ClassCounts({ labels: classes, multilabel: true });
    const labels = (row: readonly number[]) => {
      if (
        row.length !== columns ||
        row.some((value) => value !== 0 && value !== 1)
      )
        throw new RangeError(
          `A row of a label indicator matrix holds ${columns} values of 0 or 1, not ${JSON.stringify(row)}.`,
        );
      return new Set(
        row.flatMap((value, column) => (value === 1 ? [column] : [])),
      );
    };
    for (const [expectedRow, actualRow, weight] of ClassCounts.#answers(
      expected,
      actual,
      weights,
    ))
      counts.add(
        new LabelComparison({
          actual: labels(actualRow),
          expected: labels(expectedRow),
          labels: classes,
        }),
        weight,
      );
    return counts;
  }

  // The expected side, the actual side and the weight of each answer. An
  // answer without a weight weighs 1.
  static *#answers<Side>(
    expected: readonly Side[],
    actual: readonly Side[],
    weights: readonly number[] | undefined,
  ): Generator<[Side, Side, number]> {
    const unequal = new RangeError(
      `The expected labels, the actual labels and the weights have ${expected.length}, ${actual.length} and ${weights?.length ?? expected.length} answers.`,
    );
    if (
      actual.length !== expected.length ||
      (weights !== undefined && weights.length !== expected.length)
    )
      throw unequal;
    for (const [index, side] of expected.entries()) {
      const other = actual[index];
      if (other === undefined) throw unequal;
      yield [side, other, weights?.[index] ?? 1];
    }
  }

  // Adds one answer with its weight, to the classes of the class set of the
  // counts. Multiclass counts refuse an answer with no label or more than one
  // label on a side.
  add(comparison: LabelComparison, weight: number): void {
    const { actual, expected } = comparison;
    if (!this.#multilabel && (actual.size !== 1 || expected.size !== 1))
      throw new RangeError(
        `Multiclass counts take one actual and one expected label for each answer, not ${JSON.stringify([...actual])} and ${JSON.stringify([...expected])}.`,
      );
    for (const label of actual.union(expected)) {
      const tally = this.#classes.get(label);
      if (tally === undefined) continue;
      if (actual.has(label)) tally.actual += weight;
      if (expected.has(label)) tally.expected += weight;
      if (actual.has(label) && expected.has(label)) tally.hits += weight;
    }
    const right = actual.size === expected.size && actual.isSubsetOf(expected);
    this.#rights.push(right ? weight : 0);
    this.#weights.push(weight);
    if (this.#multilabel) return;
    const [expectedLabel] = expected;
    const [actualLabel] = actual;
    if (
      expectedLabel === undefined ||
      actualLabel === undefined ||
      !this.#classes.has(expectedLabel) ||
      !this.#classes.has(actualLabel)
    )
      return;
    const row = this.#pairs.getOrInsertComputed(expectedLabel, () => new Map());
    row.set(actualLabel, (row.get(actualLabel) ?? 0) + weight);
  }

  // The class set, in the order that the caller gives.
  labels(): Label[] {
    return [...this.#classes.keys()];
  }

  // accuracy_score: the weight of the right answers over the weight of all
  // answers, each with numpy's pairwise sum. An answer is right when its
  // actual labels are its expected labels (the subset accuracy for a set of
  // classes).
  accuracy(): number {
    return sum(this.#rights) / sum(this.#weights);
  }

  // precision_score: hits / actual of each class, then the average.
  precision(options: ScoreOptions): number {
    return this.#score(options, ({ hits, actual }) =>
      actual === 0 ? undefined : hits / actual,
    );
  }

  // recall_score: hits / expected of each class, then the average.
  recall(options: ScoreOptions): number {
    return this.#score(options, ({ hits, expected }) =>
      expected === 0 ? undefined : hits / expected,
    );
  }

  // fbeta_score: the F-beta of each class in the form (scikit-learn's
  // CountsForm by default), then the average. Its denominator is
  // β²·expected + actual.
  fBeta({
    beta,
    form = new CountsForm(),
    ...options
  }: ScoreOptions & {
    readonly beta: number;
    readonly form?: FMeasureForm;
  }): number {
    return this.#score(options, (counts) =>
      beta ** 2 * counts.expected + counts.actual === 0
        ? undefined
        : form.of(counts, beta),
    );
  }

  // The true count of each class of the class set, in its order.
  support(): ReadonlyMap<Label, number> {
    return new Map(
      this.#classes.entries().map(([label, { expected }]) => [label, expected]),
    );
  }

  // confusion_matrix of the answers, with the class set in its order. A set
  // of classes has no confusion matrix (scikit-learn raises), so it throws.
  confusionMatrix(): ConfusionMatrix {
    if (this.#multilabel)
      throw new RangeError(
        'Answers with a set of classes (multilabel) have no confusion matrix.',
      );
    return new ConfusionMatrix(this.labels(), this.#pairs);
  }

  #score(
    { average, zeroDivision = 0 }: ScoreOptions,
    score: (counts: Counts) => number | undefined,
  ): number {
    return average.of(
      {
        counts: new Map(
          this.#classes
            .entries()
            .map(([label, tally]) => [label, tally.counts()]),
        ),
        multilabel: this.#multilabel,
      },
      (counts) => score(counts) ?? zeroDivision,
    );
  }
}
