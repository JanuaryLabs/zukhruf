// Layer A of the vector-search speed experiment (#8087): the full factorial
// that README.md declares, on synthetic data. Run it from
// the root of the repository:
// node --conditions=@zukhruf/source packages/retrieval/bench/vector-search-speed/vector-search-speed.bench.ts
import { cpus, release, type } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import * as sqliteVec from 'sqlite-vec';
import { Bench } from 'tinybench';

import { TemporaryFiles } from '@zukhruf/fs';
import { defaultRng } from '@zukhruf/random';
import { open } from '@zukhruf/sqlite-open';
import { Vector } from '@zukhruf/vectors';
import { install, toSql } from '@zukhruf/vectors/sqlite';

type Shape = 'today' | 'no-blob' | 'no-join' | 'limit';

type Cell = {
  readonly shape: Shape;
  readonly queries: 1 | 20;
  readonly pragmas: 'default' | 'large';
  readonly engine: 'port' | 'sqlite-vec';
};

type Measured = {
  readonly cell: Cell;
  /** Milliseconds per query: the median, the least and the greatest repeat. */
  readonly median: number;
  readonly min: number;
  readonly max: number;
  /** The query vectors whose ranked ids differ from today's. */
  readonly differing: number;
};

const passageCount = 7000;
const dimensions = 1024;
const queryCount = 20;
const topK = 100;
const model = `bench/synthetic (${dimensions} dimensions)`;
const passages = '"docs_passages"';
const vectors = '"docs_passage_vectors"';

const levels = {
  shape: ['today', 'no-blob', 'no-join', 'limit'],
  queries: [1, 20],
  pragmas: ['default', 'large'],
  engine: ['port', 'sqlite-vec'],
} as const;

const today: Cell = {
  shape: 'today',
  queries: 1,
  pragmas: 'default',
  engine: 'port',
};

/** `count` values drawn uniformly from -1 to 1, the same for each run of a seed. */
function uniform(seed: number, count: number): Float32Array {
  return Float32Array.from(
    defaultRng(seed).random(count),
    (value) => value * 2 - 1,
  );
}

/** The passage contract as the retriever's tests write it, in a file. */
function writeContract(path: string): void {
  using database = open(path);
  database.exec(`
    CREATE TABLE docs_passages (id TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, start INTEGER NOT NULL, "end" INTEGER NOT NULL, text TEXT NOT NULL, product TEXT, year INTEGER) STRICT;
    CREATE TABLE docs_passage_vectors (id TEXT PRIMARY KEY, vector BLOB NOT NULL, model TEXT NOT NULL) STRICT;
  `);
  const passage = database.prepare(
    'INSERT INTO docs_passages VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)',
  );
  const vector = database.prepare(
    'INSERT INTO docs_passage_vectors VALUES (?, ?, ?)',
  );
  const values = uniform(1, passageCount * dimensions);
  database.exec('BEGIN');
  for (let index = 0; index < passageCount; index++) {
    const id = `p${String(index).padStart(5, '0')}`;
    const seq = index % 50;
    passage.run(
      id,
      `doc-${Math.floor(index / 50)}`,
      seq,
      seq * 1000,
      seq * 1000 + 1000,
      `${id} ${'lorem ipsum '.repeat(83)}`,
    );
    vector.run(
      id,
      toSql(
        Vector.from(
          values.subarray(index * dimensions, (index + 1) * dimensions),
        ),
      ),
      model,
    );
  }
  database.exec('COMMIT');
}

