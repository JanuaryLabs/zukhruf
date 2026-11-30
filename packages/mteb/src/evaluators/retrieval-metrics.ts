import { mean, std } from '@zukhruf/statistics';

import { addReduceat, argsortStable, linspace } from '../dependencies/numpy.ts';
import { pythonRoundToInteger } from '../dependencies/python.ts';
import { auc } from '../dependencies/sklearn.ts';

// The scores of one query for each document.
type Run = ReadonlyMap<string, ReadonlyMap<string, number>>;

// For each metric name ("MRR@10"), the value of each query.
type PerQuery = Record<string, number[]>;

// The abstention rates of the nAUC: 0.0, 0.1, ..., 0.9.
const DEFAULT_ABSTENTION_RATES = linspace(0, 1, 11).slice(0, -1);

// The maximum, the standard deviation and the margin between the two best of
// the similarity scores of one query, as measures of confidence.
export function confidenceScores(similarityScores: readonly number[]): {
  max: number;
  std: number;
  diff1: number;
} {
  if (similarityScores.length === 0) return { max: 0, std: 0, diff1: 0 };
  const sorted = similarityScores.toSorted((left, right) => right - left);
  const [first = 0, second] = sorted;
  return {
    max: first,
    std: std(similarityScores),
    diff1: second === undefined ? 0 : first - second,
  };
}

// The normalized area under the abstention curve (https://arxiv.org/abs/2402.12997):
// how much the confidence of a query predicts its metric, between a flat curve
// (0) and the oracle (1).
export function nauc(
  confidence: readonly number[],
  metrics: readonly number[],
  abstentionRates: readonly number[] = DEFAULT_ABSTENTION_RATES,
): number {
  const curve = abstentionCurve(confidence, metrics, abstentionRates);
  const oracle = abstentionCurve(metrics, metrics, abstentionRates);
  const area = auc(abstentionRates, curve);
  const oracleArea = auc(abstentionRates, oracle);
  const flatArea =
    (oracle[0] ?? 0) *
    ((abstentionRates.at(-1) ?? 0) - (abstentionRates[0] ?? 0));
  return oracleArea === flatArea
    ? Number.NaN
    : (area - flatArea) / (oracleArea - flatArea);
}

// The mean metric of the queries kept at each abstention rate. A cutoff
// inside a group of equal confidences keeps the mean of the group, so the
// order of the input does not matter (#5613).
function abstentionCurve(
  confidence: readonly number[],
  metrics: readonly number[],
  abstentionRates: readonly number[],
): number[] {
  const order = argsortStable(confidence);
  if (confidence.length === 0) return abstentionRates.map(() => Number.NaN);
  if (order.some((index) => index >= metrics.length))
    throw new Error('IndexError: index is out of bounds');
  const sortedConfidence = order.map((index) => confidence[index] ?? 0);
  const sortedMetrics = order.map((index) => metrics[index] ?? 0);
  const groupStarts = sortedConfidence.flatMap((value, index) =>
    index === 0 || value !== sortedConfidence[index - 1] ? [index] : [],
  );
  const groupSizes = groupStarts.map(
    (start, index) =>
      (groupStarts[index + 1] ?? sortedConfidence.length) - start,
  );
  const groupMeans = addReduceat(sortedMetrics, groupStarts).map(
    (total, index) => total / (groupSizes[index] ?? 1),
  );
  const smoothed = groupMeans.flatMap((value, index) =>
    Array.from({ length: groupSizes[index] ?? 0 }, () => value),
  );
  return abstentionRates.map((rate) => {
    const abstained = Math.min(
      pythonRoundToInteger(rate * order.length),
      confidence.length - 1,
    );
    return mean(smoothed.slice(abstained));
  });
}

// The scores of one query without its best document: skip_first_result.
// Equal scores keep their order, as Python's sorted does.
export function withoutFirstResult(
  scores: ReadonlyMap<string, number>,
): Map<string, number> {
  return new Map(
    [...scores]
      .map((entry, index) => ({ entry, index }))
      .sort(
        (left, right) =>
          right.entry[1] - left.entry[1] || left.index - right.index,
      )
      .slice(1)
      .map(({ entry }) => entry),
  );
}

// The nAUC of each metric for each confidence measure, keyed
// nAUC_<metric>_<measure>: the confidence of each query from its scores in
// the run, against the metric of that query, in the order of the run.
export function evaluateAbstention(
  results: Run,
  metricScores: Readonly<PerQuery>,
): Record<string, number> {
  const confidences = [...results.values()].map((scores) =>
    confidenceScores([...scores.values()]),
  );
  if (confidences.length === 0)
    throw new Error('IndexError: list index out of range');
  const naucs: Record<string, number> = {};
  for (const [metric, values] of Object.entries(metricScores))
    for (const measure of ['max', 'std', 'diff1'] as const)
      naucs[`nAUC_${metric}_${measure}`] = nauc(
        confidences.map((confidence) => confidence[measure]),
        values,
      );
  return naucs;
}
