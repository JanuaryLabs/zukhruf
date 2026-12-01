import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Precision, Ratio, Recall, RunLog, ScorerSet } from '../../index.ts';
import {
  AllMatched,
  ByBestMatch,
  ByPosition,
  Case,
  ComparisonSpec,
  FieldDiff,
  FieldErrors,
  JsonSchema,
  JsonValue,
  PathMatches,
  TokenF1,
  TreeWalk,
  TypePrecision,
  ValueMatches,
  ValueVarsCase,
} from '../index.ts';

test('with nullIsMissing, PathMatches and ValueMatches read a null as no value on both sides, as the table of the README counts; without it a null is a value', () => {
  const scorer = (nullIsMissing: boolean) =>
    new ScorerSet(
      {
        'value recall': new Recall(new ValueMatches()),
        'value precision': new Precision(new ValueMatches()),
        'path recall': new Recall(new PathMatches()),
        'path precision': new Precision(new PathMatches()),
      },
      { comparer: new TreeWalk(new ComparisonSpec({ nullIsMissing })) },
    );
  // same value, another value, no actual value, no expected value, neither.
  const actual = { same: 1, other: 2, gone: null, extra: 3, none: null };
  const testCase = new ValueVarsCase().from({
    expected: { same: 1, other: 1, gone: 4, extra: null, none: null },
  });

  const ratios = (nullIsMissing: boolean) =>
    Object.fromEntries(scorer(nullIsMissing).score(actual, testCase).ratios);

  assert.deepEqual(ratios(true), {
    'value recall': new Ratio(1, 3),
    'value precision': new Ratio(1, 3),
    'path recall': new Ratio(2, 3),
    'path precision': new Ratio(2, 3),
  });
  assert.deepEqual(ratios(false), {
    'value recall': new Ratio(2, 5),
    'value precision': new Ratio(2, 5),
    'path recall': new Ratio(5, 5),
    'path precision': new Ratio(5, 5),
  });
});

test('with nullIsMissing, TokenF1 leaves out an expected null and reads an actual null as absentAs, and TypePrecision leaves out an actual null', () => {
  const schema = new JsonSchema(
    JsonValue.from({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
    }),
  );
  const scorer = (nullIsMissing: boolean) =>
    new ScorerSet(
      {
        tokens: new TokenF1({ whenNoWords: 1, absentAs: 'x' }),
        types: new TypePrecision(),
      },
      { comparer: new TreeWalk(new ComparisonSpec({ nullIsMissing })) },
    );
  const testCase = new ValueVarsCase({ schema }).from({
    expected: { a: 'x', b: null },
  });

  const missing = scorer(true).score({ a: null, b: 'y' }, testCase);
  const value = scorer(false).score({ a: null, b: 'y' }, testCase);

  assert.deepEqual(missing.ratios.get('tokens'), new Ratio(1, 1));
  assert.deepEqual(missing.ratios.get('types'), new Ratio(1, 1));
  assert.deepEqual(value.ratios.get('tokens'), new Ratio(0, 2));
  assert.deepEqual(value.ratios.get('types'), new Ratio(1, 2));
});

test('with nullIsMissing, AllMatched passes an expected null that the actual item does not have, as a support offer has no value; without it the null is a leaf that the actual item lacks', () => {
  const testCase = new ValueVarsCase().from({
    expected: { offers: [{ kind: 'support', value: null }] },
  });
  const actual = { offers: [{ kind: 'support' }] };

  const missing = new ScorerSet(
    { perfect: new AllMatched() },
    { comparer: new TreeWalk(new ComparisonSpec({ nullIsMissing: true })) },
  ).score(actual, testCase);
  const value = new ScorerSet(
    { perfect: new AllMatched() },
    { comparer: new TreeWalk() },
  ).score(actual, testCase);

  assert.deepEqual(
    [
      missing.passed,
      missing.reason,
      missing.checks.map((check) => check.passed),
    ],
    [true, 'each gate holds', [true]],
  );
  assert.deepEqual(
    [value.passed, value.reason],
    [false, 'perfect: $.offers[0].value: expected null, actual nothing'],
  );
});

