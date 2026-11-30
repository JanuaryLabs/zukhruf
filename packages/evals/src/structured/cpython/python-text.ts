import { type JsonData, dumpsJson, floatRepr } from '@zukhruf/python';

// json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
// of CPython: the canonical text that evaluate.py compares for a perfect
// response.
export function canonicalJson(value: JsonData): string {
  return dumpsJson(value, {
    sortKeys: true,
    separators: [',', ':'],
    ensureAscii: false,
  });
}

// str() of a scalar: an int as its digits, a float as its repr, a str as it
// is. None and bool are named by the caller, as evaluate.py does.
export function pythonStr(value: bigint | number | string): string {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return floatRepr(value);
  return value;
}
