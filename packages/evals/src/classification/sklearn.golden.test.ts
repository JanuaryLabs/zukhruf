import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import {
  F1,
  Precision,
  Recall,
  type Scorer,
  ScorerSet,
  Totals,
} from '../index.ts';
import {
  AllClassMatches,
  type Average,
  BinaryAverage,
  BrierScore,
  ClassCounts,
  ClassMatches,
  type Label,
  LabelCase,
  LabelComparer,
  type LabelComparison,
  LabelsMatch,
  MacroAverage,
  MicroAverage,
  PerClass,
  ProbabilityComparer,
  SquaredErrorForm,
  WeightedAverage,
} from './index.ts';

// fixtures/sklearn/expected.json holds what scikit-learn 1.9.1 (numpy 2.5.4,
// CPython 3.12.9) gave for each case: generate.py makes it. A float NaN is
// the string "NaN".
const value = z.union([z.number(), z.literal('NaN')]);
const label = z.union([z.number(), z.string()]);
const scores = { precision: value, recall: value, f1: value };
const rows = z.array(z.union([label, z.array(z.number())]));
const sklearn = z.strictObject({
  case: z.string(),
  y_true: rows,
  y_pred: rows,
  sample_weight: z.array(z.number()).nullable().exactOptional(),
  labels: z.array(label).exactOptional(),
  accuracy: z.number(),
  none: z.strictObject({
    precision: z.array(value),
    recall: z.array(value),
    f1: z.array(value),
    support: z.array(z.number()),
  }),
  micro: z.strictObject(scores),
  macro: z.strictObject(scores),
  weighted: z.strictObject(scores),
  binary: z.strictObject({ pos_label: label, ...scores }).exactOptional(),
  confusion_matrix: z.array(z.array(z.number())).exactOptional(),
});
const call = z.strictObject({
  case: z.string(),
  metric: z.enum(['precision', 'recall', 'fbeta']),
  y_true: z.array(label),
  y_pred: z.array(label),
  kwargs: z.strictObject({
    average: z.enum(['micro', 'macro', 'weighted', 'binary']).nullable(),
    beta: z.number().exactOptional(),
    labels: z.array(label).exactOptional(),
    zero_division: value.exactOptional(),
    pos_label: label.exactOptional(),
    sample_weight: z.array(z.number()).exactOptional(),
  }),
  value: z.union([value, z.array(value)]),
});
const brier = z.strictObject({
  case: z.string(),
  y_true: z.array(label),
  y_proba: z.array(z.union([z.number(), z.array(z.number())])),
  sample_weight: z.array(z.number()).nullable(),
  pos_label: label.nullable(),
  value: z.number(),
});
const squaredError = z.strictObject({
  case: z.string(),
  y_true: z.array(z.literal([0, 1])),
  p: z.array(z.number()),
  value: z.number(),
});
type Value = z.infer<typeof value>;
type Sklearn = z.infer<typeof sklearn>;
type Brier = z.infer<typeof brier>;

const expected = z
  .strictObject({
    generator: z.string(),
    multiclass: z.array(sklearn),
    calls: z.array(call),
    multilabel: z.array(sklearn),
    brier: z.array(brier),
    squared_error: z.array(squaredError),
  })
  .parse(
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures/sklearn/expected.json'),
        'utf8',
      ),
    ),
  );

// The answers of a case: one LabelCase and one actual answer for each row. A
// row of a label indicator matrix is the set of the columns that hold 1.
const answers = (sklearn: Sklearn) =>
  sklearn.y_true.map((row, index) => {
    const labels = (y: Label | readonly number[]) =>
      typeof y === 'object'
        ? y.flatMap((value, column) => (value === 1 ? [column] : []))
        : y;
    return {
      testCase: new LabelCase({
        expected: labels(row),
        weight: sklearn.sample_weight?.[index] ?? 1,
      }),
      actual: labels(sklearn.y_pred[index] ?? []),
    };
  });

// The class set of a case: the sorted labels that scikit-learn recorded, or
// the columns of its rows.
const classes = (sklearn: Sklearn): readonly Label[] => {
  if (sklearn.labels !== undefined) return sklearn.labels;
  const row = sklearn.y_true[0];
  if (typeof row !== 'object')
    throw new TypeError(`The case ${sklearn.case} has no indicator rows.`);
  return row.map((_, column) => column);
};

const totalsOf = (
  sklearn: Sklearn,
  scorers: Readonly<Record<string, Scorer<LabelComparison> | PerClass>>,
) => {
  const scorer = new ScorerSet(scorers, {
    comparer: new LabelComparer({ labels: classes(sklearn) }),
  });
  const totals = new Totals();
  for (const { testCase, actual } of answers(sklearn))
    totals.add(scorer.score(actual, testCase), testCase.weight);
  return totals;
};