test('with nullIsMissing, AllMatched passes an actual null where the expected key is absent, and fails an actual null where a value is expected', () => {
  const allMatched = new ScorerSet(
    { perfect: new AllMatched() },
    { comparer: new TreeWalk(new ComparisonSpec({ nullIsMissing: true })) },
  );
  const testCase = new ValueVarsCase().from({ expected: { a: 5 } });

  const extraNull = allMatched.score({ a: 5, b: null }, testCase);
  const nullForValue = allMatched.score({ a: null }, testCase);

  assert.deepEqual(
    [extraNull.passed, extraNull.reason],
    [true, 'each gate holds'],
  );
  assert.deepEqual(
    [nullForValue.passed, nullForValue.reason],
    [false, 'perfect: $.a: expected 5, actual nothing'],
  );
});

// A label writes a filler null where an offer of its kind has no such value: a
// support offer has no percent and no value. With the null rule, a null is no
// value on either side, so two nulls give a pair no weight, and a field that is
// null on one item and absent on the other is the same missing value. With null
// as a value, as SOB's evaluate.py reads None == None, two nulls agree.
void test.each(
  [
    {
      name: 'with nullIsMissing, an actual discount pairs with the discount label, not with the support label it shares only filler nulls with, and no leaf keeps a null side',
      nullIsMissing: true,
      pairedWith: '$.offers[1]',
      nullSides: 0,
      recall: new Ratio(1, 2),
      precision: new Ratio(1, 1),
    },
    {
      name: 'with null as a value, an actual discount pairs with the support label whose two nulls agree, and the null leaves count',
      nullIsMissing: false,
      pairedWith: '$.offers[0]',
      nullSides: 4,
      recall: new Ratio(2, 4),
      precision: new Ratio(2, 3),
    },
  ],
  ({ name, nullIsMissing, pairedWith, nullSides, recall, precision }) =>
    test(name, () => {
      const walk = new TreeWalk(
        new ComparisonSpec({
          arrays: { '$.offers': new ByBestMatch() },
          nullIsMissing,
        }),
      );
      const actual = {
        offers: [{ kind: 'discount', percent: null, value: null }],
      };
      const testCase = new ValueVarsCase().from({
        expected: {
          offers: [
            { kind: 'support', percent: null, value: null },
            { kind: 'discount' },
          ],
        },
      });

      const comparison = walk.compare(actual, testCase);
      const [offers] = comparison.arrays();
      const ratios = Object.fromEntries(
        new ScorerSet(
          {
            'value recall': new Recall(new ValueMatches()),
            'value precision': new Precision(new ValueMatches()),
          },
          { comparer: walk },
        ).score(actual, testCase).ratios,
      );

      assert.deepEqual(
        offers?.pairs.map((pair) => [
          `${pair.actual.path}`,
          `${pair.expected.path}`,
        ]),
        [['$.offers[0]', pairedWith]],
      );
      assert.equal(
        comparison
          .leaves()
          .flatMap((pair) => [pair.actual, pair.expected])
          .filter((leaf) => leaf?.value === null).length,
        nullSides,
      );
      assert.deepEqual(ratios, {
        'value recall': recall,
        'value precision': precision,
      });
    }),
);

