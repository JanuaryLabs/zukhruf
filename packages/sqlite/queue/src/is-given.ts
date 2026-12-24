/**
 * Whether the caller gave the value, as pg-boss tells it: by JavaScript's
 * truthiness, so an empty string, 0, false and NaN count as left out too.
 */
export function isGiven<T>(value: T): value is NonNullable<T> {
  return Boolean(value);
}
