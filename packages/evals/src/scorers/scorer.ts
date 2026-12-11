import type { Ratio } from '../aggregation/ratio.ts';

// One Ratio for one input, such as the expected leaves that the actual value
// has with an equal value, of all expected leaves. A gate is a scorer whose
// ratio is 1 of 1 or 0 of 1. higherIsBetter is the direction of its value:
// true when a higher value is a better answer, such as recall, and false when
// a lower one is, such as Unjudged. Each scorer declares it, as scikit-learn's
// make_scorer(greater_is_better) and MLflow's make_metric(greater_is_better)
// do, so a host reads it from the scorer (ADR 0015).
export interface Scorer<Input> {
  readonly higherIsBetter: boolean;
  score(input: Input): Ratio;
}
