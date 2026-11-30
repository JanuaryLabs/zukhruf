// The CPython 3.12 algorithms whose results MTEB depends on.
import { PYTHON_SPACE, compareStrings } from '@zukhruf/python';

// round(value, digits). CPython rounds the exact binary value of the float to
// the nearest decimal with the given digits, a tie to the even digit, and
// returns the float nearest to that decimal.
export function pythonRound(value: number, digits: number): number {
  if (!Number.isFinite(value) || value === 0) return value;
  const [mantissa, exponent] = exactBinary(Math.abs(value));
  const scaled = mantissa * 10n ** BigInt(digits);
  let rounded: bigint;
  if (exponent >= 0) rounded = scaled << BigInt(exponent);
  else {
    const divisor = 1n << BigInt(-exponent);
    const quotient = scaled / divisor;
    const twiceRemainder = (scaled % divisor) * 2n;
    rounded =
      twiceRemainder > divisor ||
      (twiceRemainder === divisor && quotient % 2n === 1n)
        ? quotient + 1n
        : quotient;
  }
  const result = Number(`${rounded}e-${digits}`);
  return value < 0 ? -result : result;
}

// round(value) of a float: the nearest integer, a tie to the even one.
export function pythonRoundToInteger(value: number): number {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction > 0.5) return floor + 1;
  if (fraction < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

// A (score, id) tuple. Python compares tuples item by item.
export type ScoredId = readonly [score: number, id: string];

export function compareScoredIds(left: ScoredId, right: ScoredId): number {
  if (left[0] < right[0]) return -1;
  if (left[0] > right[0]) return 1;
  return compareStrings(left[1], right[1]);
}

// sorted(scores.items(), key=lambda item: (item[1], item[0]), reverse=True):
// the best score first, and of equal scores the greatest id first.
export function rankByScore(
  scores: ReadonlyMap<string, number>,
): [id: string, score: number][] {
  return [...scores]
    .map(([id, score]): ScoredId => [score, id])
    .sort((left, right) => compareScoredIds(right, left))
    .map(([score, id]) => [id, score]);
}

// The message of the ValueError of zip(*iterables, strict=True) for
// iterables of these lengths, or null when the lengths are equal. CPython
// names the first argument after the first that is shorter or longer than
// the arguments before it.
export function zipStrictMismatch(lengths: readonly number[]): string | null {
  const [first = 0, ...rest] = lengths;
  const shortest = Math.min(first, ...rest);
  const shorter = rest.findIndex((length) => length === shortest) + 1;
  const longer = rest.findIndex((length) => length > shortest) + 1;
  const [index, relation] =
    first > shortest ? [shorter, 'shorter'] : [longer, 'longer'];
  if (index === 0) return null;
  const before = index === 1 ? ' 1' : `s 1-${index}`;
  return `zip() argument ${index + 1} is ${relation} than argument${before}`;
}

// The exact value of a positive finite double: mantissa * 2^exponent.
function exactBinary(value: number): [mantissa: bigint, exponent: number] {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const biased = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & 0xfffffffffffffn;
  return biased === 0
    ? [fraction, -1074]
    : [fraction | (1n << 52n), biased - 1075];
}

// isinstance(value, dict): an object that is not an array, a Map, a Date or another class instance.
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// repr(text): single quotes, or double quotes when the text has a single
// quote and no double quote; a backslash, the quote, \t, \n and \r escaped;
// other ASCII control characters as \xhh, and the characters that
// str.isprintable() rejects as \xhh, \uhhhh or \Uhhhhhhhh.
export function pythonStrRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let body = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === quote || char === '\\') body += `\\${char}`;
    else if (char === '\t') body += '\\t';
    else if (char === '\n') body += '\\n';
    else if (char === '\r') body += '\\r';
    else if (code < 0x20 || code === 0x7f)
      body += `\\x${code.toString(16).padStart(2, '0')}`;
    else if (code < 0x7f || !NOT_PRINTABLE.test(char)) body += char;
    else if (code <= 0xff) body += `\\x${code.toString(16).padStart(2, '0')}`;
    else if (code <= 0xffff) body += `\\u${code.toString(16).padStart(4, '0')}`;
    else body += `\\U${code.toString(16).padStart(8, '0')}`;
  }
  return `${quote}${body}${quote}`;
}

// The characters that str.isprintable() rejects: the Unicode categories Cc,
// Cf, Cs, Co, Cn, Zl, Zp and Zs, but the space.
const NOT_PRINTABLE = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]$/u;

const PYTHON_STRIP = new RegExp(
  `^[${PYTHON_SPACE}]+|[${PYTHON_SPACE}]+$`,
  'gu',
);

// text.strip().
export function pythonStrip(text: string): string {
  return text.replace(PYTHON_STRIP, '');
}

// A run of Unicode decimal digits, with one underscore between two digits.
const DIGIT_PART = String.raw`\p{Nd}(?:_?\p{Nd})*`;
const PYTHON_FLOAT = new RegExp(
  `^[${PYTHON_SPACE}]*([+-]?(?:(?:${DIGIT_PART}(?:\\.(?:${DIGIT_PART})?)?|\\.${DIGIT_PART})(?:[eE][+-]?${DIGIT_PART})?|inf(?:inity)?|nan))[${PYTHON_SPACE}]*$`,
  'iu',
);

// float(text), or undefined where float raises ValueError.
export function pythonFloat(text: string): number | undefined {
  const literal = PYTHON_FLOAT.exec(text)?.[1];
  if (literal === undefined) return undefined;
  const lower = literal.toLowerCase();
  const negative = lower.startsWith('-');
  if (lower.endsWith('inf') || lower.endsWith('infinity'))
    return negative ? -Infinity : Infinity;
  if (lower.endsWith('nan')) return NaN;
  return Number(asciiDigits(literal).replaceAll('_', ''));
}

// Each Unicode decimal digit as its ASCII digit. The digits of a script are
// ten consecutive code points from 0 to 9, and runs of them can follow each
// other, as the mathematical digits do.
export function asciiDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0) ?? 0;
    let start = code;
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start -= 1;
    return String((code - start) % 10);
  });
}