/** The statement of a shape for `count` query vectors, and its parameters. */
function statement(
  shape: Shape,
  queries: readonly Uint8Array[],
): { readonly sql: string; readonly parameters: SQLInputValue[] } {
  const values = queries.map(() => '(?, ?)').join(', ');
  const numbered = queries.flatMap((vector, index) => [index, vector]);
  // The statement of #search of src/sqlite/sqlite-embedding-retriever.ts,
  // with no filter (`1 = 1`).
  if (shape === 'today') {
    return {
      sql: `
      WITH "queries" ("query", "vector") AS (VALUES ${values}),
      "scored" AS (
        SELECT q."query", v."id", v."vector", vec_distance_cosine(v."vector", q."vector") AS "distance"
        FROM "queries" q CROSS JOIN ${vectors} v JOIN ${passages} p ON p."id" = v."id"
        WHERE v."model" = ? AND 1 = 1
      ),
      "ranked" AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY "query" ORDER BY "distance", "id") AS "rank" FROM "scored"
      )
      SELECT r."query", r."distance", r."vector", p.*
      FROM "ranked" r JOIN ${passages} p ON p."id" = r."id"
      WHERE r."rank" <= ?
      ORDER BY r."query", r."rank"`,
      parameters: [...numbered, model, topK],
    };
  }
  if (shape === 'limit') {
    const top = queries
      .map(
        () => `SELECT * FROM (
          SELECT ? AS "query", v."id", vec_distance_cosine(v."vector", ?) AS "distance"
          FROM ${vectors} v WHERE v."model" = ?
          ORDER BY "distance", v."id" LIMIT ?
        )`,
      )
      .join(' UNION ALL ');
    return {
      sql: `
      WITH "top" AS (${top})
      SELECT t."query", t."distance", v."vector", p.*
      FROM "top" t JOIN ${passages} p ON p."id" = t."id" JOIN ${vectors} v ON v."id" = t."id" AND v."model" = ?
      ORDER BY t."query", t."distance", t."id"`,
      parameters: [
        ...queries.flatMap((vector, index) => [index, vector, model, topK]),
        model,
      ],
    };
  }
  const join =
    shape === 'no-blob'
      ? `JOIN ${passages} p ON p."id" = v."id" WHERE v."model" = ? AND 1 = 1`
      : 'WHERE v."model" = ?';
  return {
    sql: `
      WITH "queries" ("query", "vector") AS (VALUES ${values}),
      "scored" AS (
        SELECT q."query", v."id", vec_distance_cosine(v."vector", q."vector") AS "distance"
        FROM "queries" q CROSS JOIN ${vectors} v ${join}
      ),
      "ranked" AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY "query" ORDER BY "distance", "id") AS "rank" FROM "scored"
      )
      SELECT r."query", r."distance", v."vector", p.*
      FROM "ranked" r JOIN ${passages} p ON p."id" = r."id" JOIN ${vectors} v ON v."id" = r."id" AND v."model" = ?
      WHERE r."rank" <= ?
      ORDER BY r."query", r."rank"`,
    parameters: [...numbered, model, model, topK],
  };
}

/** A connection with the cell's PRAGMAs and distance engine. */
function connect(path: string, cell: Cell): DatabaseSync {
  const database = open(path, { allowExtension: true });
  if (cell.pragmas === 'large') {
    database.exec(`
      PRAGMA cache_size = -1048576;
      PRAGMA mmap_size = 1073741824;
      PRAGMA temp_store = MEMORY;
    `);
  }
  if (cell.engine === 'port') install(database);
  else database.loadExtension(sqliteVec.getLoadablePath());
  return database;
}

/** The ranked passage ids of each query vector, by the cell's statements. */
function search(
  database: DatabaseSync,
  cell: Cell,
  queries: readonly Uint8Array[],
): string[][] {
  const batches =
    cell.queries === 1 ? queries.map((query) => [query]) : [queries];
  return batches.flatMap((batch) => {
    const { sql, parameters } = statement(cell.shape, batch);
    const lists = batch.map((): string[] => []);
    for (const row of database.prepare(sql).all(...parameters)) {
      lists[Number(row['query'])]?.push(String(row['id']));
    }
    return lists;
  });
}

function name({ shape, queries, pragmas, engine }: Cell): string {
  return `${shape} / ${queries} / ${pragmas} / ${engine}`;
}

