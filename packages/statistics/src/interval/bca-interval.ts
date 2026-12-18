import { ndtr } from '../correlation/ndtr.ts';
import type { QuantileMethod } from '../quantile/quantile-method.ts';
import { mean } from '../sum/mean.ts';
import { sum } from '../sum/sum.ts';
import { ConfidenceInterval } from './confidence-interval.ts';
import { ndtri } from './ndtri.ts';

// What a BCa interval reads, as _bca_interval of scipy.stats reads it: the
// bootstrap distribution of the statistic (theta_hat_b), the statistic of the
// data (theta_hat), and its jackknife, the statistic of the data with item i
// left out, for each item in order (theta_hat_i). Each is a finite number.
export type BcaEstimate = {
  readonly distribution: readonly number[];
  readonly observed: number;
  readonly jackknife: readonly number[];
};

// The bias-corrected and accelerated (BCa) interval of Efron (1987), the
// default method of scipy.stats.bootstrap, as SciPy 1.18.0's _bca_interval
// computes it (Efron and Tibshirani 1993, 14.3 and 15.4, Eq. 15.36): the
// quantiles of the bootstrap distribution at the levels
// ndtr(z0 + (z0 ± z) / (1 − a(z0 ± z))), with z = ndtri(alpha / 2), the bias
// z0 = ndtri(the share of the distribution below the observed statistic, a
// tie counted as one half), and the acceleration
// a = Σu³ / n³ / (6 (Σu² / n²)^(3/2)) of the jackknife's
// u_i = (n − 1)(mean − theta_i). It reads both quantiles with one quantile
// method, as PercentileInterval does, from a sorted copy.
//
// Where SciPy's interval is NaN (with a DegenerateDataWarning), this one
// has a value, or has none only where the bias is infinite (ADR 0010). "No
// spread" is numpy.allclose of each value and the first, rtol 1e-9 and atol
// 1e-12, so floating-point noise in the last bits is no spread:
// - a distribution with no spread gives [c, c] whatever its levels, c its
//   lowest value: every quantile of it is c, up to noise;
// - a jackknife with no spread, or with fewer than two values, shows no
//   skew, and its formula is 0 / 0, so the acceleration a is 0: the
//   bias-corrected (BC) interval of Efron (1987), which BCa extends;
// - the observed statistic lies beyond every value of the distribution, so
//   z0 is infinite: there is no interval (undefined) and the caller decides.
// Neither z0 nor a depends on alpha, so an estimate that has an interval at
// one alpha has one at every alpha: its BcaConfidenceInterval cuts it again
// (atAlpha).
export class BcaInterval {
  readonly #alpha: number;
  readonly #method: QuantileMethod;

  // alpha is the share outside the interval, alpha / 2 in each tail, above
  // 0 and at most 1: 0.05 for the 95% interval.
  constructor({
    alpha,
    method,
  }: {
    readonly alpha: number;
    readonly method: QuantileMethod;
  }) {
    assertAlpha(alpha);
    this.#alpha = alpha;
    this.#method = method;
  }

  // The confidence level, 1 − alpha: the confidence_level of
  // scipy.stats.bootstrap.
  get level(): number {
    return 1 - this.#alpha;
  }

  of({
    distribution,
    observed,
    jackknife,
  }: BcaEstimate): BcaConfidenceInterval | undefined {
    const sorted = distribution.toSorted((a, b) => a - b);
    const [first] = sorted;
    if (first === undefined)
      throw new RangeError('A BCa interval needs at least one resample');
    if (noSpread(sorted))
      return new BcaConfidenceInterval(
        () => new ConfidenceInterval(first, first),
        this.#alpha,
      );
    const below = sorted.filter((value) => value < observed).length;
    const atMost = sorted.filter((value) => value <= observed).length;
    const bias = ndtri((below + atMost) / (2 * sorted.length));
    if (!Number.isFinite(bias)) return undefined;
    const acceleration = accelerationOf(jackknife);
    const method = this.#method;
    const level = (z: number) => {
      const shifted = bias + z;
      return ndtr(bias + shifted / (1 - acceleration * shifted));
    };
    return new BcaConfidenceInterval((alpha) => {
      const z = ndtri(alpha / 2);
      return new ConfidenceInterval(
        method.of(sorted, level(z)),
        method.of(sorted, level(-z)),
      );
    }, this.#alpha);
  }
}

// A BCa interval of one estimate at its alpha, which cuts the same estimate
// at another alpha with the same bias, acceleration and quantile method: the
// interval of one hypothesis at its local level, such as a simultaneous
// interval of a graph (ADR 0007). alpha is above 0 and at most 1: at alpha 0
// the levels are the limits ndtr(z0 − 1 / a), not 0 and 1.
export class BcaConfidenceInterval extends ConfidenceInterval {
  readonly #cut: (alpha: number) => ConfidenceInterval;

  constructor(cut: (alpha: number) => ConfidenceInterval, alpha: number) {
    assertAlpha(alpha);
    const { low, high } = cut(alpha);
    super(low, high);
    this.#cut = cut;
  }

  atAlpha(alpha: number): ConfidenceInterval {
    assertAlpha(alpha);
    return this.#cut(alpha);
  }
}

function assertAlpha(alpha: number): void {
  if (!(alpha > 0 && alpha <= 1))
    throw new RangeError(
      `A BCa interval's alpha is above 0 and at most 1, not ${alpha}`,
    );
}

// Each value is numpy.allclose to the first, rtol 1e-9 and atol 1e-12: the
// constant test of pairedEffectSize of @zukhruf/evals (docs/copied-code.md).
function noSpread(values: readonly number[]): boolean {
  const [first = 0] = values;
  return values.every(
    (each) => Math.abs(each - first) <= 1e-12 + 1e-9 * Math.abs(first),
  );
}

// a of _bca_interval, from the jackknife's u_i = (n − 1)(mean − theta_i); 0
// when the jackknife has no spread or fewer than two values, where the
// formula is 0 / 0 (ADR 0010).
function accelerationOf(jackknife: readonly number[]): number {
  const n = jackknife.length;
  if (n < 2 || noSpread(jackknife)) return 0;
  const dot = mean(jackknife);
  const u = jackknife.map((value) => (n - 1) * (dot - value));
  const spread = sum(u.map((value) => value * value)) / n ** 2;
  const skew = sum(u.map((value) => value ** 3)) / n ** 3;
  return ((1 / 6) * skew) / spread ** (3 / 2);
}
