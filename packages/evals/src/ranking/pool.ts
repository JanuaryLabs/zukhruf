import { isJudged } from './ranking.ts';

/** One query and one document of a pool: a pair that a judge grades. */
export type Pair = { readonly query: string; readonly document: string };

/**
 * The pairs of a depth-k pool, with their grades as qrels: query → document
 * → grade. A grade below 0 is in the pool but not judged (ranking ADR 0004),
 * a pair to grade; a pair outside the pool is absent. A pool with no pair is
 * a pool too, which `Qrels` refuses, so a pool holds the map.
 */
export class Pool {
  readonly qrels: ReadonlyMap<string, ReadonlyMap<string, number>>;

  constructor(qrels: ReadonlyMap<string, ReadonlyMap<string, number>>) {
    this.qrels = qrels;
  }

  get pairs(): number {
    return this.qrels
      .values()
      .reduce((total, grades) => total + grades.size, 0);
  }

  get toGrade(): number {
    let count = 0;
    for (const grades of this.qrels.values())
      for (const grade of grades.values()) if (!isJudged(grade)) count++;
    return count;
  }

  get judged(): number {
    return this.pairs - this.toGrade;
  }

  /**
   * The pairs that a judging asks about: `'to-grade'` (each grade below 0),
   * `'graded'` (0 or more) or the given list, which must be pairs of the
   * pool.
   */
  select(which: 'to-grade' | 'graded' | readonly Pair[]): Pair[] {
    if (typeof which !== 'string') {
      for (const { query, document } of which)
        if (this.qrels.get(query)?.has(document) !== true)
          throw new TypeError(
            `The listed pair of query ${query} and document ${document} is not in the pool`,
          );
      return [...which];
    }
    const chosen: Pair[] = [];
    for (const [query, grades] of this.qrels)
      for (const [document, grade] of grades)
        if (which === 'graded' ? isJudged(grade) : !isJudged(grade))
          chosen.push({ query, document });
    return chosen;
  }
}
