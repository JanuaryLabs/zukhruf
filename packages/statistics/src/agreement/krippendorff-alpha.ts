import { sum } from '../sum/sum.ts';
import type { DistanceMetric } from './distance-metric.ts';

// Krippendorff's alpha of several raters who value the same units, some of
// them missing: 1 - (observed disagreement) / (disagreement that chance
// gives), both read with the distances of a level of measurement. The
// domain is the values a rater can give, in their order, as value_domain of
// krippendorff.alpha(reliability_data, value_domain=domain,
// level_of_measurement=level) of the krippendorff package 0.9.0 takes it.
// The value is krippendorff's to the last bit: the coincidences of each unit
// divided by its pairable values less 1 and added unit by unit, the counts
// added row by row, and NumPy's pairwise sum of each matrix (ADR 0008).
export class KrippendorffAlpha<T> {
  readonly #domain: readonly T[];
  // Keyed by unknown, so a value of the data that is not T finds no index.
  readonly #indices: ReadonlyMap<unknown, number>;
  readonly #metric: DistanceMetric<T>;

  constructor({
    domain,
    metric,
  }: {
    readonly domain: readonly T[];
    readonly metric: DistanceMetric<T>;
  }) {
    if (domain.length < 2)
      throw new RangeError(
        `Krippendorff's alpha needs at least two values in the domain, not ${domain.length}`,
      );
    const indices = new Map<unknown, number>(
      domain.map((value, index) => [value, index]),
    );
    if (indices.size !== domain.length)
      throw new RangeError(
        `Each value of the domain comes once, so ${domain.length} values are not ${indices.size} values`,
      );
    this.#domain = [...domain];
    this.#indices = indices;
    this.#metric = metric;
  }

  // The alpha of the reliability data: one row for each rater and one column
  // for each unit, undefined where the rater gives no value. It is undefined
  // when chance gives no disagreement: no unit has two values, where
  // krippendorff raises a ValueError, or every pairable value is the same,
  // where it gives NaN.
  of(data: readonly (readonly (T | undefined)[])[]): number | undefined {
    const [first = []] = data;
    for (const [rater, row] of data.entries())
      if (row.length !== first.length)
        throw new RangeError(
          `Each rater values the same units, so rater ${rater} has ${row.length} values, not ${first.length}`,
        );
    const size = this.#domain.length;
    // The coincidences of each unit, added unit by unit, as NumPy adds them
    // along the first axis: a unit with m pairable values adds each pair of
    // its values from two raters, divided by m - 1.
    const coincidences = Array.from({ length: size * size }, () => 0);
    for (const unit of first.keys()) {
      const counts = Array.from({ length: size }, () => 0);
      for (const [rater, row] of data.entries()) {
        const value = row[unit];
        if (value === undefined) continue;
        const index = this.#indices.get(value);
        if (index === undefined)
          throw new RangeError(
            `Rater ${rater} gives ${String(value)} to unit ${unit}, which is not a value of the domain`,
          );
        counts[index] = (counts[index] ?? 0) + 1;
      }
      const pairable = Math.max(sum(counts), 2);
      for (const [row, inRow] of counts.entries())
        for (const [column, inColumn] of counts.entries()) {
          const cell = row * size + column;
          const pairs = inRow * inColumn - (row === column ? inRow : 0);
          coincidences[cell] =
            (coincidences[cell] ?? 0) + pairs / (pairable - 1);
        }
    }
    const indices = Array.from({ length: size }, (_, index) => index);
    const at = (row: number, column: number) =>
      coincidences[row * size + column] ?? 0;
    // n_v of krippendorff: the pairable values of each value of the domain,
    // the coincidences added row by row.
    const counts = indices.map((column) =>
      indices.reduce((total, row) => total + at(row, column), 0),
    );
    const pairable = sum(counts);
    const distances = this.#metric.distances(this.#domain, counts);
    const observed: number[] = [];
    const expected: number[] = [];
    for (const row of indices)
      for (const column of indices) {
        const distance = distances[row]?.[column] ?? 0;
        const inRow = counts[row] ?? 0;
        const chance =
          (inRow * (counts[column] ?? 0) - (row === column ? inRow : 0)) /
          (pairable - 1);
        observed.push(at(row, column) * distance);
        expected.push(chance * distance);
      }
    const disagreement = sum(expected);
    if (disagreement === 0) return undefined;
    return 1 - sum(observed) / disagreement;
  }
}
