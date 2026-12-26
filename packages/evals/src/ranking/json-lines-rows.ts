import { isJsonObject } from '../json/is-json-object.ts';
import { parseJson } from '../json/parse-json.ts';
import { RefusedDataError } from '../refused-data-error.ts';
import { Row } from './row.ts';

/**
 * The row of a line of JSON Lines, which `where` names, such as `Line 2 of
 * corpus.jsonl`. A line that is not a JSON object, a blank one too, is a
 * RefusedDataError that starts with `where`.
 */
export function parseRow(where: string, line: string): Row {
  const value = parseJson(
    line,
    () => `${where} is not JSON: ${JSON.stringify(line)}`,
  );
  if (!isJsonObject(value))
    throw new RefusedDataError(
      `${where} is a JSON object, not ${JSON.stringify(value)}`,
    );
  return new Row(where, value);
}

/**
 * The rows of JSON Lines text, each named by its line: a newline ends the
 * last line and starts no line of its own, and any other line that is not a
 * JSON object is refused.
 */
export function* textRows(text: string, name: string): Generator<Row> {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const [index, line] of lines.entries())
    yield parseRow(`Line ${index + 1} of ${name}`, line);
}
