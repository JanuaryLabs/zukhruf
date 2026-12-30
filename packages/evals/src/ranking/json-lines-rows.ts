import { isJsonObject } from '../json/is-json-object.ts';
import { parseJson } from '../json/parse-json.ts';
import { RefusedDataError } from '../refused-data-error.ts';
import { Row } from './row.ts';

/**
 * The row of a line of JSON Lines, whose place is `where`, such as
 * `corpus.jsonl: line 2`, or `line 2` for text with no file. A line that is
 * not a JSON object, a blank one too, is a RefusedDataError that starts with
 * `where` and a colon.
 */
export function parseRow(where: string, line: string): Row {
  const value = parseJson(
    line,
    () => `${where}: not JSON: ${JSON.stringify(line)}`,
  );
  if (!isJsonObject(value))
    throw new RefusedDataError(
      `a line is a JSON object, not ${JSON.stringify(value)}`,
      { where },
    );
  return new Row(where, value);
}

/**
 * The rows of JSON Lines text, each named by its line: a newline ends the
 * last line and starts no line of its own, and any other line that is not a
 * JSON object is refused.
 */
export function* textRows(text: string): Generator<Row> {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const [index, line] of lines.entries())
    yield parseRow(`line ${index + 1}`, line);
}
