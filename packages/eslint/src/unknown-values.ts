/** Readers for values that arrive as `unknown`: rule options, manifests, parsed JSON. */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The entries of the list at `value[key]`; none when it holds no list. */
export function entriesAt(value: unknown, key: string): unknown[] {
  const list = isRecord(value) ? value[key] : undefined;
  return Array.isArray(list) ? list : [];
}

/** The string entries of `value[key]`: options and manifests arrive as `unknown`. */
export function stringsAt(value: unknown, key: string): string[] {
  return entriesAt(value, key).filter((item) => typeof item === 'string');
}
