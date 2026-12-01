// The NumPy 2.5 algorithm whose results MTEB depends on beside numpy.sum,
// numpy.mean, numpy.std and np.add.reduceat of @zukhruf/statistics: the sum
// of a float32 array. ssumpw of stdlib is the pairwise summation of numpy's
// add loop (loops_utils.h) in float32: blocks of up to 128 values in 8
// accumulators, larger arrays split in two.
import ssumpw from '@stdlib/blas-ext-base-ssumpw';

// np.sum of a float32 array, also along the last axis of a C-contiguous
// array: the identity 0 plus the float32 pairwise sum.
export function sumFloat32(values: Float32Array): number {
  return 0 + ssumpw(values.length, values, 1);
}
