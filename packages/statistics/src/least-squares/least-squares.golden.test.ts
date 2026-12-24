import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import fixture from '../fixtures/least-squares/expected.json' with { type: 'json' };
import { LeastSquares } from '../index.ts';

// fixtures/least-squares/expected.json holds the fit of statsmodels 0.15.0
// OLS(y, x).fit(method="qr") for each case; least-squares/generate.py makes
// it. ml-matrix's Householder QR and LAPACK's differ in the order of their
// sums, so the values agree to a relative 1e-9, not to the last bit.
const close = (actual: number, expected: number) =>
  Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected));

const allClose = (actual: readonly number[], expected: readonly number[]) =>
  actual.length === expected.length &&
  actual.every((value, at) => close(value, expected[at] ?? Number.NaN));

void test.each(
  fixture.cases,
  ({
    case: name,
    x,
    y,
    coefficients,
    standardErrors,
    residualDf,
    scale,
    covariance,
  }) =>
    test(`LeastSquares fits the "${name}" as OLS of statsmodels with method qr: the coefficients, standard errors, covariance, scale and residual df`, () => {
      const fit = new LeastSquares(x, y);

      assert.ok(
        allClose(fit.coefficients, coefficients),
        `${JSON.stringify(fit.coefficients)} != ${JSON.stringify(coefficients)}`,
      );
      assert.ok(
        allClose(fit.standardErrors, standardErrors),
        `${JSON.stringify(fit.standardErrors)} != ${JSON.stringify(standardErrors)}`,
      );
      assert.ok(
        allClose(fit.covariance.flat(), covariance.flat()),
        `${JSON.stringify(fit.covariance)} != ${JSON.stringify(covariance)}`,
      );
      assert.ok(close(fit.scale, scale), `${fit.scale} != ${scale}`);
      assert.equal(fit.residualDf, residualDf);
    }),
);

void test.each(
  fixture.cases.flatMap(({ case: name, x, y, intervals }) =>
    Object.entries(intervals).map(([level, expected]) => ({
      name,
      x,
      y,
      level: Number(level),
      expected,
    })),
  ),
  ({ name, x, y, level, expected }) =>
    test(`LeastSquares gives the t intervals at the level ${level} of the "${name}" as conf_int of statsmodels`, () => {
      const fit = new LeastSquares(x, y);

      const intervals = fit.intervals(level);

      assert.ok(
        allClose(
          intervals.flatMap(({ low, high }) => [low, high]),
          expected.flat(),
        ),
        `${JSON.stringify(intervals)} != ${JSON.stringify(expected)}`,
      );
    }),
);
