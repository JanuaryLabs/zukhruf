// What NumPy does with a number before it draws. Each function throws NumPy's
// text: its ValueError and OverflowError are a RangeError here.

// NumPy casts a float bound to int64, which truncates toward zero.
export function toInteger(bound: number): number {
  if (Number.isNaN(bound))
    throw new RangeError('cannot convert float NaN to integer');
  if (!Number.isFinite(bound))
    throw new RangeError('cannot convert float infinity to integer');
  return Math.trunc(bound);
}

// A size as NumPy reads the shape of an array: an integer from 0 up.
export function checkSize(size: number): void {
  if (!Number.isInteger(size))
    throw new TypeError(
      `expected a sequence of integers or a single integer, got '${size}'`,
    );
  if (size < 0) throw new RangeError('negative dimensions are not allowed');
}

// A limit of this port, not of NumPy: above 2^53 a number does not hold each
// integer, so a draw there would round to another integer.
export function checkExactBounds(low: number, high: number): void {
  if (low < -(2 ** 53) || high > 2 ** 53)
    throw new RangeError(
      `This port draws integers from -2^53 to 2^53, not from ${low} to ${high}`,
    );
}