// The cases whose weights are integers: Totals adds with CPython's sum, so a
// float weight can differ from numpy's order of addition in the last bit.
const integerWeights = [...expected.multiclass, ...expected.multilabel].filter(
  ({ sample_weight }) => (sample_weight ?? []).every(Number.isInteger),
);

test("ClassMatches pooled by Totals gives scikit-learn's precision, recall and F1 of each class (average=None), for a class and for a set of classes", () => {
  const differ: string[] = [];

  for (const sklearn of integerWeights) {
    const labels = classes(sklearn);
    const totals = totalsOf(
      sklearn,
      Object.fromEntries(
        labels.flatMap((label): [string, Scorer<LabelComparison>][] => [
          [`${label} precision`, new Precision(new ClassMatches(label))],
          [`${label} recall`, new Recall(new ClassMatches(label))],
          [`${label} f1`, new F1(new ClassMatches(label))],
        ]),
      ),
    );
    for (const metric of ['precision', 'recall', 'f1'] as const)
      for (const [index, label] of labels.entries())
        if (
          !Object.is(
            totals.get(`${label} ${metric}`).value,
            sklearn.none[metric][index],
          )
        )
          differ.push(`${sklearn.case}: ${label} ${metric}`);
  }

  assert.deepEqual(differ, []);
});

test("AllClassMatches pooled by Totals gives scikit-learn's micro precision, recall and F1", () => {
  const differ: string[] = [];

  for (const sklearn of integerWeights) {
    const totals = totalsOf(sklearn, {
      precision: new Precision(new AllClassMatches()),
      recall: new Recall(new AllClassMatches()),
      f1: new F1(new AllClassMatches()),
    });
    for (const metric of ['precision', 'recall', 'f1'] as const)
      if (!Object.is(totals.get(metric).value, sklearn.micro[metric]))
        differ.push(`${sklearn.case}: ${metric}`);
  }

  assert.deepEqual(differ, []);
});

test("an actual label outside the class set, as the answer null of a failed call, is a miss of its expected class and a predicted count of no class: AllClassMatches pooled by Totals and ClassCounts give scikit-learn's micro precision 0.4 and micro recall 1/3 with labels, and its macro precision and recall", () => {
  const calls = expected.calls.filter(
    (call) => call.case === 'an actual label outside labels',
  );
  const [call] = calls;
  assert.ok(call?.kwargs.labels);
  const labels = call.kwargs.labels;
  const scorer = new ScorerSet(
    {
      precision: new Precision(new AllClassMatches()),
      recall: new Recall(new AllClassMatches()),
    },
    { comparer: new LabelComparer({ labels }) },
  );
  const totals = new Totals();
  for (const [index, label] of call.y_true.entries())
    totals.add(
      scorer.score(
        call.y_pred[index],
        new LabelCase({ expected: label, weight: 1 }),
      ),
      1,
    );
  const counts = ClassCounts.of({
    labels,
    expected: call.y_true,
    actual: call.y_pred,
  });
  const averageOf = { micro: new MicroAverage(), macro: new MacroAverage() };

  const got = calls.map(({ metric, kwargs }) => {
    if (metric === 'fbeta') throw new Error('counts has no fbeta method.');
    assert.ok(kwargs.average === 'micro' || kwargs.average === 'macro');
    return [
      metric,
      kwargs.average,
      counts[metric]({ average: averageOf[kwargs.average] }),
    ];
  });

  assert.deepEqual(
    got,
    calls.map(({ metric, kwargs, value }) => [metric, kwargs.average, value]),
  );
  assert.deepEqual(
    [totals.get('precision').value, totals.get('recall').value],
    [0.4, 0.3333333333333333],
  );
  assert.deepEqual(
    calls
      .filter(({ kwargs }) => kwargs.average === 'micro')
      .map(({ value }) => value),
    [0.4, 0.3333333333333333],
  );
});

test("LabelsMatch pooled by Totals gives scikit-learn's accuracy_score, the subset accuracy for a set of classes", () => {
  const differ = integerWeights
    .filter(
      (sklearn) =>
        !Object.is(
          totalsOf(sklearn, { accuracy: new LabelsMatch() }).get('accuracy')
            .value,
          sklearn.accuracy,
        ),
    )
    .map((sklearn) => sklearn.case);

  assert.deepEqual(differ, []);
});

