import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { LeastSquares, RankDeficientError, std } from '../index.ts';

test('LeastSquares of an intercept alone gives the mean, with the standard error of the mean and n − 1 residual degrees of freedom', () => {
  const y = [2, 4, 4, 5, 9];

  const fit = new LeastSquares(
    y.map(() => [1]),
    y,
  );

  assert.ok(Math.abs((fit.coefficients[0] ?? Number.NaN) - 4.8) < 1e-12);
  assert.ok(
    Math.abs(
      (fit.standardErrors[0] ?? Number.NaN) -
        std(y, { ddof: 1 }) / Math.sqrt(5),
    ) < 1e-12,
  );
  assert.equal(fit.residualDf, 4);
});

test('LeastSquares refuses x whose last column is the sum of the two before it, and names that column', () => {
  const x = [1, 2, 3, 4].map((a) => [1, a, 1 + a]);

  assert.throws(() => new LeastSquares(x, [1, 3, 2, 5]), {
    name: 'RankDeficientError',
    message:
      'x has rank 2, not 3: column 2 is a linear combination of the columns before it',
    rank: 2,
    dependentColumns: [2],
  });
});

test('LeastSquares refuses a column that rounding leaves 6e-17 from the span of the columns before it, where ml-matrix isFullRank says full rank', () => {
  // 0.1 + 0.2a is a linear combination of the intercept and a; in float64
  // |R₂₂| is 6.2e-17, not 0, and numpy.linalg.matrix_rank gives 2.
  const x = [0.3, 0.7, 1.1, 1.9].map((a) => [1, a, 0.1 + 0.2 * a]);

  assert.throws(
    () => new LeastSquares(x, [1, 3, 2, 5]),
    (error) =>
      error instanceof RankDeficientError &&
      error instanceof RangeError &&
      error.rank === 2 &&
      error.dependentColumns.join() === '2',
  );
});

test('LeastSquares names every dependent column of a sum-coded design whose two factors repeat each other', () => {
  // Factor A of 3 levels and factor B, a copy of A: B's two columns repeat
  // A's.
  const coded = (level: number) =>
    [0, 1].map((column) => (level === 2 ? -1 : level === column ? 1 : 0));
  const x = [0, 1, 2, 0, 1, 2].map((level) => [
    1,
    ...coded(level),
    ...coded(level),
  ]);

  assert.throws(() => new LeastSquares(x, [1, 2, 3, 1.5, 2.5, 2.5]), {
    message:
      'x has rank 3, not 5: columns 3, 4 are linear combinations of the columns before them',
    dependentColumns: [3, 4],
  });
});

test('LeastSquares refuses as many rows as columns, which leave no residual degrees of freedom for the standard errors', () => {
  const x = [
    [1, 0],
    [1, 1],
  ];

  assert.throws(() => new LeastSquares(x, [1, 3]), {
    name: 'RangeError',
    message:
      'Least squares needs more rows than columns to estimate its standard errors, not 2 rows and 2 columns',
  });
});

test('LeastSquares refuses fewer rows than columns with a RangeError before the QR, where ml-matrix throws a TypeError', () => {
  // Two sum-coded three-level factors: an intercept and four columns, in three rows.
  const x = [
    [1, 1, 0, 1, 0],
    [1, 0, 1, 0, 1],
    [1, -1, -1, -1, -1],
  ];

  assert.throws(() => new LeastSquares(x, [0, 1, 2]), {
    name: 'RangeError',
    message:
      'Least squares needs at least as many rows as columns, not 3 rows and 5 columns',
  });
});

void test.each(
  [
    {
      x: [[1], [1]],
      y: [1],
      message:
        'x and y have one row for each observation, so they have the same length, not 2 and 1',
    },
    { x: [], y: [], message: 'Least squares needs at least one column of x' },
    {
      x: [[], []],
      y: [1, 2],
      message: 'Least squares needs at least one column of x',
    },
    {
      x: [[1, 2], [1, 3], [1]],
      y: [1, 2, 3],
      message: 'Row 2 of x has 1 values, not 2',
    },
    {
      x: [
        [1, 2],
        [1, Number.NaN],
        [1, 4],
      ],
      y: [1, 2, 3],
      message: 'x has NaN at row 1, column 1, not a finite value',
    },
    {
      x: [[1], [1], [1]],
      y: [1, Number.POSITIVE_INFINITY, 3],
      message: 'y has Infinity at row 1, not a finite value',
    },
  ],
  ({ x, y, message }) =>
    test(`LeastSquares refuses: ${message}`, () => {
      assert.throws(() => new LeastSquares(x, y), {
        name: 'RangeError',
        message,
      });
    }),
);

void test.each(
  [
    // scipy.stats.t.ppf(0.975, 2) and t.ppf(0.95, 2) of SciPy 1.18.1.
    { level: 0.95, t: 4.302652729749462 },
    { level: 0.9, t: 2.9199855803537242 },
  ],
  ({ level, t }) =>
    test(`LeastSquares.interval at the level ${level} is the estimate ± the t quantile of the residual degrees of freedom times the standard error`, () => {
      const fit = new LeastSquares([[1], [1], [1]], [1, 2, 3]);

      const interval = fit.interval(10, 0.5, level);

      assert.deepEqual(
        [interval.low, interval.high],
        [10 - t * 0.5, 10 + t * 0.5],
      );
    }),
);

void test.each([-0.1, 1.5, Number.NaN], (level) =>
  test(`LeastSquares.interval refuses the level ${level}`, () => {
    const fit = new LeastSquares([[1], [1], [1]], [1, 2, 3]);

    assert.throws(() => fit.interval(0, 1, level), {
      name: 'RangeError',
      message: `Level is from 0 to 1, not ${level}`,
    });
  }),
);
