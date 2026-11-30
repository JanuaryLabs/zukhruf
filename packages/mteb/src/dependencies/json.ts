import type { JsonData } from '@zukhruf/python';

import { isPlainObject } from './python.ts';

// The JSON that MTEB writes with Python's json module: it writes NaN and
// Infinity as bare tokens and escapes every character outside ASCII.
//
// A TypeScript number does not say whether Python held an int or a float, so
// an integral number is written as an int: Python writes 1.0, this module 1.
// Python reads both back as the same number.

// The value as the JSON data that MTEB hands to json.dumps: a safe integer is
// an int, any other number (also -0) a float, a bigint an int, a plain object
// or a Map a dict whose keys are strings, and an array a list. An object
// leaves out its undefined members. A value that JSON has no form for
// throws the TypeError of json.dumps.
export function toJsonData(value: unknown): JsonData {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && !Object.is(value, -0)
      ? BigInt(value)
      : value;
  if (typeof value === 'bigint' || typeof value === 'string') return value;
  if (Array.isArray(value))
    return value.map((item: unknown) => toJsonData(item));
  if (value instanceof Map)
    return new Map(
      [...value].map(([key, item]: [unknown, unknown]) => [
        String(key),
        toJsonData(item),
      ]),
    );
  if (isPlainObject(value))
    return new Map(
      Object.entries(value).flatMap(([key, item]): [string, JsonData][] =>
        item === undefined ? [] : [[key, toJsonData(item)]],
      ),
    );
  throw new TypeError(
    `Object of type ${typeName(value)} is not JSON serializable`,
  );
}

function typeName(value: unknown): string {
  if (value instanceof Date) return 'datetime';
  if (typeof value === 'object' && value !== null)
    return value.constructor.name;
  return typeof value;
}
