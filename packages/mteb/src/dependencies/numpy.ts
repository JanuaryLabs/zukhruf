// The NumPy 2.5 algorithms whose results MTEB depends on, for 1-D arrays of
// float64, beside numpy.sum, numpy.mean and numpy.std of @zukhruf/statistics.
// gsumpw of stdlib is the pairwise summation of numpy's add loop
// (loops_utils.h): blocks of up to 128 values in 8 accumulators, larger
// arrays split in two. ssumpw is the same summation in float32.
import gsumpw from '@stdlib/blas-ext-base-gsumpw';
import ssumpw from '@stdlib/blas-ext-base-ssumpw';

// np.add.reduceat for increasing starts: each segment is its first value plus
// the pairwise sum of the rest. As numpy's documentation says, the segment of
// the last start runs to the end of the values. A start outside the values
// throws, where numpy raises an IndexError.
export function addReduceat(
  values: ArrayLike<number>,
  starts: readonly number[],
): number[] {
  return starts.map((start, index) => {
    const first = values[start];
    if (first === undefined)
      throw new RangeError(
        `index ${start} out-of-bounds in add.reduceat [0, ${values.length})`,
      );
    const end = starts[index + 1] ?? values.length;
    return first + gsumpw.ndarray(end - start - 1, values, 1, start + 1);
  });
}

// np.argsort(values, stable=True).
export function argsortStable(values: ArrayLike<number>): number[] {
  return Array.from(values, (_, index) => index).sort((left, right) => {
    const a = values[left] ?? 0;
    const b = values[right] ?? 0;
    if (a < b) return -1;
    if (a > b) return 1;
    return left - right;
  });
}

// np.linspace(start, stop, num).
export function linspace(start: number, stop: number, num: number): number[] {
  const step = (stop - start) / (num - 1);
  return Array.from({ length: num }, (_, index) =>
    index === num - 1 && num > 1 ? stop : index * step + start,
  );
}

// np.sum of a float32 array, also along the last axis of a C-contiguous
// array: the identity 0 plus the float32 pairwise sum.
export function sumFloat32(values: Float32Array): number {
  return 0 + ssumpw(values.length, values, 1);
}
