import type {
  ApproximateGrouping,
  Fragment,
  GroupingSqlOf,
  ScoreScale,
} from './grouping.ts';
import type { Metadata } from './passage.ts';

/** A passage that a walk found: its id and its similarity to the query. */
export type WalkHit = { readonly id: string; readonly score: number };

/**
 * The most searches of the index that a walk runs for one query, as Qdrant's
 * group search runs at most 5 to collect its groups (`MAX_GET_GROUPS_REQUESTS`
 * in `grouping/driver.rs`); each asks for `topK` passages, as Qdrant asks for
 * `groups × group_size` (ADR 0028).
 */
export const walkSteps = 5;

/**
 * The exclude-seen walk of an approximate grouped search (Qdrant's group-by
 * driver, ADR 0028), for each of `queries` at once: each step asks
 * the index, through `step`, for the `topK` nearest passages that are not
 * yet found and have a group value that no found passage has, and gives them
 * with the number of heads of every passage found by then. The walk of a
 * query ends when it has `topK` heads, when a step finds nothing, or after
 * `walkSteps` steps, so it may give fewer heads than exist, with no error,
 * as Qdrant's search is best effort. Not exported from the package.
 */
export async function walkGroups<Q>(options: {
  readonly queries: readonly Q[];
  readonly topK: number;
  readonly step: (
    query: Q,
    found: readonly WalkHit[],
  ) => Promise<{ readonly hits: readonly WalkHit[]; readonly heads: number }>;
}): Promise<WalkHit[][]> {
  return Promise.all(
    options.queries.map(async (query) => {
      const found: WalkHit[] = [];
      for (let searches = 0; searches < walkSteps; searches++) {
        const { hits, heads } = await options.step(query, found);
        found.push(...hits);
        if (hits.length === 0 || heads >= options.topK) break;
      }
      return found;
    }),
  );
}

/**
 * Whether the passage of the row `passage` opens a group that the hits
 * `found` (a relation with `"id"`) have not headed: a value of its field that
 * no found passage has. A null opens a group under the null policy
 * `'expand'`, and under `'collapse'` while no found passage is without a
 * value, so the walk reads each group once and a multi-valued passage while
 * one of its values is new, as Qdrant's `except` keeps a point whose array
 * has a value outside the excluded ones. Not exported from the package.
 */
export function unheaded<M extends Metadata, S extends ScoreScale>(
  grouping: ApproximateGrouping<M>,
  passage: Fragment,
  found: Fragment,
  sql: GroupingSqlOf<ApproximateGrouping<M>['field'], S>,
): Fragment {
  const [candidate, seen] = [sql.alias(), sql.alias()];
  const own = sql.values(candidate, grouping.field);
  const headed = sql.values(seen, grouping.field);
  const nullHeaded =
    grouping.nullPolicy === 'expand'
      ? sql.sql`1 = 0`
      : sql.sql`EXISTS (SELECT 1 FROM (${found}) ${seen} ${headed.join} WHERE ${headed.value} IS NULL)`;
  return sql.sql`EXISTS (
          SELECT 1 FROM (SELECT ${sql.id(passage)} AS "id") ${candidate} ${own.join}
          WHERE CASE WHEN ${own.value} IS NULL THEN CASE WHEN ${nullHeaded} THEN 0 ELSE 1 END
            WHEN ${own.value} IN (SELECT ${headed.value} FROM (${found}) ${seen} ${headed.join} WHERE ${headed.value} IS NOT NULL) THEN 0
            ELSE 1 END = 1
        )`;
}
