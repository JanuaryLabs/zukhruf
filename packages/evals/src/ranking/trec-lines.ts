// trec_eval splits a line on C's isspace (get_qrels.c:230-281,
// get_trec_results.c:363-420).
const TREC_SPACE = /[ \t\n\v\f\r]+/;
const BYTE_ORDER_MARK = String.fromCodePoint(0xfeff);

// A number as both trec_eval's strtod and Python's float(), the reader of
// pytrec_eval, ranx, ir_measures and trectools, read it whole: a decimal
// number with an optional sign, fraction and exponent. strtod also reads hex,
// and float() also reads underscores, and each of them reads the other's form
// otherwise or not at all.
export const DECIMAL =
  /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/** A line of a TREC file that holds fields: its number from 1, its text and its fields. */
export type TrecLine = {
  readonly number: number;
  readonly text: string;
  readonly fields: readonly string[];
};

// The lines of a TREC qrels or run file as trec_eval reads them: split on
// any white space, CRLF too, with blank lines and lines that start with #
// skipped. trec_eval's main branch (5a3423cf) skips a UTF-8 byte order mark
// (input_utils.c:224-233) for both files.
export function* trecLines(text: string): Generator<TrecLine> {
  const lines = (text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text).split(
    '\n',
  );
  for (const [index, line] of lines.entries()) {
    const fields = line.split(TREC_SPACE).filter((field) => field !== '');
    const [first] = fields;
    if (first === undefined || first.startsWith('#')) continue;
    yield { number: index + 1, text: line, fields };
  }
}

// Each character that a TREC reader splits on: trec_eval's isspace, and
// Python's str.isspace of pytrec_eval's, ranx's and ir_measures' split(),
// which also holds U+001C to U+001F, U+0085 and the Unicode spaces.
export function holdsTrecSpace(text: string): boolean {
  const codePoints = Array.from(text);
  return codePoints.some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (
      /\s/u.test(character) || (code >= 0x1c && code <= 0x1f) || code === 0x85
    );
  });
}

// An id as a TREC writer writes it: a reader could not read back an id that
// is empty or holds white space.
export function trecId(id: string): string {
  if (id === '' || holdsTrecSpace(id))
    throw new RangeError(
      `A TREC file cannot hold the id ${JSON.stringify(id)}: a reader splits a line on white space`,
    );
  return id;
}
