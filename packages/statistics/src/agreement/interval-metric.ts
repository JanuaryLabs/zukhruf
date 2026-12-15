import type { DistanceMetric } from './distance-metric.ts';

// level_of_measurement="interval" of the krippendorff package: the square
// of the difference of two numbers.
export class IntervalMetric implements DistanceMetric<number> {
  distances(domain: readonly number[]): number[][] {
    return domain.map((first) =>
      domain.map((second) => (first - second) * (first - second)),
    );
  }
}
