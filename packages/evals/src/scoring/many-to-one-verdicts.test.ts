import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { BcaInterval, Linear } from '@zukhruf/statistics';

import {
  type AdjustedVerdict,
  type ChangeVerdicts,
  type ClosedGate,
  Experiment,
  type IdentifiedExperiment,
  ManyToOneVerdicts,
  type OpenGate,
  PairedComparison,
  Ratio,
  simultaneousNotation,
} from '../index.ts';
import { higher } from '../testing/higher.ts';

// The parts of each score on tests a and b, as [part, whole] in the baseline
// and then the change. A bootstrap resample of [a, a] moves the score against
// the observed difference, and one of [a, b] gives it. A permutation resample
// that swaps no pair gives the observed difference, and one that swaps every
// pair gives its negative.
const movements = {
  // 0.25 → 0.75
  rises: { a: [1, 1, 0, 1], b: [0, 3, 3, 3] },
  // 0.75 → 0.25
  falls: { a: [0, 1, 1, 1], b: [3, 3, 0, 3] },
  // 0.5 → 0.5 on both tests, so every resample difference is 0 and p is 1.
  flat: { a: [1, 2, 1, 2], b: [1, 2, 1, 2] },
  // The baseline of rises, and no whole in the change, so no resample has a
  // value.
  vanishes: { a: [1, 1, 0, 0], b: [0, 3, 0, 0] },
  // The baseline of rises, and 0.25 → 1/31 in the change. The changes after
  // the first one share the baseline of the first, so a change that falls
  // beside one that rises drops.
  drops: { a: [1, 1, 1, 1], b: [0, 3, 0, 30] },
} as const;

// Tests a and b, and 9 tests of no whole that add nothing to a sum, so that
// 2^11 swap patterns are more than the resamples of every test here and the
// permutation test draws.
const tests = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'] as const;

type Movement = keyof typeof movements;
type Scores = Record<string, Movement>;

// The baseline and one experiment for each change, on the tests. Each change
// moves its scores from the baseline's parts of the first change.
const experiments = (first: Scores, ...rest: Scores[]) => {
  const experiment = (scores: Scores, offset: 0 | 2) => {
    const result = new Experiment();
    for (const testId of tests)
      result.add(
        testId,
        {
          ratios: new Map(
            Object.entries(scores).map(([name, movement]) => {
              if (testId !== 'a' && testId !== 'b')
                return [name, new Ratio(0, 0)];
              const parts = movements[movement][testId];
              return [
                name,
                new Ratio(parts[offset] ?? Number.NaN, parts[offset + 1] ?? 0),
              ];
            }),
          ),
        },
        1,
      );
    return result;
  };
  const change = (scores: Scores, at: number): IdentifiedExperiment => ({
    id: `change ${at + 1}`,
    experiment: experiment(scores, 2),
  });
  return {
    baseline: { id: 'baseline', experiment: experiment(first, 0) },
    changes: [
      change(first, 0),
      ...rest.map((scores, at) => change(scores, at + 1)),
    ] as const,
  };
};

// A paired comparison of `resamples` resamples for each verdict, in order:
// for the i-th verdict, the first extreme[i] bootstrap resamples draw
// [a, a, c, …, k] and the others [a, b, c, …, k], and the first extreme[i]
// permutation resamples swap no pair and the others swap every pair. Only
// the resamples that swap no pair are as extreme as the observed difference,
// so p is 2 · (extreme[i] + 1) / (resamples + 1), at most 1. The bootstrap
// asks for an index of 11 tests and the permutation test for a swap of 2; an
// untested verdict draws no swap. `drawn` counts the indices that the
// verdicts took.
const scripted = (resamples: number, ...extreme: number[]) => {
  const perVerdict = resamples * tests.length;
  let bootstrapped = 0;
  let swapped = 0;
  const counter = { drawn: 0 };
  const comparison = new PairedComparison({
    nResamples: resamples,
    stream: () => (n) => {
      counter.drawn += 1;
      if (n === tests.length) {
        const at = bootstrapped;
        bootstrapped += 1;
        if (at % perVerdict === 0) swapped = 0;
        const position = at % tests.length;
        if (position !== 1) return position;
        const resample = Math.floor(at / tests.length) % resamples;
        const count = extreme[Math.floor(at / perVerdict)] ?? Number.NaN;
        return resample < count ? 0 : 1;
      }
      const count =
        extreme[Math.floor((bootstrapped - 1) / perVerdict)] ?? Number.NaN;
      const resample = Math.floor(swapped / tests.length);
      swapped += 1;
      return resample < count ? 0 : 1;
    },
    interval: new BcaInterval({ alpha: 0.05, method: new Linear() }),
  });
  return { comparison, counter };
};

// Each change's primary result and adjusted p, and each secondary score's.
const summary = (verdicts: readonly ChangeVerdicts[]) =>
  verdicts.map((change) => ({
    gate: change.gate,
    primary: [
      change.primary.result,
      'adjusted' in change.primary ? change.primary.adjusted : undefined,
    ],
    secondaries: change.secondaries.map((secondary) =>
      'adjusted' in secondary
        ? [secondary.result, secondary.adjusted]
        : [secondary.result],
    ),
  }));

