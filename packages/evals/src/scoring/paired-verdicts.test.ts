import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { Holm, Linear, PercentileInterval } from '@zukhruf/statistics';

import { PairedBootstrap, PairedVerdicts, Ratio, Run } from '../index.ts';

// The parts of each score on tests a and b, as [part, whole] in the baseline
// and then the change. A resample of [a, a] moves the score against the
// observed difference, and a resample of [a, b] gives it.
const movements = {
  // 0.25 → 0.75
  rises: { a: [1, 1, 0, 1], b: [0, 3, 3, 3] },
  // 0.75 → 0.25
  falls: { a: [0, 1, 1, 1], b: [3, 3, 0, 3] },
  // No whole on a or b in either run, so no resample has a value.
  empty: { a: [0, 0, 0, 0], b: [0, 0, 0, 0] },
} as const;

type Movement = keyof typeof movements;

const runs = (scores: Record<string, Movement>) => {
  const baseline = new Run();
  const change = new Run();
  for (const testId of ['a', 'b'] as const) {
    const ratios = (offset: 0 | 2) => ({
      ratios: new Map(
        Object.entries(scores).map(([name, movement]) => {
          const parts = movements[movement][testId];
          return [
            name,
            new Ratio(parts[offset] ?? Number.NaN, parts[offset + 1] ?? 0),
          ];
        }),
      ),
    });
    baseline.add(testId, ratios(0), 1);
    change.add(testId, ratios(2), 1);
  }
  return { baseline, change };
};

// A paired bootstrap of `resamples` resamples for each verdict, in order: for
// the i-th verdict, the first against[i] resamples draw [a, a] and the others
// [a, b], so its p is 2 · against[i] / resamples (at most 1).
const scripted = (resamples: number, ...against: number[]) => {
  const indices: number[] = [];
  for (const count of against)
    for (let resample = 0; resample < resamples; resample += 1)
      indices.push(0, resample < count ? 0 : 1);
  const next = indices.values();
  return new PairedBootstrap({
    nResamples: resamples,
    randomIndex: () => next.next().value ?? Number.NaN,
    interval: new PercentileInterval({
      low: 0.025,
      high: 0.975,
      method: new Linear(),
    }),
  });
};

const higher = (...names: string[]) =>
  names.map((name) => ({ name, higherIsBetter: true }));

test('each verdict is PairedBootstrap.verdict on the two runs, drawn in the order of the scores; the primary is decided on its own p and the others on their Holm p', () => {
  const { baseline, change } = runs({
    recall: 'rises',
    precision: 'rises',
    f1: 'falls',
  });
  const expected = scripted(100, 3, 1, 0);
  const [recall, precision, f1] = ['recall', 'precision', 'f1'].map((name) =>
    expected.verdict(baseline, change, name, { higherIsBetter: true }),
  );
  assert.ok(recall && precision && f1);
  assert.ok(
    recall.result !== 'untested' &&
      precision.result !== 'untested' &&
      f1.result !== 'untested',
  );
  const [recallHolm = Number.NaN, f1Holm = Number.NaN] = new Holm().adjust([
    recall.p,
    f1.p,
  ]);

  const verdicts = new PairedVerdicts({
    scores: higher('recall', 'precision', 'f1'),
    primary: 'precision',
    bootstrap: scripted(100, 3, 1, 0),
  }).verdicts(baseline, change);

  assert.deepEqual(verdicts, {
    primary: { verdict: precision, result: 'better' },
    others: [
      { verdict: recall, holm: recallHolm, result: 'inconclusive' },
      { verdict: f1, holm: f1Holm, result: 'worse' },
    ],
  });
});

void test.each(
  [
    {
      name: 'a p of 0.04 among two scores is 0.08 after Holm, so it is not beyond chance',
      against: [2, 2, 10],
      expected: [
        ['primary', 0.04, undefined, 'better'],
        ['recall', 0.04, 0.08, 'inconclusive'],
        ['precision', 0.2, 0.2, 'inconclusive'],
      ],
    },
    {
      name: 'a p of 0.02 among two scores is 0.04 after Holm, so it stays beyond chance',
      against: [2, 1, 10],
      expected: [
        ['primary', 0.04, undefined, 'better'],
        ['recall', 0.02, 0.04, 'better'],
        ['precision', 0.2, 0.2, 'inconclusive'],
      ],
    },
  ],
  ({ name, against, expected }) =>
    test(`the primary score is tested alone and Holm corrects the others: ${name}`, () => {
      const { baseline, change } = runs({
        primary: 'rises',
        recall: 'rises',
        precision: 'rises',
      });

      const { primary, others } = new PairedVerdicts({
        scores: higher('primary', 'recall', 'precision'),
        primary: 'primary',
        bootstrap: scripted(100, ...against),
      }).verdicts(baseline, change);

      assert.deepEqual(
        [primary, ...others].map((entry) => [
          entry.verdict.name,
          entry.verdict.result === 'untested' ? undefined : entry.verdict.p,
          'holm' in entry ? entry.holm : undefined,
          entry.result,
        ]),
        expected,
      );
    }),
);

