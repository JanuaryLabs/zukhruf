import { isJsonObject } from '../json/is-json-object.ts';
import { parseJson } from '../json/parse-json.ts';
import { RefusedValueError } from '../refused-data-error.ts';
import type { QrelsFormat } from './qrels-format.ts';
import { Qrels } from './qrels.ts';
import { WHOLE_GRADE } from './whole-grade.ts';

/** ranx's qrels JSON, `{ query: { document: grade } }`. */
export class JsonQrels implements QrelsFormat {
  parse(text: string): Qrels {
    const value = parseJson(text);
    if (!isJsonObject(value))
      throw new RefusedValueError({
        what: 'the qrels',
        verb: 'are',
        expected: 'an object of queries',
        given: value,
      });
    const grades = new Map<string, Map<string, number>>();
    for (const [query, documents] of Object.entries(value)) {
      if (!isJsonObject(documents))
        throw new RefusedValueError({
          what: `the judgments of the query "${query}"`,
          verb: 'are',
          expected: 'an object of documents',
          given: documents,
        });
      const judged = new Map<string, number>();
      for (const [document, grade] of Object.entries(documents)) {
        if (typeof grade !== 'number')
          throw new RefusedValueError({
            what: `the grade of "${document}" for the query "${query}"`,
            expected: WHOLE_GRADE,
            given: grade,
          });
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
