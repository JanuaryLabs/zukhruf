import quantile from '@stdlib/stats-base-dists-t-quantile';
import { Matrix, QrDecomposition, inverse } from 'ml-matrix';

import { ConfidenceInterval } from '../interval/confidence-interval.ts';
import { sum } from '../sum/sum.ts';
import { RankDeficientError } from './rank-deficient-error.ts';

// Ordinary least squares of y on the columns of x, as statsmodels 0.15.0
// OLS(y, x).fit(method="qr") gives it: x = QR, the coefficients solve
// Rβ = Qᵀy, the scale s² is the sum of the squared residuals over the
// residual degrees of freedom n − p, and the covariance of the coefficients
// is s²·R⁻¹R⁻ᵀ, which is s²·(xᵀx)⁻¹. x holds the intercept column itself,
// as statsmodels' exog does. The fit exists only with standard errors: n < p
// throws RangeError before the QR, whose R ml-matrix cannot give for fewer
// rows than columns; x of rank below p throws RankDeficientError, and n = p,
// which leaves no residual degrees of freedom, throws RangeError (ADR 0009).
export class LeastSquares {
  readonly coefficients: readonly number[];
  readonly standardErrors: readonly number[];
  readonly covariance: readonly (readonly number[])[];
  readonly residualDf: number;
  readonly scale: number;

  constructor(x: readonly (readonly number[])[], y: readonly number[]) {
    if (x.length !== y.length)
      throw new RangeError(
        `x and y have one row for each observation, so they have the same length, not ${x.length} and ${y.length}`,
      );
    const columns = x[0]?.length ?? 0;
    if (columns === 0)
      throw new RangeError('Least squares needs at least one column of x');
    for (const [row, values] of x.entries()) {
      if (values.length !== columns)
        throw new RangeError(
          `Row ${row} of x has ${values.length} values, not ${columns}`,
        );
      for (const [column, value] of values.entries())
        if (!Number.isFinite(value))
          throw new RangeError(
            `x has ${value} at row ${row}, column ${column}, not a finite value`,
          );
    }
    for (const [row, value] of y.entries())
      if (!Number.isFinite(value))
        throw new RangeError(
          `y has ${value} at row ${row}, not a finite value`,
        );

    if (x.length < columns)
      throw new RangeError(
        `Least squares needs at least as many rows as columns, not ${x.length} rows and ${columns} columns`,
      );

    const qr = new QrDecomposition(new Matrix(x.map((row) => [...row])));
    const r = qr.upperTriangularMatrix;
    // numpy.linalg.matrix_rank's tolerance, S.max() · max(M, N) · eps, on
    // the diagonal of R. ml-matrix's isFullRank tests each entry === 0, so
    // it takes a column that rounding leaves 1e-16 from 0 as independent.
    // |Rⱼⱼ| is the distance of column j from the span of the columns before
    // it, so a small one names column j as dependent.
    const diagonal = r.diag().map(Math.abs);
    const tolerance =
      Math.max(...diagonal) * Math.max(x.length, columns) * Number.EPSILON;
    const dependent = diagonal.flatMap((value, column) =>
      value <= tolerance ? [column] : [],
    );
    if (dependent.length > 0)
      throw new RankDeficientError(columns - dependent.length, dependent);
    this.residualDf = x.length - columns;
    if (this.residualDf === 0)
      throw new RangeError(
        `Least squares needs more rows than columns to estimate its standard errors, not ${x.length} rows and ${columns} columns`,
      );

    this.coefficients = qr.solve(Matrix.columnVector([...y])).to1DArray();
    const residuals = x.map(
      (row, at) =>
        (y[at] ?? 0) -
        row.reduce(
          (fitted, value, column) =>
            fitted + value * (this.coefficients[column] ?? 0),
          0,
        ),
    );
    this.scale =
      sum(residuals.map((residual) => residual * residual)) / this.residualDf;
    const rInverse = inverse(r);
    this.covariance = rInverse
      .mmul(rInverse.transpose())
      .mul(this.scale)
      .to2DArray();
    this.standardErrors = this.covariance.map((row, column) =>
      Math.sqrt(row[column] ?? Number.NaN),
    );
  }

  // The t interval of each coefficient at the level, such as 0.95: the
  // conf_int(alpha=1 − level) of statsmodels.
  intervals(level: number): ConfidenceInterval[] {
    return this.coefficients.map((estimate, column) =>
      this.interval(estimate, this.standardErrors[column] ?? Number.NaN, level),
    );
  }

  // estimate ± t · standardError, where t is the 1 − (1 − level) / 2
  // quantile of Student's t with the residual degrees of freedom of this
  // fit: the interval of a coefficient, or of a linear combination of the
  // coefficients whose standard error the caller reads from the covariance.
  interval(
    estimate: number,
    standardError: number,
    level: number,
  ): ConfidenceInterval {
    if (!(level >= 0 && level <= 1))
      throw new RangeError(`Level is from 0 to 1, not ${level}`);
    const t = quantile(1 - (1 - level) / 2, this.residualDf);
    return new ConfidenceInterval(
      estimate - t * standardError,
      estimate + t * standardError,
    );
  }
}
