import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';

import { SearchSpace, grid, sample } from './index.ts';
import { declareUntyped } from './testing/declare-untyped.ts';
import { refusedFor } from './testing/refused-for.ts';

const OOM = 'fp32 runs out of memory above batch 32 (run 2026-12-01)';

const memorySpace = () =>
  new SearchSpace(
    {
      precision: [
        { value: 'fp32', source: 'the model card' },
        { value: 'fp16', source: 'TEI default' },
      ],
      batch: { type: 'int', low: 8, high: 64, step: 8, source: 'TEI' },
    },
    {
      bans: [{ when: { precision: ['fp32'], batch: { gt: 32 } }, source: OOM }],
    },
  );

void test('a banned combination is not contained, and configuration() names the ban and its source', () => {
  const space = memorySpace();

  assert.equal(space.contains({ precision: 'fp32', batch: 40 }), false);
  assert.equal(space.contains({ precision: 'fp32', batch: 32 }), true);
  assert.equal(space.contains({ precision: 'fp16', batch: 40 }), true);
  // The types refuse these values; JavaScript callers give them.
  const untyped: { configuration(values: unknown): unknown } = space;
  assert.throws(
    () => untyped.configuration({ precision: 'fp32', batch: 40 }),
    refusedFor(OOM, 'precision', 'batch'),
  );
});

void test('a space with a ban has at most the count of the grid, holes included', () => {
  const space = memorySpace();

  assert.deepEqual(space.size, { kind: 'atMost', count: 16n });
  assert.deepEqual(grid(space).size, { kind: 'atMost', count: 16n });
  assert.equal(grid(space).length, 16);
});

void test('the grid skips the holes a ban makes, and at() on a hole throws RangeError naming the source', () => {
  const space = memorySpace();
  const design = grid(space);

  const batches = [...design]
    .filter(({ values }) => values.precision === 'fp32')
    .map(({ values }) => values.batch);

  assert.deepEqual(batches, [8, 16, 24, 32]);
  assert.equal([...design].length, 12);
  // fp32 is the first level and 40 the fifth step: index 4.
  assert.throws(
    () => design.at(4),
    (error: unknown) =>
      error instanceof RangeError && error.message.includes(OOM),
  );
});

void test('a sample never holds a banned configuration, and fills the legal space when asked for all of it', () => {
  const space = memorySpace();

  const drawn = sample(space, 12, defaultRng(5));

  assert.deepEqual(
    drawn.map((configuration) => configuration.id).sort(),
    [...grid(space)].map((configuration) => configuration.id).sort(),
  );
});

void test('two list clauses ban one pair of levels', () => {
  const space = new SearchSpace(
    {
      penalty: [
        { value: 'l1', source: 'liblinear' },
        { value: 'l2', source: 'liblinear' },
      ],
      loss: [
        { value: 'hinge', source: 'liblinear' },
        { value: 'squared_hinge', source: 'liblinear' },
      ],
    },
    {
      bans: [
        {
          when: { penalty: ['l1'], loss: ['hinge'] },
          source: 'liblinear refuses l1 with hinge (auto-sklearn)',
        },
      ],
    },
  );

  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values),
    [
      { penalty: 'l1', loss: 'squared_hinge' },
      { penalty: 'l2', loss: 'hinge' },
      { penalty: 'l2', loss: 'squared_hinge' },
    ],
  );
});

void test('a ban on a conditional factor does not match a configuration without that factor', () => {
  const space = new SearchSpace(
    {
      reranker: [
        { value: 'off', source: 'recall without a reranker' },
        {
          value: 'minilm-l6',
          source: 'recall today',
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
    },
    {
      bans: [{ when: { depth: [100], rrfK: [2] }, source: 'too slow' }],
    },
  );

  assert.equal(space.contains({ reranker: 'off', rrfK: 2 }), true);
  assert.equal(
    space.contains({ reranker: 'minilm-l6', depth: 100, rrfK: 2 }),
    false,
  );
  assert.equal(
    space.contains({ reranker: 'minilm-l6', depth: 100, rrfK: 60 }),
    true,
  );
});

void test('a bound clause with two bounds bans the values between them, both included', () => {
  const space = new SearchSpace(
    {
      batch: { type: 'int', low: 8, high: 64, step: 8, source: 'TEI' },
    },
    { bans: [{ when: { batch: { gte: 16, lte: 32 } }, source: 'a bad band' }] },
  );

  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values.batch),
    [8, 40, 48, 56, 64],
  );
});