void test.each(
  [
    {
      movement: 'flat',
      result: 'inconclusive',
      gate: 'closed',
      secondary: ['inconclusive', 1],
    },
    {
      movement: 'falls',
      result: 'worse',
      gate: 'closed',
      secondary: ['inconclusive', 1],
    },
    {
      movement: 'rises',
      result: 'better',
      gate: 'open',
      secondary: ['better', 0.02],
    },
  ] as const,
  ({ movement, result, gate, secondary }) =>
    test(`a primary score that is ${result} leaves the gate ${gate}, and its secondary score that rises reads ${secondary[0]} with an adjusted p of ${secondary[1]}`, () => {
      const { baseline, changes } = experiments({
        primary: movement,
        secondary: 'rises',
      });

      const verdicts = new ManyToOneVerdicts({
        primary: higher('primary'),
        secondaries: [higher('secondary')],
        comparison: scripted(99, 0, 0).comparison,
      }).verdicts({ baseline, changes });

      assert.deepEqual(
        summary(verdicts).map(
          ({ gate: opened, primary: [primary], secondaries }) => ({
            gate: opened,
            primary,
            secondaries,
          }),
        ),
        [{ gate, primary: result, secondaries: [secondary] }],
      );
    }),
);

test('a change that is worse on its primary score, on 200 noisy tests, gets no claim on its secondary scores that rise beyond chance (repro-7746)', () => {
  const generator = defaultRng(7);
  const noise = () => generator.random(1)[0] ?? Number.NaN;
  const baseline = new Experiment();
  const change = new Experiment();
  for (let at = 0; at < 200; at += 1) {
    const primary = noise();
    const secondary = noise() * 0.5;
    const ratios = (entries: Record<string, number>) => ({
      ratios: new Map(
        Object.entries(entries).map(([name, value]) => [
          name,
          new Ratio(value, 1),
        ]),
      ),
    });
    baseline.add(`q${at}`, ratios({ primary, secondary, other: secondary }), 1);
    change.add(
      `q${at}`,
      ratios({
        primary: primary * 0.5,
        secondary: secondary + 0.3,
        other: secondary + 0.2,
      }),
      1,
    );
  }
  const draws = defaultRng(42);

  const [verdicts] = new ManyToOneVerdicts({
    primary: higher('primary'),
    secondaries: [higher('secondary'), higher('other')],
    comparison: new PairedComparison({
      nResamples: 2000,
      stream: () => (n) => draws.integers(0, n, 1)[0] ?? Number.NaN,
      interval: new BcaInterval({ alpha: 0.05, method: new Linear() }),
    }),
  }).verdicts({
    baseline: { id: 'baseline', experiment: baseline },
    changes: [{ id: 'halved', experiment: change }],
  });

  // The raw verdict of each secondary score is better; the family's is not.
  assert.deepEqual(
    {
      gate: verdicts.gate,
      primary: verdicts.primary.result,
      secondaries: verdicts.secondaries.map((entry) => [
        entry.verdict.name,
        entry.verdict.result,
        entry.result,
        'adjusted' in entry ? entry.adjusted : undefined,
      ]),
    },
    {
      gate: 'closed',
      primary: 'worse',
      secondaries: [
        ['secondary', 'better', 'inconclusive', 1],
        ['other', 'better', 'inconclusive', 1],
      ],
    },
  );
});

// The p of each score is 2 · (extreme + 1) / 2000; a primary score that falls
// is observed worse. The family is Holm's on the primary scores: the worse
// primary score's weight goes to the other primary scores, none to its own
// secondary scores (rule (c), ADR 0013).
void test.each(
  [
    {
      name: 'two changes, p 0.01 worse and 0.04: change 2 is better at 0.04, as Holm',
      changes: [{ primary: 'drops' }, { primary: 'rises' }],
      secondaries: [],
      extreme: [9, 39],
      expected: [
        { gate: 'closed', primary: ['worse', 0.02], secondaries: [] },
        { gate: 'open', primary: ['better', 0.04], secondaries: [] },
      ],
    },
    {
      name: 'three changes, p 0.001 worse, 0.02 and 0.024: both others are better at 0.04, as Holm',
      changes: [
        { primary: 'drops' },
        { primary: 'rises' },
        { primary: 'rises' },
      ],
      secondaries: [],
      extreme: [0, 19, 23],
      expected: [
        { gate: 'closed', primary: ['worse', 0.003], secondaries: [] },
        { gate: 'open', primary: ['better', 0.04], secondaries: [] },
        { gate: 'open', primary: ['better', 0.04], secondaries: [] },
      ],
    },
    {
      name: "two changes with two secondary scores each: the worse change's secondary scores of p 0.002 and 0.003 stay at 1, and change 2 is better on all three scores at 0.04",
      changes: [
        { primary: 'drops', one: 'rises', two: 'rises' },
        { primary: 'rises', one: 'rises', two: 'rises' },
      ],
      secondaries: ['one', 'two'],
      extreme: [0, 1, 2, 39, 9, 9],
      expected: [
        {
          gate: 'closed',
          primary: ['worse', 0.002],
          secondaries: [
            ['inconclusive', 1],
            ['inconclusive', 1],
          ],
        },
        {
          gate: 'open',
          primary: ['better', 0.04],
          secondaries: [
            ['better', 0.04],
            ['better', 0.04],
          ],
        },
      ],
    },
  ] as const,
  ({ name, changes: scores, secondaries, extreme, expected }) =>
    test(`a primary score that is worse hands its weight to the other primary scores and none to its own secondary scores: ${name}`, () => {
      const [first, ...rest] = scores;
      const { baseline, changes } = experiments(first, ...rest);

      const verdicts = new ManyToOneVerdicts({
        primary: higher('primary'),
        secondaries: secondaries.map(higher),
        comparison: scripted(1999, ...extreme).comparison,
      }).verdicts({ baseline, changes });

      assert.deepEqual(summary(verdicts), expected);
    }),
);

