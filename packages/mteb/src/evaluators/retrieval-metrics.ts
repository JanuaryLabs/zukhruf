import { nauc } from '@zukhruf/evals';
import { confidenceScores } from '@zukhruf/evals/ranking';

// The scores of one query for each document.
type Run = ReadonlyMap<string, ReadonlyMap<string, number>>;

// For each metric name ("MRR@10"), the value of each query.
type PerQuery = Record<string, number[]>;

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
