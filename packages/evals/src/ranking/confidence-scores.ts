import { std } from '@zukhruf/statistics';

// MTEB's confidence scores of one query (confidence_scores of
// mteb/_evaluators/retrieval_metrics.py) from the scores of its ranked list,
// in the order of the answer: the highest score, the standard deviation of
// the scores (numpy.std), and the margin between the two highest scores. No
// scores give 0 for each; one score gives a margin of 0.
export function confidenceScores(scores: readonly number[]): {
  readonly max: number;
  readonly std: number;
  readonly diff1: number;
} {
  if (scores.length === 0) return { max: 0, std: 0, diff1: 0 };
  const [first = 0, second] = scores.toSorted((left, right) => right - left);
  return {
    max: first,
    std: std(scores),
    diff1: second === undefined ? 0 : first - second,
  };
}