void test('a list clause on a stepped float range matches a value on that step within float error', () => {
  const space = new SearchSpace(
    {
      dropout: { type: 'float', low: 0, high: 1, step: 0.1, source: 'BERT' },
    },
    { bans: [{ when: { dropout: [0.3] }, source: 'diverges' }] },
  );

  assert.equal(space.contains({ dropout: 0.1 + 0.2 }), false);
  assert.equal(space.contains({ dropout: 0.4 }), true);
});

void test('a bound clause on a stepped float range matches a value on a step within float error, as configuration() takes it', () => {
  const space = new SearchSpace(
    {
      dropout: { type: 'float', low: 0, high: 1, step: 0.1, source: 'BERT' },
    },
    { bans: [{ when: { dropout: { lte: 0.3 } }, source: 'underfits' }] },
  );

  assert.equal(space.contains({ dropout: 0.1 + 0.2 }), false);
  assert.throws(
    () => space.configuration({ dropout: 0.1 + 0.2 }),
    refusedFor('underfits'),
  );
  assert.equal(space.contains({ dropout: 0.4 }), true);
});

void test('a ban on a name declared under two levels does not match the branch whose declaration it does not fit', () => {
  const listed = new SearchSpace(
    {
      search: [
        {
          value: 'dense',
          source: 'dense retrieval alone',
          factors: {
            k: { type: 'int', low: 1, high: 10, step: 3, source: 'r' },
          },
        },
        {
          value: 'hybrid',
          source: 'dense and BM25 fused by RRF',
          factors: {
            k: [
              { value: 2, source: 'a source' },
              { value: 3, source: 'a source' },
            ],
          },
        },
      ],
    },
    { bans: [{ when: { k: [2] }, source: 'too few' }] },
  );
  const bounded = new SearchSpace(
    {
      search: [
        {
          value: 'dense',
          source: 'dense retrieval alone',
          factors: { k: { type: 'int', low: 1, high: 10, source: 'r' } },
        },
        {
          value: 'hybrid',
          source: 'dense and BM25 fused by RRF',
          factors: {
            k: [
              { value: 50, source: 'a source' },
              { value: 2, source: 'a source' },
            ],
          },
        },
      ],
    },
    { bans: [{ when: { k: { gt: 3 } }, source: 'too many' }] },
  );

  assert.equal(listed.contains({ search: 'dense', k: 1 }), true);
  assert.equal(listed.contains({ search: 'hybrid', k: 2 }), false);
  assert.equal(bounded.contains({ search: 'hybrid', k: 50 }), true);
  assert.equal(bounded.contains({ search: 'dense', k: 5 }), false);
});

void test.each(
  [
    { name: 'above the range', when: { batch: { gt: 100 } } },
    { name: 'below the range', when: { batch: { lt: 8 } } },
    { name: 'between two steps', when: { batch: { gt: 56, lt: 64 } } },
    { name: 'contradictory', when: { batch: { gt: 40, lt: 30 } } },
    { name: 'above a continuous range', when: { lr: { gt: 1 } } },
    {
      name: 'empty on a continuous range',
      when: { lr: { gte: 0.5, lt: 0.5 } },
    },
  ],
  (row) =>
    test(`a bound ${row.name}, which no value of the range satisfies, is refused, and the error names its source`, () => {
      assert.throws(
        () =>
          declareUntyped(branchy, {
            bans: [{ when: row.when, source: 'a cited fact' }],
          }),
        refusedFor('a cited fact', ...Object.keys(row.when)),
      );
    }),
);

void test('a bound that only an edge of the range satisfies is accepted', () => {
  const space = new SearchSpace(
    {
      batch: { type: 'int', low: 8, high: 64, step: 8, source: 'TEI' },
      lr: { type: 'float', low: 0, high: 1, source: 'Adam' },
    },
    {
      bans: [
        { when: { batch: { gte: 64 } }, source: 'too big' },
        { when: { lr: { lte: 0 } }, source: 'no learning' },
      ],
    },
  );

  assert.equal(space.contains({ batch: 64, lr: 0.5 }), false);
  assert.equal(space.contains({ batch: 56, lr: 0 }), false);
  assert.equal(space.contains({ batch: 56, lr: 0.5 }), true);
});

