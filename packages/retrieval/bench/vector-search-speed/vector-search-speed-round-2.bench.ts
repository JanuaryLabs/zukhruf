// Round 2 of the vector-search speed experiment (#8087): the factors P, S, B
// and Q that README.md declares. Run it from the root of the repository:
// node --conditions=@zukhruf/source packages/retrieval/bench/vector-search-speed/vector-search-speed-round-2.bench.ts [--index <agent-backlog index>] [--sqlite-vec <vec0.so>] [--factors P,S,B,Q]
import { once } from 'node:events';
import { cpus, release, type } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { Worker } from 'node:worker_threads';

import * as sqliteVec from 'sqlite-vec';
import { Bench } from 'tinybench';

import { TemporaryFiles } from '@zukhruf/fs';
import { defaultRng } from '@zukhruf/random';
import { open } from '@zukhruf/sqlite-open';
import { UnitVector, Vector } from '@zukhruf/vectors';
import { toSql } from '@zukhruf/vectors/sqlite';

import {
  type Distance,
  type Engine,
  type Source,
  connect,
  limit,
  topK,
} from './round-2-search.ts';
import type { Answer, Ask, Job } from './vector-search-speed-round-2.worker.ts';

const isAnswer = (message: unknown): message is Answer =>
  typeof message === 'object' &&
  message !== null &&
  'kind' in message &&
  (message.kind === 'ready' ||
    (message.kind === 'lists' && 'lists' in message) ||
    (message.kind === 'count' && 'count' in message));

/** Where the port scans: SQL once for each row, or JavaScript over one array. */
type Scan =
  | { readonly kind: 'js-cosine' }
  | { readonly kind: 'js-cosine-norms'; readonly lengths: Float64Array }
  | { readonly kind: 'js-dot' };

type Quantized = 'float' | 'int8' | 'bit';

/** How the ranked lists of a cell differ from the reference of its engine. */
type Difference = {
  readonly queries: number;
  /** Ranks, over every query, that hold another id. */
  readonly positions: number;
  /** Queries whose top-10 set, or top-100 set, changed. */
  readonly top10: number;
  readonly top100: number;
};

type Timing = {
  /** Milliseconds per query: the median, the least and the greatest repeat. */
  readonly median: number;
  readonly min: number;
  readonly max: number;
};

const { values: options } = parseArgs({
  options: {
    index: { type: 'string' },
    'sqlite-vec': { type: 'string' },
    factors: { type: 'string', default: 'P,S,B,Q' },
  },
});
const factors = new Set(options.factors.split(','));
const npm = sqliteVec.getLoadablePath();
const build = options['sqlite-vec'] ?? npm;
const port: Engine = { kind: 'port' };
const reference: Engine = { kind: 'sqlite-vec', extension: npm };
const underTest: Engine = { kind: 'sqlite-vec', extension: build };

const passageCount = 7000;
const dimensions = 1024;
const queryCount = 20;
const parallelQueryCount = 320;
const threads = [1, 4, 8, 16, 32];
const candidates = [100, 200, 500];

function uniform(seed: number, count: number): Float32Array {
  return Float32Array.from(
    defaultRng(seed).random(count),
    (value) => value * 2 - 1,
  );
}

/** `count` vectors of length 1 from the seed's uniform values, as BLOBs. */
function unitVectors(seed: number, count: number): Uint8Array[] {
  const values = uniform(seed, count * dimensions);
  return Array.from({ length: count }, (_, index) =>
    toSql(
      UnitVector.normalize(
        Vector.from(
          values.subarray(index * dimensions, (index + 1) * dimensions),
        ),
      ),
    ),
  );
}

/**
 * The passage contract as round 1 writes it. Copied from `writeContract` of
 * vector-search-speed.bench.ts, which stays as committed; the change: each
 * vector is normalized to length 1 (README.md, Round 2, The data).
 */
function writeContract(path: string, model: string): void {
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
  const blobs = unitVectors(1, passageCount);
  database.exec('BEGIN');
  blobs.forEach((blob, index) => {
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
    vector.run(id, blob, model);
  });
  database.exec('COMMIT');
}

