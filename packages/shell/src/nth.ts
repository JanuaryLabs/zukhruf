// Copied from packages/search-space/src/nth.ts; mirror a fix in both.
/** The entry of `list` at `index`, which the caller knows to be in it: a RangeError when it is not. */
export function nth<T>(list: ArrayLike<T | undefined>, index: number): T {
  const entry = list[index];
  if (entry === undefined)
    throw new RangeError(
      `The index ${index} is outside a list of ${list.length} entries.`,
    );
  return entry;
}
