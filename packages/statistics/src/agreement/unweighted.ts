import type { KappaWeights } from './kappa-weights.ts';

// weights=None of scikit-learn's cohen_kappa_score: every disagreement
// weighs 1, so the kappa is Cohen's (1960).
export class Unweighted implements KappaWeights {
  weight(row: number, column: number): number {
    return row === column ? 0 : 1;
  }
}