void test('a ban with neither a when nor a source is refused, and the error names it by its position', () => {
  assert.throws(
    () =>
      declareUntyped(branchy, {
        bans: [
          { when: { model: ['qwen3'] }, source: 'a cited fact' },
          { when: null },
        ],
      }),
    (error: unknown) =>
      refusedFor('2', 'when')(error) &&
      Error.isError(error) &&
      !error.message.includes('undefined'),
  );
});

void test('a ban on a continuous range keeps the space infinite', () => {
  const space = new SearchSpace(
    { lr: { type: 'float', low: 1e-5, high: 1e-1, log: true, source: 'Adam' } },
    { bans: [{ when: { lr: { gt: 0.05 } }, source: 'diverges' }] },
  );

  assert.deepEqual(space.size, { kind: 'infinite' });
  assert.equal(space.contains({ lr: 0.06 }), false);
  assert.equal(space.contains({ lr: 0.05 }), true);
});

void test('a ban on a name declared under two levels of one factor applies to each branch it can match', () => {
  const space = new SearchSpace(
    {
      search: [
        {
          value: 'dense',
          source: 'dense retrieval alone',
          factors: { embedder: [{ value: 'bge-small', source: 'BAAI card' }] },
        },
        {
          value: 'hybrid',
          source: 'dense and BM25 fused by RRF',
          factors: {
            embedder: [
              { value: 'bge-small', source: 'BAAI card' },
              { value: 'gemma2', source: 'EmbeddingGemma 2 card' },
            ],
          },
        },
      ],
    },
    { bans: [{ when: { embedder: ['gemma2'] }, source: 'no GPU' }] },
  );

  assert.equal(space.contains({ search: 'hybrid', embedder: 'gemma2' }), false);
  assert.equal(
    space.contains({ search: 'dense', embedder: 'bge-small' }),
    true,
  );
});

const branchy = {
  model: [
    { value: 'bge-small', source: 'BAAI card' },
    {
      value: 'gemma2',
      source: 'EmbeddingGemma 2 card',
      factors: { dims: [{ value: 768, source: 'card' }] },
    },
    {
      value: 'qwen3',
      source: 'Qwen3-Embedding card',
      factors: { pooling: [{ value: 'last', source: 'card' }] },
    },
  ],
  batch: { type: 'int', low: 8, high: 64, step: 8, source: 'TEI' },
  lr: { type: 'float', low: 0, high: 1, source: 'Adam' },
};

void test.each(
  [
    { name: 'names no factor', when: {}, words: [] },
    { name: 'names an unknown factor', when: { k1: [1.2] }, words: ['k1'] },
    {
      name: 'lists a value that is not a level',
      when: { model: ['e5'] },
      words: ['model', 'e5'],
    },
    {
      name: 'lists a value outside its range',
      when: { batch: [72] },
      words: ['batch', '72'],
    },
    {
      name: 'lists a value off the steps of its range',
      when: { batch: [12] },
      words: ['batch', '12'],
    },
    {
      name: 'lists values of a continuous range',
      when: { lr: [0.5] },
      words: ['lr'],
    },
    {
      name: 'bounds a factor that is not a range',
      when: { model: { gt: 1 } },
      words: ['model'],
    },
    {
      name: 'gives a bound with no bound',
      when: { batch: {} },
      words: ['batch'],
    },
    {
      name: 'names two factors that never appear together',
      when: { dims: [768], pooling: ['last'] },
      words: ['dims', 'pooling'],
    },
    {
      name: 'lists only parent levels that do not own another factor it names',
      when: { model: ['bge-small', 'qwen3'], dims: [768] },
      words: ['model', 'dims'],
    },
  ],
  (row) =>
    test(`a ban that ${row.name} is refused, and the error names its source and the factor`, () => {
      assert.throws(
        () =>
          declareUntyped(branchy, {
            bans: [{ when: row.when, source: 'a cited fact' }],
          }),
        refusedFor('a cited fact', ...row.words),
      );
    }),
);

void test.each(
  [
    { name: 'empty', source: '' },
    { name: 'blank', source: ' \t' },
  ],
  (row) =>
    test(`a ban with an ${row.name} source is refused, and the error names its factor`, () => {
      assert.throws(
        () =>
          declareUntyped(branchy, {
            bans: [{ when: { model: ['qwen3'] }, source: row.source }],
          }),
        refusedFor('model', 'source'),
      );
    }),
);
