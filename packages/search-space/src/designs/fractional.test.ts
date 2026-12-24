import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { type Level, SearchSpace, SearchSpaceError } from '../space.ts';
import { fractional } from './fractional.ts';

const levels = (name: string, count: number): [Level, ...Level[]] => [
  { value: `${name}0`, source: 'test' },
  ...Array.from({ length: count - 1 }, (_, index) => ({
    value: `${name}${index + 1}`,
    source: 'test',
  })),
];

// gsd([3, 4, 6], 4) in the pyDOE3 docstring.
const GSD_3_4_6_BY_4: readonly (readonly [number, number, number])[] = [
  [0, 0, 0],
  [0, 0, 4],
  [0, 1, 1],
  [0, 1, 5],
  [0, 2, 2],
  [0, 3, 3],
  [1, 0, 1],
  [1, 0, 5],
  [1, 1, 2],
  [1, 2, 3],
  [1, 3, 0],
  [1, 3, 4],
  [2, 0, 2],
  [2, 1, 3],
  [2, 2, 0],
  [2, 2, 4],
  [2, 3, 1],
  [2, 3, 5],
];

const readmeSpace = () =>
  new SearchSpace({
    reranker: [
      { value: 'off', source: 'recall without a reranker' },
      {
        value: 'minilm-l6',
        source: 'Xenova/ms-marco-MiniLM-L-6-v2',
        factors: {
          depth: [
            { value: 40, source: 'recall today' },
            { value: 100, source: 'Vespa rerank-count default' },
          ],
        },
      },
    ],
    rrfK: [
      { value: 60, source: 'Cormack 2009' },
      { value: 2, source: 'Qdrant DEFAULT_RRF_K' },
    ],
  });

// How often each value of `name` appears in `rows`.
const tally = (rows: readonly Record<string, unknown>[], name: string) =>
  Map.groupBy(rows, (row) => row[name])
    .values()
    .map((group) => group.length);

void test('on a flat space the design is the first GSD subset mapped to the values', () => {
  const space = new SearchSpace({
    a: levels('a', 3),
    b: levels('b', 4),
    c: levels('c', 6),
  });

  const design = fractional(space, { reduction: 4 });

  assert.deepEqual(
    design.map((configuration) => configuration.values),
    GSD_3_4_6_BY_4.map(([a, b, c]) => ({
      a: `a${a}`,
      b: `b${b}`,
      c: `c${c}`,
    })),
  );
});

void test('the README space takes the reranker-off branch whole and a balanced half of the minilm-l6 branch', () => {
  const space = readmeSpace();

  const design = fractional(space, { reduction: 2 });

  assert.deepEqual(
    design.map((configuration) => configuration.values),
    [
      { reranker: 'off', rrfK: 60 },
      { reranker: 'off', rrfK: 2 },
      { reranker: 'minilm-l6', depth: 40, rrfK: 60 },
      { reranker: 'minilm-l6', depth: 100, rrfK: 2 },
    ],
  );
});

void test('when the reduction divides every level count, each level appears equally often inside its branch', () => {
  const space = new SearchSpace({
    mode: [
      {
        value: 'a',
        source: 'test',
        factors: { p: levels('p', 2), q: levels('q', 4) },
      },
      {
        value: 'b',
        source: 'test',
        factors: { r: levels('r', 6), s: levels('s', 2) },
      },
    ],
    t: levels('t', 2),
  });

  const design = fractional(space, { reduction: 2 });

  const branches = Map.groupBy(
    design.map((configuration) => configuration.values),
    (values) => values.mode,
  );
  const a = branches.get('a') ?? [];
  const b = branches.get('b') ?? [];
  assert.equal(a.length, (2 * 4 * 2) / 2);
  assert.equal(b.length, (6 * 2 * 2) / 2);
  assert.deepEqual(
    ['p', 'q', 't'].map((name) => [...tally(a, name)]),
    [
      [4, 4],
      [2, 2, 2, 2],
      [4, 4],
    ],
  );
  assert.deepEqual(
    ['r', 's', 't'].map((name) => [...tally(b, name)]),
    [
      [2, 2, 2, 2, 2, 2],
      [6, 6],
      [6, 6],
    ],
  );
});

