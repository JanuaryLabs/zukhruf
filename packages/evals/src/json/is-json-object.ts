// A JSON object: an object that is neither null nor an array, as a value of
// JSON.parse is one. The readers of every family check a parsed value with it
// before they read its keys (ADR 0001: code that families share is the
// core's); the package does not export it.
export const isJsonObject = (
  value: unknown,
): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