// Under the null rule, a null item of an array is no item, as Stickler leaves
// an absent element out of a list: two null items count as two empty arrays.
// By position, a null keeps its slot, so the items after it keep their pairs,
// and the item beside a null on the other side has no pair.
void test.each(
  [
    {
      name: 'with nullIsMissing, two null items by best match are no items, as two empty arrays',
      nullIsMissing: true,
      alignment: new ByBestMatch(),
      actual: [null],
      expected: [null],
      counts: { expected: 0, actual: 0, paired: 0 },
      extra: [],
      missed: [],
    },
    {
      name: 'with null as a value, two null items by best match agree and pair',
      nullIsMissing: false,
      alignment: new ByBestMatch(),
      actual: [null],
      expected: [null],
      counts: { expected: 1, actual: 1, paired: 1 },
      extra: [],
      missed: [],
    },
    {
      name: 'with nullIsMissing, an expected null by position is no item and keeps its slot, so the actual item beside it is an extra item',
      nullIsMissing: true,
      alignment: new ByPosition(),
      actual: ['a', 'x', 'c'],
      expected: ['a', null, 'c'],
      counts: { expected: 2, actual: 3, paired: 2 },
      extra: ['$.xs[1]'],
      missed: [],
    },
    {
      name: 'with nullIsMissing, an actual null by position is no item and keeps its slot, so the expected item beside it is missed',
      nullIsMissing: true,
      alignment: new ByPosition(),
      actual: ['a', null, 'c'],
      expected: ['a', 'b', 'c'],
      counts: { expected: 3, actual: 2, paired: 2 },
      extra: [],
      missed: ['$.xs[1]'],
    },
    {
      name: 'with null as a value, an expected null by position is an item that pairs with the actual item in its slot',
      nullIsMissing: false,
      alignment: new ByPosition(),
      actual: ['a', 'x', 'c'],
      expected: ['a', null, 'c'],
      counts: { expected: 3, actual: 3, paired: 3 },
      extra: [],
      missed: [],
    },
    {
      name: 'with nullIsMissing, an actual array of nulls against a value that is no array has no items',
      nullIsMissing: true,
      alignment: new ByPosition(),
      actual: [null, null],
      expected: 'a',
      counts: { expected: 0, actual: 0, paired: 0 },
      extra: [],
      missed: [],
    },
  ],
  ({
    name,
    nullIsMissing,
    alignment,
    actual,
    expected,
    counts,
    extra,
    missed,
  }) =>
    test(name, () => {
      const walk = new TreeWalk(
        new ComparisonSpec({ arrays: { '$.xs': alignment }, nullIsMissing }),
      );

      const [xs] = walk
        .compare(
          { xs: actual },
          new ValueVarsCase().from({ expected: { xs: expected } }),
        )
        .arrays();

      assert.deepEqual(
        { expected: xs?.expected, actual: xs?.actual, paired: xs?.paired },
        counts,
      );
      assert.deepEqual(
        {
          extra: xs?.unpairedActual.map(({ path }) => `${path}`),
          missed: xs?.unpairedExpected.map(({ path }) => `${path}`),
        },
        { extra, missed },
      );
    }),
);

// The null rule is a fact of the comparison, so no scorer and no report block
// can read null otherwise than the alignment that paired the items.
test('a scorer and a report block take no null rule of their own', () => {
  const comparer = new TreeWalk();
  const log = new RunLog<unknown, Case>(
    {
      id: 'eval-1',
      label: 'model',
      requestModel: undefined,
      createdAt: new Date(0),
    },
    [],
  );

  // typecheck proves this test: an @ts-expect-error that has no error fails it.
  const built = [
    // @ts-expect-error The null rule is an option of ComparisonSpec only.
    new ValueMatches({ nullIsMissing: true }),
    // @ts-expect-error The null rule is an option of ComparisonSpec only.
    new PathMatches({ nullIsMissing: true }),
    // @ts-expect-error The null rule is an option of ComparisonSpec only.
    new AllMatched({ nullIsMissing: true }),
    // @ts-expect-error The null rule is an option of ComparisonSpec only.
    new TypePrecision({ nullIsMissing: true }),
    // @ts-expect-error The null rule is an option of ComparisonSpec only.
    new TokenF1({ whenNoWords: 1, absentAs: null, nullIsMissing: true }),
    () =>
      // @ts-expect-error The null rule is an option of ComparisonSpec only.
      new FieldErrors(log, { comparer, nullIsMissing: true }),
    () =>
      // @ts-expect-error The null rule is an option of ComparisonSpec only.
      new FieldDiff(log, { comparer, nullIsMissing: true, worst: 1 }),
  ];

  // The blocks refuse an empty log at run time; the claims are the type errors.
  assert.equal(built.length, 7);
});