void test('a stepped range takes its steps as values', () => {
  const space = new SearchSpace({
    batch: { type: 'int', low: 8, high: 32, step: 8, source: 'TEI' },
    threshold: { type: 'float', low: 0.1, high: 0.3, step: 0.1, source: 't' },
    pooling: [
      { value: 'cls', source: 'BGE card' },
      { value: 'mean', source: 'sentence-transformers' },
    ],
  });

  const design = fractional(space, { reduction: 2 });

  // gsd([4, 3, 2], 2)[0]
  assert.deepEqual(
    design.map((configuration) => configuration.values),
    [
      { batch: 8, threshold: 0.1, pooling: 'cls' },
      { batch: 8, threshold: 0.3, pooling: 'cls' },
      { batch: 24, threshold: 0.1, pooling: 'cls' },
      { batch: 24, threshold: 0.3, pooling: 'cls' },
      { batch: 8, threshold: 0.2, pooling: 'mean' },
      { batch: 24, threshold: 0.2, pooling: 'mean' },
      { batch: 16, threshold: 0.1, pooling: 'mean' },
      { batch: 16, threshold: 0.3, pooling: 'mean' },
      { batch: 32, threshold: 0.1, pooling: 'mean' },
      { batch: 32, threshold: 0.3, pooling: 'mean' },
      { batch: 16, threshold: 0.2, pooling: 'cls' },
      { batch: 32, threshold: 0.2, pooling: 'cls' },
    ],
  );
});

void test('a ban drops exactly the banned configurations of the design', () => {
  const factors = { a: levels('a', 3), b: levels('b', 4), c: levels('c', 6) };
  const free = new SearchSpace(factors);
  const banned = new SearchSpace(factors, {
    bans: [{ when: { a: ['a1'], b: ['b0', 'b3'] }, source: 'test' }],
  });

  const design = fractional(banned, { reduction: 4 });

  const expected = fractional(free, { reduction: 4 }).filter(
    ({ values }) =>
      !(values.a === 'a1' && (values.b === 'b0' || values.b === 'b3')),
  );
  assert.equal(expected.length, 18 - 4);
  assert.deepEqual(
    design.map((configuration) => configuration.id),
    expected.map((configuration) => configuration.id),
  );
});

void test('a branch too small to reduce is taken whole', () => {
  const space = new SearchSpace({
    kind: [
      {
        value: 'smaller',
        source: 'test',
        factors: { x: levels('x', 1), y: levels('y', 3) },
      },
      {
        value: 'unreducible',
        source: 'test',
        factors: { u: levels('u', 2), v: levels('v', 2) },
      },
      {
        value: 'large',
        source: 'test',
        factors: { a: levels('a', 3), b: levels('b', 4), c: levels('c', 6) },
      },
    ],
  });

  const design = fractional(space, { reduction: 4 });

  const sizes = Map.groupBy(design, ({ values }) => values.kind)
    .entries()
    .map(([kind, group]) => [kind, group.length]);
  assert.deepEqual(
    [...sizes],
    [
      ['smaller', 3],
      ['unreducible', 4],
      ['large', 18],
    ],
  );
});

void test('eight two-level factors at reduction 4 give 64 configurations, as pyDOE3 1.6.2 gsd([2]*8, 4) does', () => {
  const space = new SearchSpace(
    Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`f${index}`, levels('f', 2)]),
    ),
  );

  const design = fractional(space, { reduction: 4 });

  assert.equal(design.length, 64);
});

void test('a reduction that is not a whole number of at least 2 is a RangeError', () => {
  const space = readmeSpace();

  assert.throws(() => fractional(space, { reduction: 1 }), RangeError);
  assert.throws(() => fractional(space, { reduction: 2.5 }), RangeError);
});

void test('a continuous range is refused with a SearchSpaceError naming it', () => {
  const space = new SearchSpace({
    lr: { type: 'float', low: 0.001, high: 0.1, source: 'test' },
    pooling: levels('pooling', 2),
  });

  assert.throws(
    () => fractional(space, { reduction: 2 }),
    (error: unknown) =>
      error instanceof SearchSpaceError && error.message.includes('"lr"'),
  );
});

void test('every configuration is legal, ids are distinct and the design is the same on every call', () => {
  const space = new SearchSpace(
    {
      reranker: [
        { value: 'off', source: 'test' },
        {
          value: 'on',
          source: 'test',
          factors: { depth: levels('depth', 4), model: levels('model', 3) },
        },
      ],
      k: { type: 'int', low: 1, high: 6, source: 'test' },
      fusion: levels('fusion', 2),
    },
    { bans: [{ when: { model: ['model2'], k: { gt: 4 } }, source: 'test' }] },
  );

  const first = fractional(space, { reduction: 3 });
  const second = fractional(space, { reduction: 3 });

  assert.ok(first.every(({ values }) => space.contains(values)));
  assert.equal(new Set(first.map(({ id }) => id)).size, first.length);
  assert.deepEqual(
    second.map(({ id }) => id),
    first.map(({ id }) => id),
  );
});