// Each change's primary score, then its secondary scores, as [p, observed]:
// 1 for a score that rises and -1 for one that falls. The expected adjusted
// p-values are the ones of an independent implementation of the sweep of
// Bretz et al. (2009, 2011) on the whole graph of ADR 0013 with rule (c)
// (the review of #7746, 2026-12-10), copied to the last bit; those of the
// family at a p of 0.05 are graphicalMCP 0.3.1's graph_test_shortcut, with
// its rejected decisions.
void test.each(
  [
    {
      name: 'one change, its primary score inconclusive at 0.2, its secondary scores at 0.001',
      cells: [
        [
          [0.2, 1],
          [0.001, 1],
          [0.001, 1],
        ],
      ],
      expected: [
        {
          gate: 'closed',
          primary: ['inconclusive', 0.2],
          secondaries: [
            ['inconclusive', 0.2],
            ['inconclusive', 0.2],
          ],
        },
      ],
    },
    {
      name: 'two changes, both primary scores inconclusive, their secondary scores at 0.01',
      cells: [
        [
          [0.2, 1],
          [0.01, 1],
        ],
        [
          [0.3, 1],
          [0.01, 1],
        ],
      ],
      expected: [
        {
          gate: 'closed',
          primary: ['inconclusive', 0.4],
          secondaries: [['inconclusive', 0.4]],
        },
        {
          gate: 'closed',
          primary: ['inconclusive', 0.4],
          secondaries: [['inconclusive', 0.4]],
        },
      ],
    },
    {
      name: 'two changes, the first primary score inconclusive and the second better',
      cells: [
        [
          [0.2, 1],
          [0.01, 1],
        ],
        [
          [0.02, 1],
          [0.01, 1],
        ],
      ],
      expected: [
        {
          gate: 'closed',
          primary: ['inconclusive', 0.2],
          secondaries: [['inconclusive', 0.2]],
        },
        {
          gate: 'open',
          primary: ['better', 0.04],
          secondaries: [['better', 0.04]],
        },
      ],
    },
    {
      name: 'three changes, two primary scores inconclusive with secondary scores at 0.001',
      cells: [
        [
          [0.01, 1],
          [0.01, 1],
          [0.01, 1],
        ],
        [
          [0.3, 1],
          [0.001, 1],
          [0.001, 1],
        ],
        [
          [0.4, 1],
          [0.001, 1],
          [0.001, 1],
        ],
      ],
      expected: [
        {
          gate: 'open',
          primary: ['better', 0.030000000000000002],
          secondaries: [
            ['inconclusive', 0.060000000000000005],
            ['inconclusive', 0.060000000000000005],
          ],
        },
        {
          gate: 'closed',
          primary: ['inconclusive', 0.6],
          secondaries: [
            ['inconclusive', 0.6],
            ['inconclusive', 0.6],
          ],
        },
        {
          gate: 'closed',
          primary: ['inconclusive', 0.6],
          secondaries: [
            ['inconclusive', 0.6],
            ['inconclusive', 0.6],
          ],
        },
      ],
    },
    {
      name: 'two changes, the first primary score observed worse but inconclusive',
      cells: [
        [
          [0.3, -1],
          [0.001, 1],
        ],
        [
          [0.01, 1],
          [0.02, 1],
        ],
      ],
      expected: [
        {
          gate: 'closed',
          primary: ['inconclusive', 0.3],
          secondaries: [['inconclusive', 1]],
        },
        {
          gate: 'open',
          primary: ['better', 0.02],
          secondaries: [['better', 0.04]],
        },
      ],
    },
    {
      name: 'four changes with three secondary scores each, one inconclusive and one worse',
      cells: [
        [
          [0.001, 1],
          [0.002, 1],
          [0.003, 1],
          [0.01, 1],
        ],
        [
          [0.01, 1],
          [0.02, 1],
          [0.6, 1],
          [0.001, 1],
        ],
        [
          [0.2, 1],
          [0.001, 1],
          [0.001, 1],
          [0.001, 1],
        ],
        [
          [0.004, -1],
          [0.001, 1],
          [0.001, 1],
          [0.001, 1],
        ],
      ],
      expected: [
        {
          gate: 'open',
          primary: ['better', 0.004],
          secondaries: [
            ['better', 0.018000000000000002],
            ['better', 0.018000000000000002],
            ['better', 0.030000000000000002],
          ],
        },
        {
          gate: 'open',
          primary: ['better', 0.030000000000000002],
          secondaries: [
            ['inconclusive', 0.080000016954239],
            ['inconclusive', 0.6000000000127923],
            ['better', 0.030000000000000002],
          ],
        },
        {
          gate: 'closed',
          primary: ['inconclusive', 0.3999998304581068],
          secondaries: [
            ['inconclusive', 0.3999998304581068],
            ['inconclusive', 0.3999998304581068],
            ['inconclusive', 0.3999998304581068],
          ],
        },
        {
          gate: 'closed',
          primary: ['worse', 0.016],
          secondaries: [
            ['inconclusive', 1],
            ['inconclusive', 1],
            ['inconclusive', 1],
          ],
        },
      ],
    },
    {
      name: 'two changes with three secondary scores each, the second primary score at a p of 0.05: change 1 passes and its 1/3 edges carry weight back to a hair below 1, and the graph still rejects it, as graphicalMCP 0.3.1 does',
      cells: [
        [
          [0.01, 1],
          [0.001, 1],
          [0.001, 1],
          [0.001, 1],
        ],
        [
          [0.05, 1],
          [0.5, 1],
          [0.5, 1],
          [0.5, 1],
        ],
      ],
      expected: [
        {
          gate: 'open',
          primary: ['better', 0.02],
          secondaries: [
            ['better', 0.02],
            ['better', 0.02],
            ['better', 0.02],
          ],
        },
        {
          gate: 'open',
          primary: ['better', 0.05000000000048254],
          secondaries: [
            ['inconclusive', 1],
            ['inconclusive', 1],
            ['inconclusive', 1],
          ],
        },
      ],
    },
  ],
  ({ name, cells, expected }) =>
    test(`every tested score gets the adjusted p of the standard sweep: ${name}`, () => {
      const names = ['primary', 's1', 's2', 's3'];
      const scores = cells.map((change): Scores =>
        Object.fromEntries(
          change.map(([, observed = 1], at) => [
            names[at] ?? '',
            observed > 0 ? 'rises' : 'drops',
          ]),
        ),
      );
      const [first = {}, ...rest] = scores;
      const { baseline, changes } = experiments(first, ...rest);

      const verdicts = new ManyToOneVerdicts({
        primary: higher('primary'),
        secondaries: names.slice(1, cells[0]?.length).map(higher),
        comparison: scripted(
          1999,
          ...cells.flat().map(([p = 1]) => Math.round(p * 1000) - 1),
        ).comparison,
      }).verdicts({ baseline, changes });

      assert.deepEqual(summary(verdicts), expected);
    }),
);

