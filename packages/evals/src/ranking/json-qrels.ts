import { isJsonObject } from '../json/is-json-object.ts';
import { parseJson } from '../json/parse-json.ts';
import { RefusedDataError } from '../refused-data-error.ts';
import type { QrelsFormat } from './qrels-format.ts';
import { Qrels } from './qrels.ts';

/** ranx's qrels JSON, `{ query: { document: grade } }`. */
export class JsonQrels implements QrelsFormat {
  parse(text: string): Qrels {
    return parseJsonQrels(text, "ranx's qrels JSON");
  }

  /** The JSON with a 2-space indent, ending with a newline. */
  stringify(qrels: Qrels): string {
    const object = Object.fromEntries(
      [...qrels.queries].map((query) => [
        query,
        Object.fromEntries(qrels.case(query).expected),
      ]),
    );
    return `${JSON.stringify(object, null, 2)}\n`;
  }
}

/** The qrels in ranx's JSON; `name` names text that is not JSON in its error. */
export function parseJsonQrels(text: string, name: string): Qrels {
  const value = parseJson(
    text,
    ({ message }) => `${name} is not JSON: ${message}`,
  );
  if (!isJsonObject(value))
    throw new RefusedDataError(
      `ranx's qrels JSON is an object of queries, not ${JSON.stringify(value)}`,
    );
  const grades = new Map<string, Map<string, number>>();
  for (const [query, documents] of Object.entries(value)) {
    if (!isJsonObject(documents))
      throw new RefusedDataError(
        `The judgments of the query "${query}" are an object of documents, not ${JSON.stringify(documents)}`,
      );
    const judged = new Map<string, number>();
    for (const [document, grade] of Object.entries(documents)) {
      if (typeof grade !== 'number')
        throw new RefusedDataError(
          `The grade of "${document}" is a whole number, not ${JSON.stringify(grade)}`,
        );
      judged.set(document, grade);
    }
    grades.set(query, judged);
  }
  return new Qrels(grades);
}
