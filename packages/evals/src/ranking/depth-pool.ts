import { Pool } from './pool.ts';
import type { Run } from './run.ts';
import type { TestCollection } from './test-collection.ts';

// The grade of a pooled pair that no one judged: trec_eval reads every
// negative grade as in the pool but not judged (ranking ADR 0004).
const UNJUDGED = -1;

/**
 * TREC's depth-k pool (trectools' `TrecPoolMaker.make_pool(runs,
 * strategy="topX")`): for each query of the collection, the union of each
 * run's first `depth` documents in trec_eval's order.
 */
export class DepthPool {
  readonly #depth: number;

  constructor({ depth }: { readonly depth: number }) {
    if (!Number.isInteger(depth) || depth < 1)
      throw new RangeError(
        `The depth of a pool is a whole number of 1 or more, not ${depth}`,
      );
    this.#depth = depth;
  }

  /**
   * A pair that the collection's qrels grade keeps its grade, and a pair
   * that they do not grade gets -1. A query that no run answers has no
   * entry.
   */
  pool(collection: TestCollection, runs: readonly Run[]): Pool {
    const repeated = Map.groupBy(
      runs.map((run) => run.name),
      (name) => name,
    )
      .entries()
      .filter(([, group]) => group.length > 1)
      .map(([name]) => `"${name}"`)
      .toArray();
    if (repeated.length > 0)
      throw new TypeError(
        `Each run of a pool has its own name, but ${repeated.join(', ')} repeats`,
      );
    const qrels = new Map<string, ReadonlyMap<string, number>>();
    for (const query of collection.queries.keys()) {
      const judged = collection.qrels.case(query).expected;
      const grades = new Map<string, number>();
      for (const run of runs) {
        if (!run.queries.has(query)) continue;
        // With ignoreIdenticalIds, RelevanceEvaluator drops the query's own
        // document before any measure (BEIR's ignore_identical_ids), so the
        // pool drops it too: no grade is paid for a query against itself,
        // and the document that moves up into the top depth is pooled.
        const ranked = run.ranked(query);
        const documents = collection.ignoreIdenticalIds
          ? ranked.filter(({ id }) => id !== query)
          : ranked;
        for (const { id } of documents.slice(0, this.#depth))
          if (!grades.has(id)) grades.set(id, judged.get(id) ?? UNJUDGED);
      }
      if (grades.size > 0) qrels.set(query, grades);
    }
    return new Pool(qrels);
  }
}
