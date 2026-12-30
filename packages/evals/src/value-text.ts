import { inspect } from 'node:util';

// typescript-eslint reads the libs of TypeScript 6, which lack JSON.rawJSON, so
// its type is written here; TypeScript 7 checks it against its own lib.
const json: { rawJSON(text: string): unknown } = JSON;

// JSON.stringify throws on a bigint, which a parquet INT64 gives. This replacer
// writes its digits, and no quotes, which would show it as a string.
function bigints(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? json.rawJSON(value.toString()) : value;
}

// A value as a refusal shows it. JSON has no NaN and no Infinity, and gives
// null for them. JSON.stringify throws on a value that has no JSON, such as a
// cycle, and on one nested deeper than the stack, which JSON.parse reads;
// inspect shows both, on one line.
export function valueText(value: unknown): string {
  if (typeof value === 'number') return String(value);
  try {
    return JSON.stringify(value, bigints);
  } catch {
    return inspect(value, { breakLength: Infinity, compact: true });
  }
}

export function oneOfWords(words: readonly string[]): string {
  return `one of ${words.map((word) => JSON.stringify(word)).join(', ')}`;
}
