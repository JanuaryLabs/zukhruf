import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sumFloat32 } from './numpy.ts';

// No caller of this package sums float32 negative zeros, so this test calls
// the numpy port itself. NumPy 2.5.4 gave 0.0, not -0.0, for np.sum of
// np.full(n, -0.0, dtype=np.float32) for each n here, and of no values.
test('sumFloat32 of float32 negative zeros gives 0, not -0, as np.sum does', () => {
  const lengths = [0, 1, 7, 8, 9, 128, 129, 300];

  const sums = lengths.map((n) => sumFloat32(new Float32Array(n).fill(-0)));

  assert.deepEqual(
    sums,
    lengths.map(() => 0),
  );
});
