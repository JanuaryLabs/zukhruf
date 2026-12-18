// The method= strings of numpy.quantile, in the order of NumPy's docs.
export const quantileMethodNames = [
  'inverted_cdf',
  'averaged_inverted_cdf',
  'closest_observation',
  'interpolated_inverted_cdf',
  'hazen',
  'weibull',
  'linear',
  'median_unbiased',
  'normal_unbiased',
  'lower',
  'higher',
  'midpoint',
  'nearest',
] as const;

export type QuantileMethodName = (typeof quantileMethodNames)[number];

// A rule that gives the value at the quantile q of sorted values: a method of
// numpy.quantile, with NumPy's name. q is from 0 to 1, as NumPy requires. A
// subclass gives its name and only where its rule reads the values (Template
// Method).
export abstract class QuantileMethod {
  // The method= of numpy.quantile that gives the same values, such as
  // 'linear', so a record can name the method that read its quantiles.
  abstract readonly name: QuantileMethodName;

  of(sorted: readonly number[], q: number): number {
    if (!(q >= 0 && q <= 1))
      throw new RangeError(`A quantile is from 0 to 1, not ${q}`);
    if (sorted.length === 0)
      throw new RangeError('A quantile needs at least one value');
    return this.valueAt(sorted, q);
  }

  protected abstract valueAt(sorted: readonly number[], q: number): number;

  // The value at an index that the rule computed, which is always in range.
  protected static value(sorted: readonly number[], index: number): number {
    const value = sorted[index];
    if (value === undefined)
      throw new RangeError(`No value at the index ${index}`);
    return value;
  }
}