// Holm gives 0.06 and 0.03; the graph computes p / (1/3) and gives other
// last bits, never another decision (ADR 0013, point 12).
void test.each(
  [
    {
      extreme: [1, 2, 3],
      expected: [
        ['inconclusive', 0.060000000000000005],
        ['inconclusive', 0.060000000000000005],
        ['inconclusive', 0.060000000000000005],
      ],
    },
    {
      extreme: [0, 2, 3],
      expected: [
        ['better', 0.030000000000000002],
        ['inconclusive', 0.06],
        ['inconclusive', 0.06],
      ],
    },
    {
      extreme: [0, 1, 3],
      expected: [
        ['better', 0.030000000000000002],
        ['better', 0.04],
        ['better', 0.04],
      ],
    },
  ],
  ({ extreme, expected }) =>
    test(`three changes with raw p ${extreme.map((count) => (count + 1) / 100).join(', ')} are corrected as one family, with the decisions of Holm: ${expected.map(([result]) => result).join(', ')}`, () => {
      const { baseline, changes } = experiments(
        { primary: 'rises' },
        { primary: 'rises' },
        { primary: 'rises' },
      );
      const raw = scripted(199, ...extreme).comparison;
      const alone = changes.map((change) =>
        raw.verdict(baseline, change, 'primary', {
          higherIsBetter: true,
        }),
      );

      const verdicts = new ManyToOneVerdicts({
        primary: higher('primary'),
        secondaries: [],
        comparison: scripted(199, ...extreme).comparison,
      }).verdicts({ baseline, changes });

      assert.deepEqual(
        verdicts.map(({ change, family, primary }) => [
          change,
          family,
          primary.verdict,
          primary.result,
          'adjusted' in primary ? primary.adjusted : undefined,
        ]),
        expected.map(([result, adjusted], at) => [
          `change ${at + 1}`,
          3,
          alone[at],
          result,
          adjusted,
        ]),
      );
    }),
);

