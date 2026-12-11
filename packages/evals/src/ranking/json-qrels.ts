import type { QrelsFormat } from './qrels-format.ts';
import { Qrels } from './qrels.ts';

/** ranx's qrels JSON, `{ query: { document: grade } }`. */
export class JsonQrels implements QrelsFormat {
  parse(text: string): Qrels {
    const value: unknown = JSON.parse(text);
    if (!isObject(value))
      throw new TypeError(
        `ranx's qrels JSON is an object of queries, not ${JSON.stringify(value)}`,
      );
    const grades = new Map<string, Map<string, number>>();
    for (const [query, documents] of Object.entries(value)) {
      if (!isObject(documents))
        throw new TypeError(
          `The judgments of the query "${query}" are an object of documents, not ${JSON.stringify(documents)}`,
        );
      const judged = new Map<string, number>();
      for (const [document, grade] of Object.entries(documents)) {
        if (typeof grade !== 'number')
          throw new TypeError(
            `The grade of "${document}" is a whole number, not ${JSON.stringify(grade)}`,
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

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
