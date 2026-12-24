import { DatabaseError } from './database-error.ts';

// Postgres jsonb containment (`@>`), which pg-boss's findJobs uses for its
// `data` filter (node_modules/pg-boss/dist/plans.js:4787). Rules from
// https://www.postgresql.org/docs/current/datatype-json.html#JSON-CONTAINMENT:
// an object contains each key of the needle recursively, an array contains
// each needle element somewhere (order and duplicates ignored), and scalars
// must be equal. Postgres's one top-level exception, an array containing a
// bare scalar, cannot arise: findJobs's `data` is always an object.
export function contains(haystack: unknown, needle: unknown): boolean {
  if (Array.isArray(needle)) {
    return (
      Array.isArray(haystack) &&
      needle.every((element) =>
        haystack.some((candidate) => contains(candidate, element)),
      )
    );
  }
  if (isObject(needle)) {
    if (!isObject(haystack)) {
      return false;
    }
    const fields = new Map(Object.entries(haystack));
    return Object.entries(needle).every(
      ([key, value]) => fields.has(key) && contains(fields.get(key), value),
    );
  }
  return haystack === needle;
}

// The JSON text a jsonb column stores for a value bound as a query
// parameter. pg-boss's drivers pass a string through as JSON text and send
// anything else as JSON (node_modules/pg/lib/utils.js:79, 92); PGlite's
// json serializer writes a bigint as its string (@electric-sql/pglite
// 0.5.8 src/types.ts:106-114). The text travels as UTF-8, a raw lone
// surrogate as U+FFFD, as node:sqlite binds it too. Postgres's jsonb input
// then rejects text that is not JSON and the first escape it cannot store.
export function parameter(value: unknown): string {
  const serialized =
    typeof value === 'string'
      ? value
      : stringify(value, (_, item) =>
          typeof item === 'bigint' ? item.toString() : item,
        );
  if (serialized === undefined) {
    throw new DatabaseError('invalid input syntax for type json', '22P02');
  }
  try {
    JSON.parse(serialized);
  } catch {
    throw new DatabaseError('invalid input syntax for type json', '22P02');
  }
  assertEscapes(serialized);
  return serialized;
}

// JSON.stringify, which gives undefined for a value that JSON cannot hold,
// such as a function; its type in TypeScript leaves the undefined out.
export function stringify(
  value: unknown,
  replacer?: (key: string, item: unknown) => unknown,
): string | undefined {
  return JSON.stringify(value, replacer);
}

// Postgres's JSON lexer reads the \u escapes in text order and refuses the
// first one a stored value cannot hold: \u0000 (22P05), or a surrogate
// escape that is not a high one immediately followed by a low one (22P02).
export function assertEscapes(text: string): void {
  const refused = refusedEscape(text);
  if (refused !== undefined) {
    throw refused;
  }
}

function refusedEscape(text: string): DatabaseError | undefined {
  const invalid = new DatabaseError(
    'invalid input syntax for type json',
    '22P02',
  );
  let pairEndsAt: number | undefined;
  for (const escape of text.matchAll(/\\(?:u([0-9a-fA-F]{4})|[^u])/g)) {
    const code =
      escape[1] === undefined ? undefined : Number.parseInt(escape[1], 16);
    const low = code !== undefined && code >= 0xdc00 && code <= 0xdfff;
    if (pairEndsAt !== undefined) {
      if (!low || escape.index !== pairEndsAt) {
        return invalid;
      }
      pairEndsAt = undefined;
      continue;
    }
    if (code === 0) {
      return new DatabaseError('unsupported Unicode escape sequence', '22P05');
    }
    if (low) {
      return invalid;
    }
    if (code !== undefined && code >= 0xd800 && code <= 0xdbff) {
      pairEndsAt = escape.index + escape[0].length;
    }
  }
  return pairEndsAt === undefined ? undefined : invalid;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