void test.each(
  [
    {
      name: 'change 1 passes on its primary and its secondary score, so change 2 holds the whole 0.05',
      extreme: [0, 1, 3, 2],
      expected: [
        {
          gate: 'open',
          primary: ['better', 0.02],
          secondaries: [['better', 0.04]],
        },
        {
          gate: 'open',
          primary: ['better', 0.04],
          secondaries: [['better', 0.04]],
        },
      ],
    },
    {
      name: "change 1's secondary score does not pass at 0.06, so change 2 gets the whole weight only beyond it, and its adjusted p-values are the running maximum 0.06",
      extreme: [0, 2, 3, 1],
      expected: [
        {
          gate: 'open',
          primary: ['better', 0.02],
          secondaries: [['inconclusive', 0.06]],
        },
        {
          gate: 'closed',
          primary: ['inconclusive', 0.06],
          secondaries: [['inconclusive', 0.06]],
        },
      ],
    },
  ],
  ({ name, extreme, expected }) =>
    test(`the graph passes a change's weight on to the other primary scores only when it passes on all its scores: ${name}`, () => {
      const { baseline, changes } = experiments(
        { primary: 'rises', secondary: 'rises' },
        { primary: 'rises', secondary: 'rises' },
      );

      const verdicts = new ManyToOneVerdicts({
        primary: higher('primary'),
        secondaries: [higher('secondary')],
        comparison: scripted(199, ...extreme).comparison,
      }).verdicts({ baseline, changes });

      assert.deepEqual(summary(verdicts), expected);
    }),
);

test("two secondary scores in each change: the scores are drawn change by change, and the ε edge hands change 1's weight to change 2 only after both of its secondary scores pass", () => {
  const scores = { primary: 'rises', one: 'rises', two: 'rises' } as const;
  const { baseline, changes } = experiments(scores, scores);
  const { comparison, counter } = scripted(199, 0, 0, 1, 19, 0, 0);

  const verdicts = new ManyToOneVerdicts({
    primary: higher('primary'),
    secondaries: [higher('one'), higher('two')],
    comparison,
  }).verdicts({ baseline, changes });

  assert.deepEqual(
    { verdicts: summary(verdicts), drawn: counter.drawn },
    {
      verdicts: [
        {
          gate: 'open',
          primary: ['better', 0.02],
          secondaries: [
            ['better', 0.04],
            ['better', 0.04],
          ],
        },
        {
          gate: 'closed',
          primary: ['inconclusive', 0.2],
          secondaries: [
            ['inconclusive', 0.2],
            ['inconclusive', 0.2],
          ],
        },
      ],
      // Six verdicts of 199 resamples, each with 11 indices of the bootstrap
      // and 11 swaps of the permutation test.
      drawn: 6 * 199 * 11 * 2,
    },
  );
});

test('a change whose primary score is untested leaves the family, its gate is closed, and its secondary scores get no weight', () => {
  const { baseline, changes } = experiments(
    { primary: 'vanishes', secondary: 'rises' },
    { primary: 'rises', secondary: 'rises' },
  );

  const verdicts = new ManyToOneVerdicts({
    primary: higher('primary'),
    secondaries: [higher('secondary')],
    comparison: scripted(199, 0, 0, 3, 0).comparison,
  }).verdicts({ baseline, changes });

  assert.deepEqual(
    {
      family: verdicts.map(({ family }) => family),
      verdicts: summary(verdicts),
    },
    {
      family: [1, 1],
      verdicts: [
        {
          gate: 'closed',
          primary: ['untested', undefined],
          secondaries: [['inconclusive', 1]],
        },
        {
          gate: 'open',
          primary: ['better', 0.04],
          secondaries: [['better', 0.04]],
        },
      ],
    },
  );
});

void test.each(
  [
    {
      name: "a change with the baseline's id",
      ids: ['baseline', 'unicode61'],
      id: 'baseline',
    },
    {
      name: 'two changes with one id',
      ids: ['porter', 'porter'],
      id: 'porter',
    },
  ],
  ({ name, ids, id }) =>
    test(`${name} is a RangeError that names the id`, () => {
      const {
        baseline,
        changes: [{ experiment }],
      } = experiments({ primary: 'rises' });
      const [first = '', second = ''] = ids;
      const verdicts = new ManyToOneVerdicts({
        primary: higher('primary'),
        secondaries: [],
        comparison: scripted(199, 0, 0).comparison,
      });

      assert.throws(
        () =>
          verdicts.verdicts({
            baseline,
            changes: [
              { id: first, experiment },
              { id: second, experiment },
            ],
          }),
        {
          name: 'RangeError',
          message: `Two experiments have the id "${id}": each experiment of a comparison has its own id`,
        },
      );
    }),
);