/** `count` stored vectors, evenly spaced in id order, as query vectors. */
function storedQueries(source: Source, count: number): Uint8Array[] {
  using database = connect(source, port);
  const rows = database
    .prepare(
      `SELECT "vector" FROM ${source.vectors} WHERE "model" = ? ORDER BY "id"`,
    )
    .all(source.model);
  return Array.from({ length: count }, (_, index) => {
    const vector = rows[Math.floor((index * rows.length) / count)]?.['vector'];
    if (!(vector instanceof Uint8Array)) {
      throw new Error(`The stored vector ${index} is not a BLOB`);
    }
    return vector;
  });
}

function float32(blob: Uint8Array): Float32Array {
  return new Float32Array(blob.slice().buffer);
}

/** Every vector of the model in one array, in id order: the load of S. */
function load(
  database: DatabaseSync,
  source: Source,
): { readonly ids: string[]; readonly values: Float32Array } {
  const rows = database
    .prepare(
      `SELECT "id", "vector" FROM ${source.vectors} WHERE "model" = ? ORDER BY "id"`,
    )
    .all(source.model);
  const values = new Float32Array(rows.length * dimensions);
  const bytes = new Uint8Array(values.buffer);
  const ids = rows.map((row, index) => {
    const vector = row['vector'];
    if (!(vector instanceof Uint8Array)) {
      throw new Error(`The vector of ${String(row['id'])} is not a BLOB`);
    }
    bytes.set(vector, index * dimensions * 4);
    return String(row['id']);
  });
  return { ids, values };
}

/** The length of each stored vector, in float64, as the port sums it. */
function lengths(values: Float32Array): Float64Array {
  const count = values.length / dimensions;
  const result = new Float64Array(count);
  for (let row = 0; row < count; row++) {
    let squares = 0;
    for (
      let offset = row * dimensions;
      offset < (row + 1) * dimensions;
      offset++
    ) {
      const value = values[offset] ?? 0;
      squares += value * value;
    }
    result[row] = Math.sqrt(squares);
  }
  return result;
}

/**
 * The port's distance of every stored vector to the query, in JavaScript:
 * the same float64 sums as `install()`'s `vec_distance_cosine` for the two
 * cosine levels, `1 - dot` for `js-dot`.
 */
function distances(
  values: Float32Array,
  query: Float32Array,
  scan: Scan,
): Float64Array {
  const count = values.length / dimensions;
  const result = new Float64Array(count);
  let querySquares = 0;
  for (const value of query) querySquares += value * value;
  const queryLength = Math.sqrt(querySquares);
  for (let row = 0; row < count; row++) {
    const base = row * dimensions;
    let dot = 0;
    let squares = 0;
    if (scan.kind === 'js-cosine') {
      for (let index = 0; index < dimensions; index++) {
        const value = values[base + index] ?? 0;
        const other = query[index] ?? 0;
        dot += value * other;
        squares += value * value;
      }
      result[row] = 1 - dot / (Math.sqrt(squares) * queryLength);
    } else {
      for (let index = 0; index < dimensions; index++) {
        dot += (values[base + index] ?? 0) * (query[index] ?? 0);
      }
      result[row] =
        scan.kind === 'js-dot'
          ? 1 - dot
          : 1 - dot / ((scan.lengths[row] ?? 0) * queryLength);
    }
  }
  return result;
}

/** The rows of the top k by distance, then id, as `ORDER BY "distance", "id"`. */
function top(
  scores: Float64Array,
  ids: readonly string[],
  k: number,
): number[] {
  const before = (a: number, b: number): boolean => {
    const left = scores[a] ?? 0;
    const right = scores[b] ?? 0;
    return left < right || (left === right && (ids[a] ?? '') < (ids[b] ?? ''));
  };
  const best: number[] = [];
  for (let row = 0; row < scores.length; row++) {
    const worst = best.at(-1);
    if (best.length === k && worst !== undefined && !before(row, worst)) {
      continue;
    }
    if (best.length === k) best.pop();
    let at = best.length;
    while (at > 0 && before(row, best[at - 1] ?? 0)) at--;
    best.splice(at, 0, row);
  }
  return best;
}

