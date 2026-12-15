import type { KappaWeights } from './kappa-weights.ts';

// weights="linear" of scikit-learn's cohen_kappa_score: a disagreement
// weighs the distance of the two labels in the order of the labels.
export class LinearWeights implements KappaWeights {
  weight(row: number, column: number): number {
    return Math.abs(row - column);
  }
}
