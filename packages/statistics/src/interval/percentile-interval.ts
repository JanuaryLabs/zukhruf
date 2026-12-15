import type { QuantileMethod } from '../quantile/quantile-method.ts';
import type { ConfidenceIntervalMethod } from './confidence-interval-method.ts';
import { ConfidenceInterval } from './confidence-interval.ts';

// The percentile method of scipy.stats.bootstrap: the low and the high
// quantile of a bootstrap distribution, both read with one quantile method,
// as numpy.percentile reads them. It sorts a copy, so the distribution stays
// as it is.
export class PercentileInterval implements ConfidenceIntervalMethod {
  readonly #low: number;
  readonly #high: number;
  readonly #method: QuantileMethod;

  constructor({
    low,
    high,
    method,
  }: {
    readonly low: number;
    readonly high: number;
    readonly method: QuantileMethod;
  }) {
    this.#low = low;
    this.#high = high;
    this.#method = method;
  }

  // A percentile interval covers what lies between its two quantiles.
  get level(): number {
    return this.#high - this.#low;
  }

  // The percentile interval of the same quantile method at the level
  // 1 − alpha, with alpha / 2 in each tail, as scipy.stats.bootstrap cuts its
  // percentile interval of confidence_level 1 − alpha: the interval of one
  // hypothesis at its local level, such as a simultaneous interval of a graph
  // (ADR 0007). It takes alpha, not the level, so that alpha 0.05 gives the
  // quantiles 0.025 and 0.975 to the last bit. alpha is from 0 to 1.
  atAlpha(alpha: number): PercentileInterval {
    if (!(alpha >= 0 && alpha <= 1))
      throw new RangeError(`Alpha is from 0 to 1, not ${alpha}`);
    return new PercentileInterval({
      low: alpha / 2,
      high: 1 - alpha / 2,
      method: this.#method,
    });
  }

  of(distribution: readonly number[]): ConfidenceInterval {
    const sorted = distribution.toSorted((a, b) => a - b);
    return new ConfidenceInterval(
      this.#method.of(sorted, this.#low),
      this.#method.of(sorted, this.#high),
    );
  }
}