/** S's `js-*` levels: scan in JavaScript, then fetch the top k in SQL. */
function scanned(
  database: DatabaseSync,
  source: Source,
  loaded: { readonly ids: string[]; readonly values: Float32Array },
  scan: Scan,
  query: Uint8Array,
): string[] {
  const rows = top(
    distances(loaded.values, float32(query), scan),
    loaded.ids,
    topK,
  );
  const ranked = rows.map((row) => loaded.ids[row]);
  const fetched = database
    .prepare(
      `
      SELECT j."key" AS "rank", v."vector", p.*
      FROM json_each(?) j JOIN ${source.passages} p ON p."id" = j."value" JOIN ${source.vectors} v ON v."id" = j."value" AND v."model" = ?
      ORDER BY j."key"`,
    )
    .all(JSON.stringify(ranked), source.model);
  return fetched.map((row) => String(row['id']));
}

/** The vec0 tables of Q, written into a file of their own. */
function writeQuantized(
  path: string,
  loaded: { readonly ids: string[]; readonly values: Float32Array },
): void {
  using database = open(path, { allowExtension: true });
  database.loadExtension(build);
  database.exec(`
    CREATE TABLE "ids" ("rowid" INTEGER PRIMARY KEY, "id" TEXT NOT NULL);
    CREATE VIRTUAL TABLE "q_float" USING vec0(embedding float[${dimensions}] distance_metric=cosine);
    CREATE VIRTUAL TABLE "q_int8" USING vec0(embedding int8[${dimensions}] distance_metric=cosine);
    CREATE VIRTUAL TABLE "q_bit" USING vec0(embedding bit[${dimensions}]);
  `);
  const insert = [
    database.prepare('INSERT INTO "ids" VALUES (?, ?)'),
    database.prepare(
      'INSERT INTO "q_float" ("rowid", "embedding") VALUES (?, ?)',
    ),
    database.prepare(
      `INSERT INTO "q_int8" ("rowid", "embedding") VALUES (?, vec_quantize_int8(?, 'unit'))`,
    ),
    database.prepare(
      'INSERT INTO "q_bit" ("rowid", "embedding") VALUES (?, vec_quantize_binary(?))',
    ),
  ] as const;
  database.exec('BEGIN');
  loaded.ids.forEach((id, index) => {
    const rowid = BigInt(index + 1);
    const vector = new Uint8Array(
      loaded.values.buffer,
      index * dimensions * 4,
      dimensions * 4,
    );
    insert[0].run(rowid, id);
    insert[1].run(rowid, vector);
    insert[2].run(rowid, vector);
    insert[3].run(rowid, vector);
  });
  database.exec('COMMIT');
}

/** Q: the top N of a vec0 table, rescored with the float cosine to the top k. */
function approximate(
  database: DatabaseSync,
  source: Source,
  quantized: Quantized,
  count: number,
  query: Uint8Array,
): string[] {
  const match = {
    float: '?',
    int8: `vec_quantize_int8(?, 'unit')`,
    bit: 'vec_quantize_binary(?)',
  }[quantized];
  const { passages, vectors, model } = source;
  const rows = database
    .prepare(
      `
      WITH "candidates" AS (
        SELECT "rowid" FROM "q"."q_${quantized}" WHERE "embedding" MATCH ${match} AND "k" = ?
      ),
      "top" AS (
        SELECT i."id", vec_distance_cosine(v."vector", ?) AS "distance"
        FROM "candidates" c JOIN "q"."ids" i ON i."rowid" = c."rowid" JOIN ${vectors} v ON v."id" = i."id" AND v."model" = ?
        ORDER BY "distance", i."id" LIMIT ?
      )
      SELECT t."distance", v."vector", p.*
      FROM "top" t JOIN ${passages} p ON p."id" = t."id" JOIN ${vectors} v ON v."id" = t."id" AND v."model" = ?
      ORDER BY t."distance", t."id"`,
    )
    .all(query, count, query, model, topK, model);
  return rows.map((row) => String(row['id']));
}