test("PerClass gives the ratio of each class under the label `${class} ${label}`, and Totals of them gives scikit-learn's recall of each class", () => {
  const sklearn = expected.multiclass.find(
    (sklearn) => sklearn.case === 'strings in code point order',
  );
  assert.ok(sklearn);

  const totals = totalsOf(sklearn, {
    recall: new PerClass(new Recall(new AllClassMatches())),
  });

  assert.deepEqual(
    (sklearn.labels ?? []).map((label) => totals.get(`${label} recall`).value),
    sklearn.none.recall,
  );
});

const number = (value: Value) => (value === 'NaN' ? Number.NaN : value);
const averages = {
  micro: new MicroAverage(),
  macro: new MacroAverage(),
  weighted: new WeightedAverage(),
} as const;

// The counts of a case: of the labels of each answer with the class set that
// scikit-learn recorded, or of the rows of its label indicator matrices.
const countsOf = (sklearn: Sklearn): ClassCounts => {
  const weights =
    sklearn.sample_weight === null || sklearn.sample_weight === undefined
      ? {}
      : { weights: sklearn.sample_weight };
  const rows = (y: Sklearn['y_true']) =>
    y.map((row) => {
      if (typeof row !== 'object')
        throw new TypeError(`The case ${sklearn.case} mixes labels and rows.`);
      return row;
    });
  return sklearn.labels === undefined
    ? ClassCounts.ofIndicators({
        expected: rows(sklearn.y_true),
        actual: rows(sklearn.y_pred),
        ...weights,
      })
    : ClassCounts.of({
        labels: sklearn.labels,
        expected: sklearn.y_true.map((label) => {
          if (typeof label === 'object')
            throw new TypeError(
              `The case ${sklearn.case} mixes labels and rows.`,
            );
          return label;
        }),
        actual: sklearn.y_pred.map((label) => {
          if (typeof label === 'object')
            throw new TypeError(
              `The case ${sklearn.case} mixes labels and rows.`,
            );
          return label;
        }),
        ...weights,
      });
};

// The precision, recall and F1 of the counts, with the average.
const scoresOf = (counts: ClassCounts, average: Average) => ({
  precision: counts.precision({ average }),
  recall: counts.recall({ average }),
  f1: counts.fBeta({ beta: 1, average }),
});

// The counts of one class of a case, as scikit-learn's labels=[label]: each
// answer is added to counts whose class set is [label].
const classCountsOf = (sklearn: Sklearn, label: Label): ClassCounts => {
  const counts = new ClassCounts({
    labels: [label],
    multilabel: sklearn.labels === undefined,
  });
  const comparer = new LabelComparer({ labels: classes(sklearn) });
  for (const { testCase, actual } of answers(sklearn))
    counts.add(comparer.compare(actual, testCase), testCase.weight);
  return counts;
};

test("ClassCounts gives scikit-learn's accuracy, the micro, macro and weighted precision, recall and F1, the score of each class and the support, bit for bit, with float sample weights too, for a class and for a set of classes", () => {
  const differ: string[] = [];

  for (const sklearn of [...expected.multiclass, ...expected.multilabel]) {
    const counts = countsOf(sklearn);
    const got = {
      accuracy: counts.accuracy(),
      ...Object.fromEntries(
        Object.entries(averages).map(([name, average]) => [
          name,
          scoresOf(counts, average),
        ]),
      ),
      none: {
        ...Object.fromEntries(
          (['precision', 'recall', 'f1'] as const).map((metric) => [
            metric,
            classes(sklearn).map(
              (label) =>
                scoresOf(classCountsOf(sklearn, label), new MacroAverage())[
                  metric
                ],
            ),
          ]),
        ),
        support: [...counts.support().values()],
      },
    };
    const want = {
      accuracy: sklearn.accuracy,
      micro: sklearn.micro,
      macro: sklearn.macro,
      weighted: sklearn.weighted,
      none: sklearn.none,
    };
    if (!isDeepStrictEqual(got, want)) differ.push(sklearn.case);
  }

  assert.deepEqual(differ, []);
});

test("BinaryAverage gives scikit-learn's average='binary' of the positive label for answers of two labels or fewer", () => {
  const differ: string[] = [];

  for (const sklearn of expected.multiclass) {
    if (sklearn.binary === undefined) continue;
    const { pos_label, ...want } = sklearn.binary;
    const got = scoresOf(countsOf(sklearn), new BinaryAverage(pos_label));
    if (!isDeepStrictEqual(got, want)) differ.push(sklearn.case);
  }

  assert.deepEqual(differ, []);
});

test("confusionMatrix gives scikit-learn's confusion_matrix: a row for each expected label and a column for each actual label, in the order of the labels", () => {
  const differ = expected.multiclass
    .filter((sklearn) => {
      const matrix = countsOf(sklearn).confusionMatrix();
      return !isDeepStrictEqual(
        [matrix.labels, matrix.rows()],
        [sklearn.labels, sklearn.confusion_matrix],
      );
    })
    .map((sklearn) => sklearn.case);

  assert.deepEqual(differ, []);
});

