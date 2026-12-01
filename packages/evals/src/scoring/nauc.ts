import { floatRound } from '@zukhruf/python';
import { addReduceat, mean, sum } from '@zukhruf/statistics';

// MTEB's abstention rates: np.linspace(0, 1, 11)[:-1], 0.0 to 0.9.
const ABSTENTION_RATES = Array.from({ length: 10 }, (_, index) => index * 0.1);

// The normalized area under the abstention curve, nAUC
// (https://arxiv.org/abs/2402.12997), as MTEB 2.26.28 computes it
// (mteb/_evaluators/retrieval_metrics.py, nauc): how well the confidence of
// each instance predicts its metric, from a flat curve (0) to the oracle
// curve, which abstains on the worst metrics first (1). The two lists hold
// one value for each instance, in the same order. NaN when the oracle curve
// is flat.
export function nauc(
  confidence: readonly number[],
  metrics: readonly number[],
): number {
  const curve = abstentionCurve(confidence, metrics);
  const oracle = abstentionCurve(metrics, metrics);
  const area = auc(ABSTENTION_RATES, curve);
  const oracleArea = auc(ABSTENTION_RATES, oracle);
  const flatArea =
    (oracle[0] ?? 0) *
    ((ABSTENTION_RATES.at(-1) ?? 0) - (ABSTENTION_RATES[0] ?? 0));
  return oracleArea === flatArea
    ? Number.NaN
    : (area - flatArea) / (oracleArea - flatArea);
}

// The mean metric of the instances kept at each abstention rate, abstaining
// on the least confident first. A cutoff inside a group of equal confidences
// keeps the mean of the group, so the order of the input does not matter
// (MTEB #5613).
function abstentionCurve(
  confidence: readonly number[],
  metrics: readonly number[],
): number[] {
  const order = argsortStable(confidence);
  if (confidence.length === 0) return ABSTENTION_RATES.map(() => Number.NaN);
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
  return ABSTENTION_RATES.map((rate) => {
    const abstained = Math.min(
      floatRound(rate * order.length),
      confidence.length - 1,
    );
    return mean(smoothed.slice(abstained));
  });
}

// np.argsort(values, stable=True).
function argsortStable(values: readonly number[]): number[] {
  return values
    .map((_, index) => index)
    .sort((left, right) => {
      const a = values[left] ?? 0;
      const b = values[right] ?? 0;
      if (a < b) return -1;
      if (a > b) return 1;
      return left - right;
    });
}

// sklearn.metrics.auc of scikit-learn 1.9 for rising x: the area under the
// curve by the trapezoidal rule.
function auc(x: readonly number[], y: readonly number[]): number {
  return sum(
    x
      .slice(1)
      .map(
        (value, index) =>
          ((value - (x[index] ?? 0)) *
            ((y[index + 1] ?? 0) + (y[index] ?? 0))) /
          2,
      ),
  );
}
