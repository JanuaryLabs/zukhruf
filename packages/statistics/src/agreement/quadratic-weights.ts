import type { KappaWeights } from './kappa-weights.ts';

// weights="quadratic" of scikit-learn's cohen_kappa_score: a disagreement
// weighs the square of the distance of the two labels in the order of the
// labels (Cohen 1968).
export class QuadraticWeights implements KappaWeights {
  weight(row: number, column: number): number {
    return (row - column) * (row - column);
  }
}