// One change is the two-experiment comparison: the primary score at 0.05, then
// Holm on the secondary scores at 0.05, only when the primary score is better.
void test.each(
  [
    {
      name: 'a p of 0.04 among two secondary scores is 0.08 after Holm, so it is not beyond chance',
      extreme: [3, 3, 19],
      expected: [
        ['primary', 0.04, 0.04, 'better'],
        ['recall', 0.04, 0.08, 'inconclusive'],
        ['precision', 0.2, 0.2, 'inconclusive'],
      ],
    },
    {
      name: 'a p of 0.02 among two secondary scores is 0.04 after Holm, so it stays beyond chance',
      extreme: [3, 1, 19],
      expected: [
        ['primary', 0.04, 0.04, 'better'],
        ['recall', 0.02, 0.04, 'better'],
        ['precision', 0.2, 0.2, 'inconclusive'],
      ],
    },
    {
      name: "a secondary score's adjusted p is never below its primary score's",
      extreme: [3, 0, 19],
      expected: [
        ['primary', 0.04, 0.04, 'better'],
        ['recall', 0.01, 0.04, 'better'],
        ['precision', 0.2, 0.2, 'inconclusive'],
      ],
    },
  ],
  ({ name, extreme, expected }) =>
    test(`one change tests its primary score at 0.05 and its secondary scores with Holm: ${name}`, () => {
      const { baseline, changes } = experiments({
        primary: 'rises',
        recall: 'rises',
        precision: 'rises',
      });

      const [verdicts] = new ManyToOneVerdicts({
        primary: higher('primary'),
        secondaries: [higher('recall'), higher('precision')],
        comparison: scripted(199, ...extreme).comparison,
      }).verdicts({ baseline, changes });

      assert.deepEqual(
        [verdicts.primary, ...verdicts.secondaries].map((entry) =>
          'adjusted' in entry
            ? [
                entry.verdict.name,
                entry.verdict.p,
                entry.adjusted,
                entry.result,
              ]
            : [],
        ),
        expected,
      );
    }),
);

void test.each(
  [
    { movement: 'rises', higherIsBetter: true, extreme: 0, result: 'better' },
    { movement: 'falls', higherIsBetter: true, extreme: 0, result: 'worse' },
    { movement: 'rises', higherIsBetter: false, extreme: 0, result: 'worse' },
    { movement: 'falls', higherIsBetter: false, extreme: 0, result: 'better' },
    {
      movement: 'rises',
      higherIsBetter: true,
      extreme: 49,
      result: 'inconclusive',
    },
  ] as const,
  ({ movement, higherIsBetter, extreme, result }) =>
    test(`a primary score that ${movement}, better ${higherIsBetter ? 'higher' : 'lower'}, with a p of ${Math.min(1, (extreme + 1) / 50)}, is ${result}`, () => {
      const { baseline, changes } = experiments({ cost: movement });

      const [verdicts] = new ManyToOneVerdicts({
        primary: { name: 'cost', higherIsBetter },
        secondaries: [],
        comparison: scripted(99, extreme).comparison,
      }).verdicts({ baseline, changes });

      assert.equal(verdicts.primary.result, result);
    }),
);

test('a secondary score that no resample gives a whole is untested, and leaves the Holm family of its change', () => {
  const { baseline, changes } = experiments({
    primary: 'rises',
    empty: 'vanishes',
    recall: 'rises',
  });

  const [verdicts] = new ManyToOneVerdicts({
    primary: higher('primary'),
    secondaries: [higher('empty'), higher('recall')],
    // recall's p is 0.04: alone in the family it stays 0.04, where a family
    // of two would make it 0.08.
    comparison: scripted(99, 0, 0, 1).comparison,
  }).verdicts({ baseline, changes });

  assert.deepEqual(
    verdicts.secondaries.map((entry) => [
      entry.result,
      'adjusted' in entry ? entry.adjusted : undefined,
    ]),
    [
      ['untested', undefined],
      ['better', 0.04],
    ],
  );
});

// A drawn permutation p counts the experiments themselves as one resample: 24
// of 1999 resamples as extreme as recall's observed difference give p = 2 · 25
// / 2000 = 0.025, which Holm doubles beside precision's p of 1 to 0.05 exactly,
// as `decide` decides it.
void test.each(
  [
    { extreme: 24, adjusted: 0.05, result: 'better' },
    { extreme: 25, adjusted: 0.052, result: 'inconclusive' },
  ] as const,
  ({ extreme, adjusted, result }) =>
    test(`a secondary score whose adjusted p is ${adjusted} is ${result}`, () => {
      const { baseline, changes } = experiments({
        primary: 'rises',
        recall: 'rises',
        precision: 'rises',
      });

      const [verdicts] = new ManyToOneVerdicts({
        primary: higher('primary'),
        secondaries: [higher('recall'), higher('precision')],
        comparison: scripted(1999, 0, extreme, 999).comparison,
      }).verdicts({ baseline, changes });

      assert.deepEqual(
        verdicts.secondaries.map((entry) => [
          'adjusted' in entry ? entry.adjusted : undefined,
          entry.result,
        ]),
        [
          [adjusted, result],
          [1, 'inconclusive'],
        ],
      );
    }),
);

