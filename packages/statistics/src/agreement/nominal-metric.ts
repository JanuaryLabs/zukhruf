import type { DistanceMetric } from './distance-metric.ts';

// level_of_measurement="nominal" of the krippendorff package: two different
// values are at distance 1, whatever their order.
export class NominalMetric implements DistanceMetric<unknown> {
  distances(domain: readonly unknown[]): number[][] {
    return domain.map((_, row) =>
      domain.map((_, column) => (row === column ? 0 : 1)),
    );
  }
}
