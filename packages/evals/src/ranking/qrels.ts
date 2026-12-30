import { EmptyQrelsError, RefusedValueError } from '../refused-data-error.ts';
import { NON_EMPTY } from './empty-id.ts';
import { QrelsCase } from './qrels-case.ts';
import { WHOLE_GRADE } from './whole-grade.ts';

/**
 * Query relevance judgments: for each query, the grade of each judged document
 * (trec_eval get_qrels.c, ranx Qrels). A grade is a safe integer (ranking ADR
 * 0007), and one below 0 is in the pool but unjudged. An id is never the empty
 * string (ranking ADR 0029).
 */
export class Qrels {
  readonly queries: ReadonlySet<string>;
  readonly #cases: ReadonlyMap<string, QrelsCase>;

  constructor(grades: ReadonlyMap<string, ReadonlyMap<string, number>>) {
    if (grades.size === 0) throw new EmptyQrelsError();
    const cases = new Map<string, QrelsCase>();
    for (const [query, documents] of grades) {
      if (query === '')
        throw new RefusedValueError({
          what: 'a query id of the qrels',
          expected: NON_EMPTY,
          given: query,
        });
      if (documents.size === 0) throw new EmptyQrelsError({ id: query });
      if (documents.has(''))
        throw new RefusedValueError({
          what: `a document id of the query "${query}" of the qrels`,
          expected: NON_EMPTY,
          given: '',
        });
      for (const [document, grade] of documents)
        if (!Number.isSafeInteger(grade))
          throw new RefusedValueError({
            what: `the grade of "${document}" for the query "${query}"`,
            expected: WHOLE_GRADE,
            given: grade,
          });
      cases.set(
        query,
        new QrelsCase({ expected: new Map(documents), weight: 1 }),
      );
    }
    this.#cases = cases;
    this.queries = new Set(cases.keys());
  }

  /** The case of the query that `RankingComparer` scores, with the weight 1. */
  case(query: string): QrelsCase {
    const found = this.#cases.get(query);
    if (found === undefined)
      throw new RangeError(`The qrels hold no query "${query}"`);
    return found;
  }
}
