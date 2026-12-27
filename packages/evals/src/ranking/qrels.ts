import { RefusedDataError } from '../refused-data-error.ts';
import { emptyId } from './empty-id.ts';
import { QrelsCase } from './qrels-case.ts';
import { valueText } from './row.ts';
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
    if (grades.size === 0)
      throw new RefusedDataError('the qrels hold one query or more, not none');
    const cases = new Map<string, QrelsCase>();
    for (const [query, documents] of grades) {
      if (query === '')
        throw new RefusedDataError(emptyId('a query id of the qrels'));
      if (documents.size === 0)
        throw new RefusedDataError(
          `the query "${query}" of the qrels has one judged document or more, not none`,
        );
      if (documents.has(''))
        throw new RefusedDataError(
          emptyId(`a document id of the query "${query}" of the qrels`),
        );
      for (const [document, grade] of documents)
        if (!Number.isSafeInteger(grade))
          throw new RefusedDataError(
            `the grade of "${document}" for the query "${query}" is ${WHOLE_GRADE}, not ${valueText(grade)}`,
          );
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
