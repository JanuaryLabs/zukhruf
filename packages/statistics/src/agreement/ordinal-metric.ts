import { addReduceat } from '../sum/add-reduceat.ts';
import type { DistanceMetric } from './distance-metric.ts';

// level_of_measurement="ordinal" of the krippendorff package 0.9.0: the
// distance of the values at index i and j (i <= j) in the order of the
// domain is the count of the values from i to j minus half of the counts of
// the two values, squared (Krippendorff 2011). numpy.add.reduceat adds the
// counts from i to j, as krippendorff's _ordinal_metric does, so the bits
// are its own.
export class OrdinalMetric implements DistanceMetric<unknown> {
  distances(domain: readonly unknown[], counts: readonly number[]): number[][] {
    const appended = [...counts, 0];
    return domain.map((_, row) =>
      domain.map((_, column) => {
        const low = Math.min(row, column);
        const high = Math.max(row, column);
        const [between = 0] = addReduceat(appended, [low, high + 1]);
        const difference =
          between - ((counts[low] ?? 0) + (counts[high] ?? 0)) / 2;
        return difference * difference;
      }),
    );
  }
}
