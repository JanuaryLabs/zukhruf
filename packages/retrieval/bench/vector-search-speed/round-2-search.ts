// The searches of round 2 of the vector-search speed experiment (#8087), which
// README.md declares. The bench and its worker both run them.
import type { DatabaseSync } from 'node:sqlite';

import { open } from '@zukhruf/sqlite-open';
import { install } from '@zukhruf/vectors/sqlite';

/** Where the vectors and the passages are, as the retriever reads them. */
export type Source = {
  readonly path: string;
  /** The quoted name of the passages table or view. */
  readonly passages: string;
  /** The quoted name of the vectors table or view. */
  readonly vectors: string;
  readonly model: string;
};

export type Engine =
  | { readonly kind: 'port' }
  | { readonly kind: 'sqlite-vec'; readonly extension: string };

export type Distance = 'vec_distance_cosine' | 'vec_distance_L2';

export const topK = 100;

/** A read-only connection with round 1's `large` PRAGMAs and the engine. */
export function connect(source: Source, engine: Engine): DatabaseSync {
  const database = open(source.path, { readOnly: true, allowExtension: true });
  database.exec(`
    PRAGMA cache_size = -1048576;
    PRAGMA mmap_size = 1073741824;
    PRAGMA temp_store = MEMORY;
  `);
  if (engine.kind === 'port') install(database);
  else database.loadExtension(engine.extension);
  return database;
}

/**
 * The ranked ids of one query vector by round 1's `limit` statement with one
 * query vector (vector-search-speed.bench.ts), with the distance function as
 * a parameter for factor B'.
 */
export function limit(
  database: DatabaseSync,
  source: Source,
  query: Uint8Array,
  distance: Distance,
): string[] {
  const { passages, vectors } = source;
  const rows = database
    .prepare(
      `
      WITH "top" AS (
        SELECT v."id", ${distance}(v."vector", ?) AS "distance"
        FROM ${vectors} v WHERE v."model" = ?
        ORDER BY "distance", v."id" LIMIT ?
      )
      SELECT t."distance", v."vector", p.*
      FROM "top" t JOIN ${passages} p ON p."id" = t."id" JOIN ${vectors} v ON v."id" = t."id" AND v."model" = ?
      ORDER BY t."distance", t."id"`,
    )
    .all(query, source.model, topK, source.model);
  return rows.map((row) => String(row['id']));
}
