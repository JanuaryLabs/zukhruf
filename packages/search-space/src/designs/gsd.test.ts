import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { gsd } from './gsd.ts';

const fullFactorial = (levels: readonly number[]): number[][] =>
  levels.reduce<number[][]>(
    (rows, count) =>
      rows.flatMap((row) =>
        Array.from({ length: count }, (_, level) => [...row, level]),
      ),
    [[]],
  );

const key = (row: readonly number[]) => row.join(',');

void test('gsd([3, 4, 6], 4) matches the pyDOE3 docstring and test_gsd1', () => {
  const designs = gsd([3, 4, 6], 4);

  assert.deepEqual(designs, [
    [
      [0, 0, 0],
      [0, 0, 4],
      [0, 1, 1],
      [0, 1, 5],
      [0, 2, 2],
      [0, 3, 3],
      [1, 0, 1],
      [1, 0, 5],
      [1, 1, 2],
      [1, 2, 3],
      [1, 3, 0],
      [1, 3, 4],
      [2, 0, 2],
      [2, 1, 3],
      [2, 2, 0],
      [2, 2, 4],
      [2, 3, 1],
      [2, 3, 5],
    ],
  ]);
});

void test('gsd([3, 4], 2, 2) gives the two complementary designs of the pyDOE3 docstring and test_gsd2/3', () => {
  const designs = gsd([3, 4], 2, 2);

  assert.deepEqual(designs, [
    [
      [0, 0],
      [0, 2],
      [2, 0],
      [2, 2],
      [1, 1],
      [1, 3],
    ],
    [
      [0, 1],
      [0, 3],
      [2, 1],
      [2, 3],
      [1, 0],
      [1, 2],
    ],
  ]);
});

void test('gsd([3, 4, 1], 2, 2)[1] matches pyDOE3 test_gsd4', () => {
  const designs = gsd([3, 4, 1], 2, 2);

  assert.deepEqual(designs[1], [
    [0, 1, 0],
    [0, 3, 0],
    [2, 1, 0],
    [2, 3, 0],
    [1, 0, 0],
    [1, 2, 0],
  ]);
});

void test('gsd([2, 3, 3], 2) gives 9 of 18 runs, as the pyDOE3 probe measured', () => {
  const designs = gsd([2, 3, 3], 2);

  assert.equal(designs[0]?.length, 9);
});

void test('gsd([2, 3], 5) fails: reduction too large compared to factor levels', () => {
  assert.throws(() => gsd([2, 3], 5), {
    name: 'ReductionTooLargeError',
    message: 'reduction too large compared to factor levels',
  });
});

void test('an n above reduction gives reduction designs, as pyDOE3 slices', () => {
  const designs = gsd([3, 4], 2, 5);

  assert.equal(designs.length, 2);
});

void test.each(
  [
    { name: 'a fractional level count', input: [[3, 2.5], 2, 1], bad: '2.5' },
    { name: 'a reduction of 1', input: [[3, 4], 1, 1], bad: 'reduction' },
    { name: 'a fractional reduction', input: [[3, 4], 2.5, 1], bad: '2.5' },
    { name: 'an n of 0', input: [[3, 4], 2, 0], bad: 'n is' },
    { name: 'a fractional n', input: [[3, 4], 2, 1.5], bad: '1.5' },
  ] as const,
  (row) =>
    test(`gsd with ${row.name} throws RangeError naming it`, () => {
      const [levels, reduction, n] = row.input;

      assert.throws(
        () => gsd(levels, reduction, n),
        (error) =>
          error instanceof RangeError && error.message.includes(row.bad),
      );
    }),
);

void test.each(
  [
    { name: 'one factor', levels: [6] },
    { name: 'no factor', levels: [] },
  ] as const,
  (row) =>
    test(`gsd with ${row.name} fails as pyDOE3's orthogonal-array assertion does`, () => {
      assert.throws(() => gsd(row.levels, 2), {
        name: 'Error',
        message: 'Orthogonal array indexing does not match partition structure',
      });
    }),
);

const cases = [
  { levels: [3, 4, 6], reduction: 4 },
  { levels: [3, 4], reduction: 2 },
  { levels: [2, 3, 3], reduction: 2 },
  { levels: [3, 4, 1], reduction: 2 },
  { levels: [5, 2, 7, 3], reduction: 3 },
  { levels: [4, 6, 2], reduction: 2 },
  { levels: [6, 9, 3], reduction: 3 },
] as const;

void test.each(cases, (row) =>
  test(`gsd([${row.levels.join(', ')}], ${row.reduction}) keeps every row in bounds and distinct`, () => {
    const designs = gsd(row.levels, row.reduction, row.reduction);

    for (const design of designs) {
      for (const run of design)
        assert.ok(
          run.length === row.levels.length &&
            run.every(
              (level, factor) =>
                Number.isInteger(level) &&
                level >= 0 &&
                level < (row.levels[factor] ?? 0),
            ),
          `row [${key(run)}] is out of bounds`,
        );
      assert.equal(new Set(design.map(key)).size, design.length);
    }
  }),
);

void test.each(cases, (row) =>
  test(`the ${row.reduction} complementary designs of [${row.levels.join(', ')}] are disjoint and cover the full factorial`, () => {
    const designs = gsd(row.levels, row.reduction, row.reduction);

    const union = designs.flat().map(key);
    assert.equal(designs.length, row.reduction);
    assert.equal(new Set(union).size, union.length);
    assert.deepEqual(
      union.toSorted(),
      fullFactorial(row.levels).map(key).toSorted(),
    );
  }),
);

void test.each(
  [
    { levels: [4, 6, 2], reduction: 2 },
    { levels: [6, 9, 3], reduction: 3 },
    { levels: [4, 8], reduction: 4 },
  ] as const,
  (row) =>
    test(`when reduction ${row.reduction} divides every level count of [${row.levels.join(', ')}], each design is 1/${row.reduction} of the grid and every level appears equally often`, () => {
      const designs = gsd(row.levels, row.reduction, row.reduction);

      const grid = row.levels.reduce((size, count) => size * count, 1);
      for (const design of designs) {
        assert.equal(design.length, grid / row.reduction);
        row.levels.forEach((count, factor) => {
          const byLevel = Map.groupBy(design, (run) => run[factor]);
          assert.deepEqual(
            Array.from(
              { length: count },
              (_, level) => byLevel.get(level)?.length,
            ),
            Array.from<number>({ length: count }).fill(design.length / count),
          );
        });
      }
    }),
);
