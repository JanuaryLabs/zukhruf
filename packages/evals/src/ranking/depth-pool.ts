import { Pool } from './pool.ts';
import type { Run } from './run.ts';
import { TopicsWithQrels } from './topics-with-qrels.ts';
import type { Topics } from './topics.ts';

// The grade of a pooled pair that no one judged: trec_eval reads every
// negative grade as in the pool but not judged (ranking ADR 0004).
const UNJUDGED = -1;
// The human grades of a query that no qrels judge.
const NONE: ReadonlyMap<string, number> = new Map();

/**
 * TREC's depth-k pool (trectools' `TrecPoolMaker.make_pool(runs,
 * strategy="topX")`): for each query of the topics, the union of each run's
 * first `depth` documents in trec_eval's order.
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
   * Pools from the topics and the runs, as trectools' `make_pool(runs)` does,
   * so no qrels are needed. Of `TopicsWithQrels`, a `TestCollection` among
   * them, a pair that their qrels grade keeps its human grade, as TREC keeps
   * earlier judgments when it pools again; every other pooled pair, those of
   * a query their qrels do not judge too, and each pair of plain `Topics`,
   * gets -1, in the pool but not judged. A query that no run answers has no
   * entry.
   */
  pool(topics: Topics<unknown>, runs: readonly Run[]): Pool {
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
    for (const query of topics.queries.keys()) {
      const human =
        topics instanceof TopicsWithQrels && topics.qrels.queries.has(query)
          ? topics.qrels.case(query).expected
          : NONE;
      const grades = new Map<string, number>();
      for (const run of runs) {
        if (!run.queries.has(query)) continue;
        // With ignoreIdenticalIds, RelevanceEvaluator drops the query's own
        // document before any measure (BEIR's ignore_identical_ids), so the
        // pool drops it too: no grade is paid for a query against itself,
        // and the document that moves up into the top depth is pooled.
        const ranked = run.ranked(query);
        const documents = topics.ignoreIdenticalIds
          ? ranked.filter(({ id }) => id !== query)
          : ranked;
        for (const { id } of documents.slice(0, this.#depth))
          if (!grades.has(id)) grades.set(id, human.get(id) ?? UNJUDGED);
      }
      if (grades.size > 0) qrels.set(query, grades);
    }
    return new Pool(qrels);
  }
}
