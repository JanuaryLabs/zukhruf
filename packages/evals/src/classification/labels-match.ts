import { Gate } from '../scorers/gate.ts';
import type { LabelComparison } from './label-comparison.ts';

// A gate that holds when the actual labels are the expected labels. Pooled
// over the answers, it is scikit-learn's accuracy_score (the subset accuracy
// for a set of classes).
export class LabelsMatch extends Gate<LabelComparison> {
  holds({ actual, expected }: LabelComparison): boolean {
    return actual.size === expected.size && actual.isSubsetOf(expected);
  }

  explain(comparison: LabelComparison): string {
    return `the actual labels ${JSON.stringify([...comparison.actual])} are not the expected labels ${JSON.stringify([...comparison.expected])}`;
  }
}
