import { RefusedDataError } from '../refused-data-error.ts';
import { QrelsCase } from './qrels-case.ts';

/**
 * Query relevance judgments: for each query, the whole-number grade of each
 * judged document (trec_eval get_qrels.c, ranx Qrels). A grade below 0 is in
 * the pool but unjudged.
 */
export class Qrels {
  readonly queries: ReadonlySet<string>;
  readonly #cases: ReadonlyMap<string, QrelsCase>;

  constructor(grades: ReadonlyMap<string, ReadonlyMap<string, number>>) {
    if (grades.size === 0)
      throw new RefusedDataError('Qrels hold one query or more, not none');
    const cases = new Map<string, QrelsCase>();
    for (const [query, documents] of grades) {
      if (documents.size === 0)
        throw new RefusedDataError(
          `The query "${query}" of the qrels has one judged document or more, not none`,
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
