// The level of measurement of Krippendorff's alpha: the squared distance of
// each two values of the domain, which may read how many pairable values
// each value of the domain has (counts), as the ordinal metric does. It
// gives the matrix of the distances, row by row, in the order of the domain.
// The metrics of the krippendorff package are NominalMetric, OrdinalMetric
// and IntervalMetric (Strategy). A caller with a metric of its own writes
// another, as level_of_measurement of krippendorff takes a callable.
export interface DistanceMetric<T> {
  distances(domain: readonly T[], counts: readonly number[]): number[][];
}