void test.each(
  [
    { movement: 'rises', higherIsBetter: true, against: 0, result: 'better' },
    { movement: 'falls', higherIsBetter: true, against: 0, result: 'worse' },
    { movement: 'rises', higherIsBetter: false, against: 0, result: 'worse' },
    { movement: 'falls', higherIsBetter: false, against: 0, result: 'better' },
    {
      movement: 'rises',
      higherIsBetter: true,
      against: 50,
      result: 'inconclusive',
    },
  ] as const,
  ({ movement, higherIsBetter, against, result }) =>
    test(`a score that ${movement}, better ${higherIsBetter ? 'higher' : 'lower'}, with a p of ${(2 * against) / 100}, is ${result}`, () => {
      const { baseline, change } = runs({ cost: movement });

      const verdicts = new PairedVerdicts({
        scores: [{ name: 'cost', higherIsBetter }],
        primary: 'cost',
        bootstrap: scripted(100, against),
      }).verdicts(baseline, change);

      assert.equal(verdicts.primary.result, result);
    }),
);

test('a score that no resample gives a whole is untested, and Holm corrects only the scores that have a p', () => {
  const { baseline, change } = runs({
    primary: 'rises',
    empty: 'empty',
    recall: 'rises',
  });

  const { others } = new PairedVerdicts({
    scores: higher('primary', 'empty', 'recall'),
    primary: 'primary',
    // recall's p is 0.04: alone in the family it stays 0.04 after Holm,
    // where a family of two would make it 0.08.
    bootstrap: scripted(100, 2, 0, 2),
  }).verdicts(baseline, change);

  assert.deepEqual(
    others.map((entry) => [
      entry.verdict.name,
      entry.result,
      'holm' in entry ? entry.holm : undefined,
    ]),
    [
      ['empty', 'untested', undefined],
      ['recall', 'better', 0.04],
    ],
  );
});

test('an untested primary score has the result untested', () => {
  const { baseline, change } = runs({ values_f1: 'empty', recall: 'rises' });

  const { primary } = new PairedVerdicts({
    scores: higher('values_f1', 'recall'),
    primary: 'values_f1',
    bootstrap: scripted(100, 0, 0),
  }).verdicts(baseline, change);

  assert.equal(primary.result, 'untested');
});

test('a primary score that is not one of the scores is a RangeError that names the scores', () => {
  const { baseline, change } = runs({ recall: 'rises', precision: 'rises' });
  const paired = new PairedVerdicts({
    scores: higher('recall', 'precision'),
    primary: 'values_f1',
    bootstrap: scripted(100, 0, 0),
  });

  assert.throws(() => paired.verdicts(baseline, change), {
    name: 'RangeError',
    message:
      'The primary score is one of the scores, and "values_f1" is not: recall, precision',
  });
});

// A bootstrap p is a share of resamples: 25 of 2000 against recall give
// p = 2 · 25 / 2000 = 0.025, which Holm doubles beside precision's p of 1 to
// 0.05 exactly, as `decide` decides it.
void test.each(
  [
    { against: 25, holm: 0.05, result: 'better' },
    { against: 26, holm: 0.052, result: 'inconclusive' },
  ] as const,
  ({ against, holm, result }) =>
    test(`a score whose Holm-adjusted p is ${holm} is ${result}`, () => {
      const { baseline, change } = runs({
        primary: 'rises',
        recall: 'rises',
        precision: 'rises',
      });

      const { others } = new PairedVerdicts({
        scores: higher('primary', 'recall', 'precision'),
        primary: 'primary',
        bootstrap: scripted(2000, 0, against, 1000),
      }).verdicts(baseline, change);

      assert.deepEqual(
        others.map((entry) => [
          entry.verdict.name,
          'holm' in entry ? entry.holm : undefined,
          entry.result,
        ]),
        [
          ['recall', holm, result],
          ['precision', 1, 'inconclusive'],
        ],
      );
    }),
);
