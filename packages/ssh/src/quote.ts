const printable = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]$/u;

const named: Readonly<Record<string, string>> = {
  '\u0007': String.raw`\a`,
  '\b': String.raw`\b`,
  '\f': String.raw`\f`,
  '\n': String.raw`\n`,
  '\r': String.raw`\r`,
  '\t': String.raw`\t`,
  '\v': String.raw`\v`,
};

/**
 * `text` in double quotes, with Go's escapes: Go's strconv.Quote, which `%q`
 * gives (src/strconv/quote.go appendEscapedRune). A character that Go's
 * unicode.IsPrint refuses (a letter, mark, number, punctuation, symbol or
 * the ASCII space passes) is escaped.
 */
export function quote(text: string): string {
  let quoted = '"';
  for (const character of text) {
    quoted += escape(character);
  }
  return `${quoted}"`;
}

function escape(character: string): string {
  if (character === '"' || character === '\\') return `\\${character}`;
  if (printable.test(character)) return character;
  const name = named[character];
  if (name !== undefined) return name;
  const code = character.codePointAt(0) ?? 0;
  if (code < 0x20 || code === 0x7f) {
    return `\\x${code.toString(16).padStart(2, '0')}`;
  }
  if (code < 0x10000) return `\\u${code.toString(16).padStart(4, '0')}`;
  return `\\U${code.toString(16).padStart(8, '0')}`;
}