test('the types refuse an open gate that is not better, a closed gate with a better secondary score, no change, and a result with the interval of another result', () => {
  const { baseline, changes } = experiments({
    primary: 'rises',
    secondary: 'rises',
  });
  const many = new ManyToOneVerdicts({
    primary: higher('primary'),
    secondaries: [higher('secondary')],
    comparison: scripted(99, 0, 0).comparison,
  });

  const [open] = many.verdicts({ baseline, changes });

  assert.ok(open.gate === 'open');
  // Never called: the typecheck of the project reads these lines.
  const illegal = () => {
    const inconclusive = {
      ...open.primary,
      result: 'inconclusive' as const,
      simultaneous: { bounds: 'none' as const },
    };
    const bounded: AdjustedVerdict<'better'> = {
      ...open.primary,
      // @ts-expect-error A better score has a half-line from 0, not two bounds.
      simultaneous: { bounds: 'both', alpha: 0.05, low: 0.1, high: 0.2 },
    };
    const halfLine: AdjustedVerdict<'inconclusive'> = {
      ...inconclusive,
      // @ts-expect-error An inconclusive score has no half-line from 0.
      simultaneous: { bounds: 'low', low: 0 },
    };
    // @ts-expect-error An open gate's primary score is better.
    const notBetter: OpenGate = { ...open, primary: inconclusive };
    // @ts-expect-error A closed gate holds no secondary score that is better.
    const tested: ClosedGate = {
      ...open,
      gate: 'closed',
      primary: inconclusive,
    };
    // @ts-expect-error A comparison has one change at least.
    const none = many.verdicts({ baseline, changes: [] });
    return [bounded, halfLine, notBetter, tested, none];
  };
  assert.equal(typeof illegal, 'function');
});

// A paired comparison of 81 resamples for each verdict whose bootstrap and
// permutation test are scripted apart, in the order of the verdicts: the
// first bootstrap[i] resamples of the i-th verdict draw [a, a, c, …, k] and
// the others [a, b, c, …, k], and its first permutation[i] resamples swap no
// pair and the others swap every pair, so p is 2 · (permutation[i] + 1) / 82.
// For a score that rises, [a, a] gives −1 and [a, b] gives +0.5. With 81
// resamples the linear quantile 0.025 reads the sorted index 2 and 0.0125
// reads index 1, so the cut at alpha 0.025 reads a resample that the cut at
// 0.05 does not.
const apart = (
  ...verdicts: readonly { bootstrap: number; permutation: number }[]
) => {
  let drawn = 0;
  return new PairedComparison({
    nResamples: 81,
    stream: () => {
      const { bootstrap = 0, permutation = 0 } = verdicts[drawn] ?? {};
      drawn += 1;
      let indices = 0;
      let swaps = 0;
      return (n) => {
        if (n === tests.length) {
          const position = indices % tests.length;
          const resample = Math.floor(indices / tests.length);
          indices += 1;
          if (position !== 1) return position;
          return resample < bootstrap ? 0 : 1;
        }
        const resample = Math.floor(swaps / tests.length);
        swaps += 1;
        return resample < permutation ? 0 : 1;
      };
    },
    interval: new BcaInterval({ alpha: 0.05, method: new Linear() }),
  });
};

test('one change and one score: its local level is 0.05, so its simultaneous interval is its marginal 95% interval', () => {
  const { baseline, changes } = experiments({ primary: 'rises' });

  const [{ primary }] = new ManyToOneVerdicts({
    primary: higher('primary'),
    secondaries: [],
    comparison: apart({ bootstrap: 10, permutation: 40 }),
  }).verdicts({ baseline, changes });

  assert.ok('adjusted' in primary);
  const { low, high } = primary.verdict.difference;
  assert.deepEqual(
    { result: primary.result, simultaneous: primary.simultaneous },
    {
      result: 'inconclusive',
      simultaneous: { bounds: 'both', alpha: 0.05, low, high },
    },
  );
  assert.deepEqual([low, high], [-1, 0.5]);
});