function measure(
  path: string,
  cell: Cell,
  queries: readonly Uint8Array[],
  expected: readonly (readonly string[])[],
): Measured {
  using database = connect(path, cell);
  const lists = search(database, cell, queries);
  const differing = lists.filter(
    (ids, index) => ids.join() !== expected[index]?.join(),
  ).length;
  const bench = new Bench({
    iterations: 7,
    time: 0,
    warmupIterations: 1,
    warmupTime: 0,
    throws: true,
  });
  bench.add(name(cell), () => {
    search(database, cell, queries);
  });
  const [task] = bench.runSync();
  const result = task?.result;
  if (result?.state !== 'completed') {
    throw new Error(`The cell ${name(cell)} did not complete`);
  }
  const { p50, min, max } = result.latency;
  return {
    cell,
    median: p50 / queries.length,
    min: min / queries.length,
    max: max / queries.length,
    differing,
  };
}

function table(rows: readonly Measured[]): string {
  const lines = rows.map(
    ({ cell, median, min, max, differing }) =>
      `| ${name(cell)} | ${median.toFixed(1)} | ${min.toFixed(1)} to ${max.toFixed(1)} | ${differing === 0 ? 'ok' : `broken: ${differing} of ${queryCount} queries differ`} |`,
  );
  return [
    '| cell (shape / query vectors / PRAGMAs / engine) | ms per query (median) | spread (least to greatest repeat) | constraint |',
    '| --- | --- | --- | --- |',
    ...lines,
  ].join('\n');
}

using folder = new TemporaryFiles().directorySync('vector-search-speed-');
const path = join(folder.path, 'contract.sqlite');
writeContract(path);
const queryValues = uniform(2, queryCount * dimensions);
const queries = Array.from({ length: queryCount }, (_, index) =>
  toSql(
    Vector.from(
      queryValues.subarray(index * dimensions, (index + 1) * dimensions),
    ),
  ),
);
const expected = ((): string[][] => {
  using database = connect(path, today);
  return search(database, today, queries);
})();

{
  using database = connect(path, { ...today, pragmas: 'large' });
  const version = database.prepare('SELECT sqlite_version() AS v').get();
  const mmap = database.prepare('PRAGMA mmap_size').get();
  console.log(
    `Machine: ${type()} ${release()}, ${[...new Set(cpus().map(({ model }) => model))].join(', ')} (${cpus().length} cores), Node.js ${process.version}, SQLite ${String(version?.['v'])}, mmap_size under large ${String(mmap?.['mmap_size'])}`,
  );
}
console.log(
  `Data: ${passageCount} passages, vectors of ${dimensions} float32 values, ${queryCount} query vectors, top ${topK}`,
);

// Every combination of every level, with no screening: a screen of one
// factor at a time hid that large PRAGMAs speed up sqlite-vec alone (an
// interaction), and the whole factorial takes minutes (README, Amendment).
const factorial = levels.shape.flatMap((shape) =>
  levels.queries.flatMap((count) =>
    levels.pragmas.flatMap((pragmas) =>
      levels.engine.map((engine) =>
        measure(
          path,
          { shape, queries: count, pragmas, engine },
          queries,
          expected,
        ),
      ),
    ),
  ),
);
console.log('\nFull factorial\n');
console.log(table(factorial));

const base = factorial.find(({ cell }) => name(cell) === name(today));
// Both engines stay (Ezz, 2026-12-13), so each gets its own winner.
for (const engine of levels.engine) {
  const [winner] = factorial
    .filter(({ cell, differing }) => cell.engine === engine && differing === 0)
    .toSorted((a, b) => a.median - b.median);
  console.log(
    `Winner for ${engine}: ${winner === undefined ? 'none meets the constraint' : `${name(winner.cell)}, ${winner.median.toFixed(1)} ms per query against ${String(base?.median.toFixed(1))} today`}`,
  );
}