test("ClassCounts gives scikit-learn's value for each call with labels, zero_division 0, 1 or NaN, beta 0.5, 0.3 or 2, and the binary average", () => {
  const differ: string[] = [];

  for (const call of expected.calls) {
    const { average, beta, labels, zero_division, pos_label, sample_weight } =
      call.kwargs;
    // scikit-learn's labels, or the sorted labels of both sides for
    // labels=None, as unique_labels gives them.
    const classSet =
      labels ??
      [...new Set([...call.y_true, ...call.y_pred])].toSorted((left, right) => {
        if (typeof left !== 'number' || typeof right !== 'number')
          throw new TypeError(
            `The case ${call.case} has a class that is no number.`,
          );
        return left - right;
      });
    const score = (classLabels: readonly Label[], average: Average) => {
      const counts = ClassCounts.of({
        labels: classLabels,
        expected: call.y_true,
        actual: call.y_pred,
        ...(sample_weight === undefined ? {} : { weights: sample_weight }),
      });
      const options = {
        average,
        ...(zero_division === undefined
          ? {}
          : { zeroDivision: number(zero_division) }),
      };
      if (call.metric === 'fbeta')
        return counts.fBeta({ beta: beta ?? Number.NaN, ...options });
      return counts[call.metric](options);
    };
    const value =
      average === null
        ? classSet.map((label) => score([label], new MacroAverage()))
        : score(
            classSet,
            average === 'binary'
              ? new BinaryAverage(pos_label ?? 1)
              : averages[average],
          );
    const want =
      typeof call.value === 'object'
        ? call.value.map(number)
        : number(call.value);
    if (!isDeepStrictEqual(value, want))
      differ.push(`${call.case}: ${call.metric} ${String(average)}`);
  }

  assert.deepEqual(differ, []);
});

// The comparisons of a Brier case, as an answer gives them: an object of the
// probability of each label, or of the positive label only.
const probabilitiesOf = (brier: Brier) => {
  const labels = [...new Set(brier.y_true)].toSorted((left, right) =>
    typeof left === 'number' && typeof right === 'number'
      ? left - right
      : String(left) < String(right)
        ? -1
        : 1,
  );
  return brier.y_true.map((label, index) => {
    const row = brier.y_proba[index] ?? [];
    const actual =
      typeof row === 'number'
        ? { [String(brier.pos_label)]: row }
        : Object.fromEntries(
            labels.map((name, column) => [String(name), row[column]]),
          );
    return new ProbabilityComparer().compare(
      JSON.stringify(actual),
      new LabelCase({ expected: label, weight: 1 }),
    );
  });
};

test("BrierScore gives scikit-learn's brier_score_loss bit for bit: of the positive label, of a column for each of two, three and 12 labels, and with float sample weights", () => {
  const differ = expected.brier
    .filter((brier) => {
      const score = new BrierScore(
        brier.pos_label === null ? {} : { positiveLabel: brier.pos_label },
      );
      const value =
        brier.sample_weight === null
          ? score.mean(probabilitiesOf(brier))
          : score.mean(probabilitiesOf(brier), brier.sample_weight);
      return !Object.is(value, brier.value);
    })
    .map((brier) => brier.case);

  assert.deepEqual(differ, []);
});

test("the ratio of BrierScore for one answer is its score over 1, scikit-learn's brier_score_loss of that answer", () => {
  const brier = expected.brier.find(({ case: name }) => name === 'one answer');
  assert.ok(brier);
  const [comparison] = probabilitiesOf(brier);
  assert.ok(comparison);

  const ratio = new BrierScore({ positiveLabel: 1 }).score(comparison);

  assert.deepEqual([ratio.part, ratio.whole], [brier.value, 1]);
});

test("BrierScore with the SquaredErrorForm gives numpy's np.mean((p - y) ** 2) bit for bit, also where scikit-learn's form differs in the last bit", () => {
  const differ = expected.squared_error
    .filter(({ y_true, p, value }) => {
      const comparisons = y_true.map((label, index) =>
        new ProbabilityComparer().compare(
          { 1: p[index] },
          new LabelCase({ expected: label, weight: 1 }),
        ),
      );
      const score = new BrierScore({
        positiveLabel: 1,
        form: new SquaredErrorForm(),
      });
      return !Object.is(score.mean(comparisons), value);
    })
    .map(({ case: name }) => name);

  assert.deepEqual(differ, []);
});