// A score that rises has change − baseline +0.5, one that falls −0.5. Its
// result reads the sign in the direction of the score; its half-line reads
// the sign of change − baseline alone.
void test.each(
  [
    {
      movement: 'rises',
      higherIsBetter: true,
      result: 'better',
      bounds: { bounds: 'low', low: 0 },
    },
    {
      movement: 'rises',
      higherIsBetter: false,
      result: 'worse',
      bounds: { bounds: 'low', low: 0 },
    },
    {
      movement: 'falls',
      higherIsBetter: true,
      result: 'worse',
      bounds: { bounds: 'high', high: 0 },
    },
    {
      movement: 'falls',
      higherIsBetter: false,
      result: 'better',
      bounds: { bounds: 'high', high: 0 },
    },
  ] as const,
  ({ movement, higherIsBetter, result, bounds }) =>
    test(`a rejected score that ${movement}, ${higherIsBetter ? 'higher' : 'lower'} better, reads ${result} with the half-line ${bounds.bounds === 'low' ? '[0, ∞)' : '(−∞, 0]'}, as gMCP's interval function gives it also when every score is rejected, and its marginal interval stays as drawn`, () => {
      const { baseline, changes } = experiments({ primary: movement });

      const [{ primary }] = new ManyToOneVerdicts({
        primary: { name: 'primary', higherIsBetter },
        secondaries: [],
        comparison: apart({ bootstrap: 10, permutation: 0 }),
      }).verdicts({ baseline, changes });

      // p is 2 / 82, rejected, and the only score: every score is rejected.
      assert.ok('adjusted' in primary);
      assert.deepEqual(
        {
          result: primary.result,
          marginal: [
            primary.verdict.difference.low,
            primary.verdict.difference.high,
          ],
          simultaneous: primary.simultaneous,
        },
        {
          result,
          // [a, a] gives −1 for a score that rises and +1 for one that falls.
          marginal: movement === 'rises' ? [-1, 0.5] : [-0.5, 1],
          simultaneous: bounds,
        },
      );
    }),
);

test('a score that falls, lower better, is rejected as better, and simultaneousNotation writes its half-line (−∞, 0], on the side of change − baseline', () => {
  const { baseline, changes } = experiments({ primary: 'falls' });

  const [{ primary }] = new ManyToOneVerdicts({
    primary: { name: 'primary', higherIsBetter: false },
    secondaries: [],
    comparison: apart({ bootstrap: 10, permutation: 0 }),
  }).verdicts({ baseline, changes });

  assert.ok('adjusted' in primary);
  assert.deepEqual(
    {
      result: primary.result,
      notation: simultaneousNotation(primary.simultaneous),
    },
    { result: 'better', notation: '(−∞, 0]' },
  );
});

test('two changes that are not rejected each hold half of 0.05 at the end, so their simultaneous interval is cut at 0.025 and is wider than the marginal one', () => {
  const { baseline, changes } = experiments(
    { primary: 'rises' },
    { primary: 'rises' },
  );

  const verdicts = new ManyToOneVerdicts({
    primary: higher('primary'),
    secondaries: [],
    // 5 of the 81 bootstrap resamples are [a, a], which give −1: the BCa
    // levels of the marginal interval leave them out, and those of the cut at
    // 0.025 take them in.
    comparison: apart(
      { bootstrap: 5, permutation: 40 },
      { bootstrap: 5, permutation: 40 },
    ),
  }).verdicts({ baseline, changes });

  assert.deepEqual(
    verdicts.map(({ primary }) =>
      'adjusted' in primary
        ? {
            result: primary.result,
            marginal: [
              primary.verdict.difference.low,
              primary.verdict.difference.high,
            ],
            simultaneous: primary.simultaneous,
          }
        : undefined,
    ),
    Array.from({ length: 2 }, () => ({
      result: 'inconclusive',
      marginal: [0.5, 0.5],
      simultaneous: { bounds: 'both', alpha: 0.025, low: -1, high: 0.5 },
    })),
  );
});

test('a rejected score that leaves the graph before the others has local level 0: its simultaneous interval is bounded at 0 only, and the score that gets its weight is cut at 0.05', () => {
  const { baseline, changes } = experiments(
    { primary: 'falls' },
    { primary: 'falls' },
  );

  const verdicts = new ManyToOneVerdicts({
    primary: higher('primary'),
    secondaries: [],
    comparison: apart(
      { bootstrap: 0, permutation: 0 },
      { bootstrap: 10, permutation: 40 },
    ),
  }).verdicts({ baseline, changes });

  assert.deepEqual(
    verdicts.map(({ primary }) => [
      primary.result,
      'adjusted' in primary ? primary.simultaneous : undefined,
    ]),
    [
      ['worse', { bounds: 'high', high: 0 }],
      // A score that falls draws +1 from [a, a] and −0.5 from [a, b].
      ['inconclusive', { bounds: 'both', alpha: 0.05, low: -0.5, high: 1 }],
    ],
  );
});

test('a secondary score behind a closed gate never gets weight: its simultaneous interval has no bound', () => {
  const { baseline, changes } = experiments({
    primary: 'flat',
    secondary: 'rises',
  });

  const [verdicts] = new ManyToOneVerdicts({
    primary: higher('primary'),
    secondaries: [higher('secondary')],
    comparison: apart(
      { bootstrap: 0, permutation: 0 },
      { bootstrap: 0, permutation: 0 },
    ),
  }).verdicts({ baseline, changes });

  assert.deepEqual(
    {
      gate: verdicts.gate,
      primary:
        'adjusted' in verdicts.primary
          ? verdicts.primary.simultaneous
          : undefined,
      secondaries: verdicts.secondaries.map((entry) =>
        'adjusted' in entry ? [entry.result, entry.simultaneous] : undefined,
      ),
    },
    {
      gate: 'closed',
      primary: { bounds: 'both', alpha: 0.05, low: 0, high: 0 },
      secondaries: [['inconclusive', { bounds: 'none' }]],
    },
  );
});