function compare(
  lists: readonly (readonly string[])[],
  expected: readonly (readonly string[])[],
): Difference {
  const pairs = lists.map(
    (list, index) => [list, expected[index] ?? []] as const,
  );
  const changedSet = (size: number): number =>
    pairs.filter(([list, wanted]) => {
      const head = new Set(wanted.slice(0, size));
      return list.slice(0, size).some((id) => !head.has(id));
    }).length;
  return {
    queries: pairs.filter(([list, wanted]) => list.join() !== wanted.join())
      .length,
    positions: pairs.reduce(
      (sum, [list, wanted]) =>
        sum + wanted.filter((id, rank) => list[rank] !== id).length,
      0,
    ),
    top10: changedSet(10),
    top100: changedSet(topK),
  };
}

function constraint(difference: Difference, of: number): string {
  if (difference.queries === 0) return 'ok';
  return `broken: ${difference.queries} of ${of} queries differ, ${difference.positions} ranks moved, top-10 set changed in ${difference.top10}, top-100 set in ${difference.top100}`;
}

function recall(
  lists: readonly (readonly string[])[],
  expected: readonly (readonly string[])[],
  size: number,
): number {
  const found = lists.map((list, index) => {
    const wanted = new Set((expected[index] ?? []).slice(0, size));
    return list.slice(0, size).filter((id) => wanted.has(id)).length / size;
  });
  return found.reduce((sum, value) => sum + value, 0) / found.length;
}

/** Round 1's timing: 1 warm-up repeat and 7 repeats of every query. */
function time(name: string, queries: number, run: () => void): Timing {
  const bench = new Bench({
    iterations: 7,
    time: 0,
    warmupIterations: 1,
    warmupTime: 0,
    throws: true,
  });
  bench.add(name, run);
  const [task] = bench.runSync();
  const result = task?.result;
  if (result?.state !== 'completed') {
    throw new Error(`The cell ${name} did not complete`);
  }
  const { p50, min, max } = result.latency;
  return { median: p50 / queries, min: min / queries, max: max / queries };
}

/** The time of one run in milliseconds, for a step that cannot repeat. */
function timeOnce(run: () => void): number {
  const bench = new Bench({
    iterations: 1,
    time: 0,
    warmup: false,
    throws: true,
  });
  bench.add('once', run);
  const [task] = bench.runSync();
  const result = task?.result;
  if (result?.state !== 'completed')
    throw new Error('The step did not complete');
  return result.latency.p50;
}

function row(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}

function timing({ median, min, max }: Timing): string[] {
  return [median.toFixed(2), `${min.toFixed(2)} to ${max.toFixed(2)}`];
}

function each(
  queries: readonly Uint8Array[],
  search: (query: Uint8Array) => string[],
): string[][] {
  return queries.map(search);
}

