import { compareStrings } from './compare-strings.ts';
import { floatRepr } from './float-repr.ts';
import type { JsonData } from './json-data.ts';

// The keyword arguments of json.dumps, each under the name of the package:
// indent, separators, sort_keys, ensure_ascii and allow_nan. A missing one has
// the default of CPython.
export interface DumpsOptions {
  readonly indent?: number | string;
  readonly separators?: readonly [item: string, key: string];
  readonly sortKeys?: boolean;
  readonly ensureAscii?: boolean;
  readonly allowNan?: boolean;
}

// The escapes that json.dumps writes in short form (encoder.py:21-29); it
// writes any other escaped character as \u and four lowercase hex digits.
const SHORT: Readonly<Record<string, string>> = {
  '\\': '\\\\',
  '"': '\\"',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

// With ensure_ascii, each UTF-16 code unit outside ' ' to '~' is escaped, so a
// character above U+FFFF is a surrogate pair and U+007F is escaped too
// (encoder.py:19, 49-68). Without it, only the control characters, the quote
// and the backslash are, and a lone surrogate stays as it is (encoder.py:18).
// A code unit below ' ' is one that is not from ' ' to U+FFFF.
const ASCII = /[^\x20-\x7e]|[\\"]/g;
const RAW = /[^\x20-\uffff]|[\\"]/g;

// json.dumps of CPython 3.12 (Lib/json/encoder.py and _json.c). A dict keeps
// the order of its Map, or sorts its keys by code point with sortKeys
// (encoder.py:353-354). A float is its repr(), and NaN, Infinity and -Infinity
// are tokens, or a RangeError without allowNan, as Python raises a ValueError
// (encoder.py:224-242). An int of more than 4300 digits throws a RangeError. A
// list or a dict that holds itself throws a TypeError; one that two places
// hold is written in each place, as Python removes its marker on the way out
// (encoder.py:282-286, 331-332).
export function dumpsJson(value: JsonData, options: DumpsOptions = {}): string {
  const quote = (text: string) =>
    `"${text.replaceAll(options.ensureAscii === false ? RAW : ASCII, escape)}"`;
  const indent = indentOf(options.indent);
  // Under indent the item separator is ',', so no line ends in a space
  // (encoder.py:154-157).
  const [itemSeparator, keySeparator] =
    options.separators ?? (indent === undefined ? [', ', ': '] : [',', ': ']);
  // An empty list or dict is [] or {}; under indent each item is on its own
  // line, one indent deeper than its container (encoder.py:288-292, 327-329).
  const container = (
    open: string,
    parts: readonly string[],
    close: string,
    level: number,
  ): string => {
    if (parts.length === 0) return open + close;
    if (indent === undefined) return open + parts.join(itemSeparator) + close;
    const inner = `\n${indent.repeat(level + 1)}`;
    return `${open}${inner}${parts.join(itemSeparator + inner)}\n${indent.repeat(level)}${close}`;
  };
  const float = (number: number): string => {
    if (Number.isFinite(number)) return floatRepr(number);
    if (options.allowNan === false)
      throw new RangeError(
        `Out of range float values are not JSON compliant: ${floatRepr(number)}`,
      );
    if (Number.isNaN(number)) return 'NaN';
    return number > 0 ? 'Infinity' : '-Infinity';
  };
  const markers = new Set<JsonData[] | Map<string, JsonData>>();
  const write = (item: JsonData, level: number): string => {
    if (item === null) return 'null';
    if (typeof item === 'boolean') return String(item);
    if (typeof item === 'bigint') return int(item);
    if (typeof item === 'number') return float(item);
    if (typeof item === 'string') return quote(item);
    if (markers.has(item)) throw new TypeError('Circular reference detected');
    markers.add(item);
    const text = Array.isArray(item) ? list(item, level) : dict(item, level);
    markers.delete(item);
    return text;
  };
  const list = (item: JsonData[], level: number): string =>
    container(
      '[',
      item.map((member) => write(member, level + 1)),
      ']',
      level,
    );
  const dict = (item: Map<string, JsonData>, level: number): string => {
    const members = options.sortKeys
      ? [...item].toSorted(([left], [right]) => compareStrings(left, right))
      : [...item];
    return container(
      '{',
      members.map(
        ([key, member]) => quote(key) + keySeparator + write(member, level + 1),
      ),
      '}',
      level,
    );
  };
  return write(value, 0);
}

function escape(char: string): string {
  return (
    SHORT[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

// Python indents with ' ' * indent (encoder.py:275-276): a negative int gives
// '', which still puts each item on its own line, and a float raises.
function indentOf(indent: number | string | undefined): string | undefined {
  if (typeof indent !== 'number') return indent;
  if (!Number.isInteger(indent))
    throw new TypeError("can't multiply sequence by non-int of type 'float'");
  return ' '.repeat(Math.max(indent, 0));
}

// Python 3.11 and later refuse to write an int of more than this many digits
// (sys.int_info.default_max_str_digits); the sign is not a digit.
const maxIntDigits = 4300;

// repr() of an int, as int.__repr__ that encoder.py calls (encoder.py:272).
function int(value: bigint): string {
  const digits = String(value);
  if (digits.replace('-', '').length > maxIntDigits)
    throw new RangeError(
      `Exceeds the limit (${maxIntDigits} digits) for integer string conversion; use sys.set_int_max_str_digits() to increase the limit`,
    );
  return digits;
}
