import { isJsonObject } from '../json/is-json-object.ts';
import { parseJson } from '../json/parse-json.ts';
import { RefusedDataError } from '../refused-data-error.ts';
import type { QrelsFormat } from './qrels-format.ts';
import { Qrels } from './qrels.ts';
import { valueText } from './row.ts';
import { WHOLE_GRADE } from './whole-grade.ts';

/** ranx's qrels JSON, `{ query: { document: grade } }`. */
export class JsonQrels implements QrelsFormat {
  parse(text: string): Qrels {
    const value = parseJson(text, ({ message }) => `not JSON: ${message}`);
    if (!isJsonObject(value))
      throw new RefusedDataError(
        `the qrels are an object of queries, not ${JSON.stringify(value)}`,
      );
    const grades = new Map<string, Map<string, number>>();
    for (const [query, documents] of Object.entries(value)) {
      if (!isJsonObject(documents))
        throw new RefusedDataError(
          `the judgments of the query "${query}" are an object of documents, not ${JSON.stringify(documents)}`,
        );
      const judged = new Map<string, number>();
      for (const [document, grade] of Object.entries(documents)) {
        if (typeof grade !== 'number')
          throw new RefusedDataError(
            `the grade of "${document}" for the query "${query}" is ${WHOLE_GRADE}, not ${valueText(grade)}`,
          );
        judged.set(document, grade);
      }
      grades.set(query, judged);
    }
    return new Qrels(grades);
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
