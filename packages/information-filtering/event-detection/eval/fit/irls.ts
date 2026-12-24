// Logistic regression over standardized features, fitted by IRLS
// (Newton-Raphson), the textbook maximum-likelihood method (Hastie et al.,
// ESL section 4.4.1). Moved from research round #3130
// (feature-scorer-3130/scripts/model.ts, itself a copy of the one of round
// #3124). mljs ml-logistic-regression 2.0.0 is fixed-step gradient ascent with
// no intercept and no stopping rule: on 64,950 pairs, 8,000 steps took 51 s
// and the weights still moved. IRLS reaches the optimum in about 10
// iterations. ml-matrix solves the linear system.
import { Matrix, solve } from 'ml-matrix';

export const TRAINING = {
  method: 'IRLS (Newton-Raphson)',
  maxIterations: 100,
  tolerance: 1e-9,
  ridge: 1e-6,
} as const;

export type Fitted = {
  // The mean and the population standard deviation of each feature.
  readonly mean: readonly number[];
  readonly sd: readonly number[];
  // The intercept, then one weight for each standardized feature.
  readonly weights: readonly number[];
  readonly rows: number;
  readonly positives: number;
  readonly iterations: number;
};

// rows[i] holds the features of row i, and labels[i] is 1 or 0. A feature
// with a standard deviation of 0 is divided by 1.
export function fit(
  rows: readonly (readonly number[])[],
  labels: readonly number[],
): Fitted {
  const n = rows.length;
  const columns = rows[0]?.length ?? 0;
  const d = columns + 1;
  const data = Float64Array.from(rows.flat());
  const targets = Float64Array.from(labels);
  const mean: number[] = [];
  const sd: number[] = [];
  // The intercept and the standardized features of row i start at i * d. One
  // array for all rows keeps the loops of the fit fast.
  const x = new Float64Array(n * d).fill(1);
  for (let c = 0; c < columns; c++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += at(data, i * columns + c);
    const center = sum / n;
    let squares = 0;
    for (let i = 0; i < n; i++)
      squares += (at(data, i * columns + c) - center) ** 2;
    const spread = Math.sqrt(squares / n) || 1;
    for (let i = 0; i < n; i++)
      x[i * d + c + 1] = (at(data, i * columns + c) - center) / spread;
    mean.push(center);
    sd.push(spread);
  }

  let weights = new Float64Array(d);
  let iterations = 0;
  for (; iterations < TRAINING.maxIterations; iterations++) {
    const hessian = Matrix.zeros(d, d);
    const gradient = Matrix.zeros(d, 1);
    for (let i = 0; i < n; i++) {
      const row = i * d;
      let z = 0;
      for (let a = 0; a < d; a++) z += at(weights, a) * at(x, row + a);
      const p = 1 / (1 + Math.exp(-z));
      const q = p * (1 - p);
      const error = at(targets, i) - p;
      for (let a = 0; a < d; a++) {
        gradient.set(a, 0, gradient.get(a, 0) + at(x, row + a) * error);
        for (let b = 0; b <= a; b++)
          hessian.set(
            a,
            b,
            hessian.get(a, b) + q * at(x, row + a) * at(x, row + b),
          );
      }
    }
    for (let a = 0; a < d; a++) {
      hessian.set(a, a, hessian.get(a, a) + TRAINING.ridge * n);
      for (let b = 0; b < a; b++) hessian.set(b, a, hessian.get(a, b));
    }
    for (let a = 0; a < d; a++)
      gradient.set(
        a,
        0,
        gradient.get(a, 0) - TRAINING.ridge * n * at(weights, a),
      );
    const step = Float64Array.from(solve(hessian, gradient).to1DArray());
    weights = weights.map((value, a) => value + at(step, a));
    if (Math.max(...step.map(Math.abs)) < TRAINING.tolerance) break;
  }
  if (iterations === TRAINING.maxIterations)
    throw new Error('IRLS did not converge.');
  return {
    mean,
    sd,
    weights: [...weights],
    rows: n,
    positives: labels.reduce((sum, label) => sum + label, 0),
    iterations: iterations + 1,
  };
}

// The value at an index that the array must hold. It takes one type of array,
// so that V8 keeps the loops of the fit fast (present.ts takes any list).
function at(values: Float64Array, index: number): number {
  const value = values[index];
  if (value === undefined)
    throw new RangeError(`The array holds no value at ${index}.`);
  return value;
}
