/** The value, or an error when there is none. */
export function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined)
    throw new Error('The test expects a value here.');
  return value;
}