/** P: the batch split over `count` workers; wall time of the whole batch. */
async function parallel(
  source: Source,
  engine: Engine,
  queries: readonly Uint8Array[],
  count: number,
): Promise<{ readonly lists: string[][]; readonly timing: Timing }> {
  const shares = Array.from({ length: count }, (_, worker) =>
    queries.filter((_query, index) => index % count === worker),
  );
  const workers = shares.map(
    (share) =>
      new Worker(
        new URL('./vector-search-speed-round-2.worker.ts', import.meta.url),
        { workerData: { source, engine, queries: share } satisfies Job },
      ),
  );
  try {
    await Promise.all(workers.map((worker) => once(worker, 'message')));
    const ask = (question: Ask): Promise<Answer[]> =>
      Promise.all(
        workers.map(async (worker) => {
          const answer = once(worker, 'message');
          worker.postMessage(question);
          const received: unknown[] = await answer;
          const [message] = received;
          if (!isAnswer(message)) throw new Error('A worker gave no answer');
          return message;
        }),
      );
    // The run that checks the ranks is the warm-up repeat of the batch.
    const answers = await ask('lists');
    const lists = queries.map((_query, index) => {
      const answer = answers[index % count];
      const list =
        answer?.kind === 'lists'
          ? answer.lists[Math.floor(index / count)]
          : undefined;
      if (list === undefined) throw new Error(`No list for query ${index}`);
      return list;
    });
    const bench = new Bench({
      iterations: 3,
      time: 0,
      warmupIterations: 0,
      warmupTime: 0,
      throws: true,
    });
    bench.add(`P ${count}`, async () => {
      await ask('count');
    });
    const [task] = await bench.run();
    const result = task?.result;
    if (result?.state !== 'completed') {
      throw new Error(`The cell P ${count} did not complete`);
    }
    const { p50, min, max } = result.latency;
    return {
      lists,
      timing: {
        median: p50 / queries.length,
        min: min / queries.length,
        max: max / queries.length,
      },
    };
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}

using folder = new TemporaryFiles().directorySync('vector-search-speed-2-');
const index = options.index;
const synthetic = index === undefined;
const source: Source =
  index === undefined
    ? {
        path: join(folder.path, 'contract.sqlite'),
        passages: '"docs_passages"',
        vectors: '"docs_passage_vectors"',
        model: `bench/synthetic unit (${dimensions} dimensions)`,
      }
    : {
        path: index,
        passages: '"backlog_passages"',
        vectors: '"backlog_passage_vectors"',
        model: ((): string => {
          using database = open(index, { readOnly: true });
          const models = database
            .prepare('SELECT DISTINCT "model" FROM "backlog_passage_vectors"')
            .all();
          const [first] = models;
          if (models.length !== 1 || first === undefined) {
            throw new Error(`The index holds ${models.length} models, not 1`);
          }
          return String(first['model']);
        })(),
      };
if (synthetic) writeContract(source.path, source.model);
const parallelQueries = synthetic
  ? unitVectors(2, parallelQueryCount)
  : storedQueries(source, parallelQueryCount);
const queries = synthetic
  ? parallelQueries.slice(0, queryCount)
  : storedQueries(source, queryCount);

{
  using database = connect(source, underTest);
  const version = database
    .prepare('SELECT sqlite_version() AS "v", vec_debug() AS "debug"')
    .get();
  console.log(
    `Machine: ${type()} ${release()}, ${[...new Set(cpus().map(({ model }) => model))].join(', ')} (${cpus().length} cores), Node.js ${process.version}, SQLite ${String(version?.['v'])}`,
  );
  console.log(
    `sqlite-vec under test: ${build === npm ? 'npm' : build}, ${String(version?.['debug']).replaceAll('\n', '; ')}`,
  );
}
console.log(
  `Data: ${synthetic ? `synthetic, ${passageCount} passages of unit vectors` : `agent-backlog index ${index}`}, ${dimensions} float32 values, ${queryCount} query vectors (${parallelQueryCount} for P), top ${topK}`,
);

const expected = {
  port: ((): string[][] => {
    using database = connect(source, port);
    return each(queries, (query) =>
      limit(database, source, query, 'vec_distance_cosine'),
    );
  })(),
  'sqlite-vec': ((): string[][] => {
    using database = connect(source, reference);
    return each(queries, (query) =>
      limit(database, source, query, 'vec_distance_cosine'),
    );
  })(),
};
console.log(
  `Across engines (sqlite-vec npm against the port, limit): ${constraint(compare(expected['sqlite-vec'], expected.port), queryCount)}`,
);

if (factors.has('S')) {
  console.log('\nS, where the port scans (port engine, large PRAGMAs)\n');
  using database = connect(source, port);
  const loaded = load(database, source);
  const stored = lengths(loaded.values);
  const loadTime = time('load', 1, () => {
    load(database, source);
  });
  const lengthsTime = time('lengths', 1, () => {
    lengths(loaded.values);
  });
  const scans: readonly Scan[] = [
    { kind: 'js-cosine' },
    { kind: 'js-cosine-norms', lengths: stored },
    { kind: 'js-dot' },
  ];
  const cells = [
    {
      name: 'sql',
      search: (query: Uint8Array): string[] =>
        limit(database, source, query, 'vec_distance_cosine'),
    },
    ...scans.map((scan) => ({
      name: scan.kind,
      search: (query: Uint8Array): string[] =>
        scanned(database, source, loaded, scan, query),
    })),
  ];
  console.log(
    row([
      'level',
      'ms per query (median)',
      'spread',
      'constraint (port limit)',
    ]),
  );
  console.log(row(['---', '---', '---', '---']));
  for (const cell of cells) {
    const difference = compare(each(queries, cell.search), expected.port);
    const measured = time(cell.name, queries.length, () => {
      each(queries, cell.search);
    });
    console.log(
      row([cell.name, ...timing(measured), constraint(difference, queryCount)]),
    );
  }
  console.log(
    `Load, once for each connection: ${loaded.ids.length} vectors read into one Float32Array in ${loadTime.median.toFixed(1)} ms (median of 7); their lengths (js-cosine-norms) in ${lengthsTime.median.toFixed(1)} ms`,
  );
}

if (factors.has('B')) {
  console.log(
    `\nB, sqlite-vec build (${build === npm ? 'npm' : build}), limit, large PRAGMAs\n`,
  );
  using database = connect(source, underTest);
  console.log(
    row([
      'distance',
      'ms per query (median)',
      'spread',
      'constraint (sqlite-vec npm limit, cosine)',
    ]),
  );
  console.log(row(['---', '---', '---', '---']));
  for (const distance of [
    'vec_distance_cosine',
    'vec_distance_L2',
  ] as const satisfies readonly Distance[]) {
    const search = (query: Uint8Array): string[] =>
      limit(database, source, query, distance);
    const difference = compare(each(queries, search), expected['sqlite-vec']);
    const measured = time(distance, queries.length, () => {
      each(queries, search);
    });
    console.log(
      row([distance, ...timing(measured), constraint(difference, queryCount)]),
    );
  }
}

if (factors.has('Q')) {
  console.log(
    `\nQ, approximate: vec0 top N, rescored with the float cosine (sqlite-vec ${build === npm ? 'npm' : build}); reported apart\n`,
  );
  const loaded = ((): ReturnType<typeof load> => {
    using database = connect(source, port);
    return load(database, source);
  })();
  // tinybench may call the step more than once, so each call writes a file
  // of its own, and the last one is searched.
  const written: string[] = [];
  const writeTime = timeOnce(() => {
    const file = join(folder.path, `quantized-${written.length}.sqlite`);
    written.push(file);
    writeQuantized(file, loaded);
  });
  const path = written.at(-1);
  if (path === undefined) throw new Error('The vec0 tables were not written');
  using database = connect(source, underTest);
  database.prepare(`ATTACH ? AS "q"`).run(path);
  console.log(
    row([
      'vec0 / N',
      'ms per query (median)',
      'spread',
      'recall@10',
      'recall@100',
    ]),
  );
  console.log(row(['---', '---', '---', '---', '---']));
  for (const quantized of ['float', 'int8', 'bit'] as const) {
    for (const count of candidates) {
      const search = (query: Uint8Array): string[] =>
        approximate(database, source, quantized, count, query);
      const lists = each(queries, search);
      const measured = time(`${quantized} ${count}`, queries.length, () => {
        each(queries, search);
      });
      console.log(
        row([
          `${quantized} / ${count}`,
          ...timing(measured),
          recall(lists, expected['sqlite-vec'], 10).toFixed(3),
          recall(lists, expected['sqlite-vec'], topK).toFixed(3),
        ]),
      );
    }
  }
  console.log(
    `Build of the three vec0 tables (float, int8, bit) of ${loaded.ids.length} vectors, once: ${writeTime.toFixed(0)} ms`,
  );
}

if (factors.has('P')) {
  console.log(
    `\nP, parallel queries: ${parallelQueryCount} queries split over worker_threads, limit, large PRAGMAs\n`,
  );
  const wanted = new Map<Engine, string[][]>();
  for (const engine of [port, reference]) {
    using database = connect(source, engine);
    wanted.set(
      engine,
      each(parallelQueries, (query) =>
        limit(database, source, query, 'vec_distance_cosine'),
      ),
    );
  }
  console.log(
    row([
      'engine / workers',
      'queries per second',
      'ms per query (median)',
      'spread',
      'constraint (same engine, 1 connection)',
    ]),
  );
  console.log(row(['---', '---', '---', '---', '---']));
  for (const engine of [port, reference]) {
    for (const count of threads) {
      const { lists, timing: measured } = await parallel(
        source,
        engine,
        parallelQueries,
        count,
      );
      const difference = compare(lists, wanted.get(engine) ?? []);
      console.log(
        row([
          `${engine.kind} / ${count}`,
          (1000 / measured.median).toFixed(0),
          ...timing(measured),
          constraint(difference, parallelQueryCount),
        ]),
      );
    }
  }
}
