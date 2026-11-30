import { type JsonData, loadsJson, toJsonParseValue } from '@zukhruf/python';

import { isPlainObject } from '../dependencies/python.ts';

// The JSON of MTEB's files. MTEB writes a TaskResult, model_meta.json and
// run_settings.jsonl with Python's json module, and a ModelResult and a
// BenchmarkResults with pydantic's model_dump_json. The two differ: the json
// module writes NaN and Infinity as bare tokens and escapes every character
// outside ASCII; pydantic writes NaN as null and keeps the characters.
//
// A TypeScript number does not say whether Python held an int or a float, so
// an integral number is written as an int: Python writes 1.0, this module 1.
// Python reads both back as the same number.

// The value as the JSON data that MTEB hands to json.dumps: a safe integer is
// an int, any other number (also -0) a float, a bigint an int, a plain object
// or a Map a dict whose keys are strings, and an array a list. An object
// leaves out its undefined members. A value that JSON has no form for goes
// through fallback once, as json.dumps(..., default=fallback) does: MTEB
// passes str.
export function toJsonData(
  value: unknown,
  fallback?: (value: unknown) => unknown,
): JsonData {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && !Object.is(value, -0)
      ? BigInt(value)
      : value;
  if (typeof value === 'bigint' || typeof value === 'string') return value;
  if (Array.isArray(value))
    return value.map((item: unknown) => toJsonData(item, fallback));
  if (value instanceof Map)
    return new Map(
      [...value].map(([key, item]: [unknown, unknown]) => [
        String(key),
        toJsonData(item, fallback),
      ]),
    );
  if (isPlainObject(value))
    return new Map(
      Object.entries(value).flatMap(([key, item]): [string, JsonData][] =>
        item === undefined ? [] : [[key, toJsonData(item, fallback)]],
      ),
    );
  if (fallback === undefined)
    throw new TypeError(
      `Object of type ${typeName(value)} is not JSON serializable`,
    );
  return toJsonData(fallback(value));
}

function typeName(value: unknown): string {
  if (value instanceof Date) return 'datetime';
  if (typeof value === 'object' && value !== null)
    return value.constructor.name;
  return typeof value;
}

// model_dump_json(indent=2): NaN and the infinities are null, a Date is an
// ISO string, and the characters stay as they are.
export function pydanticJsonDumps(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, item: unknown) =>
      item instanceof Map ? Object.fromEntries(item) : item,
    2,
  );
}

// json.loads: JSON with the NaN, Infinity and -Infinity tokens of Python's
// json module, as plain JavaScript for the classes of this package: each dict
// an object and each int a number.
export function pythonJsonLoads(text: string): unknown {
  return toJsonParseValue(loadsJson(text));
}
