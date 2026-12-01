import gsumpw from '@stdlib/blas-ext-base-gsumpw';

// numpy.add.reduceat of a 1-D float64 array for increasing starts: each
// segment is its first value plus numpy's pairwise sum of the rest, and the
// segment of the last start runs to the end of the values. A start outside
// the values is a RangeError, where NumPy raises an IndexError.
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
