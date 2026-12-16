import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  Configuration,
  type Factors,
  type Range,
  SearchSpace,
} from '../space.ts';
import { refusedFor } from '../testing/refused-for.ts';
import { neighbourhood } from './neighbourhood.ts';

const rerankerSpace = () =>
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
          batch: { type: 'int', low: 8, high: 64, step: 8, source: 'test' },
        },
      },
    ],
    rrfK: [
      { value: 60, source: 'Cormack 2009' },
      { value: 2, source: 'Qdrant DEFAULT_RRF_K' },
    ],
  });

void test('a factor of levels takes each of its other levels, in declared order and grid order', () => {
  const space = new SearchSpace({
    a: [
      { value: 'x', source: 'test' },
      { value: 'y', source: 'test' },
      { value: 'z', source: 'test' },
    ],
    b: [
      { value: 1, source: 'test' },
      { value: 2, source: 'test' },
    ],
  });

  const design = neighbourhood(space, space.configuration({ a: 'y', b: 1 }));

  assert.deepEqual(
    design.map((configuration) => configuration.values),
    [
      { a: 'x', b: 1 },
      { a: 'z', b: 1 },
      { a: 'y', b: 2 },
    ],
  );
});

void test.each(
  [
    {
      name: 'an int range at its low bound',
      range: { type: 'int', low: 1, high: 5, source: 'test' },
      value: 1,
      expected: [2],
    },
    {
      name: 'an int range in the middle',
      range: { type: 'int', low: 1, high: 5, source: 'test' },
      value: 3,
      expected: [2, 4],
    },
    {
      name: 'an int range at its high bound',
      range: { type: 'int', low: 1, high: 5, source: 'test' },
      value: 5,
      expected: [4],
    },
    {
      name: 'a stepped int range in the middle',
      range: { type: 'int', low: 0, high: 100, step: 25, source: 'test' },
      value: 50,
      expected: [25, 75],
    },
    {
      name: 'a stepped float range in the middle',
      range: { type: 'float', low: 0.1, high: 0.5, step: 0.1, source: 'test' },
      value: 0.3,
      expected: [0.2, 0.4],
    },
    {
      name: 'a stepped float range at its high bound',
      range: { type: 'float', low: 0.1, high: 0.5, step: 0.1, source: 'test' },
      value: 0.5,
      expected: [0.4],
    },
    {
      name: 'a log int range',
      range: { type: 'int', low: 1, high: 1000, log: true, source: 'test' },
      value: 10,
      expected: [9, 11],
    },
  ] satisfies {
    name: string;
    range: Range;
    value: number;
    expected: number[];
  }[],
  ({ name, range, value, expected }) =>
    test(`${name} changes to ${expected.join(' and ')}`, () => {
      const space = new SearchSpace({ n: range });

      const design = neighbourhood(space, space.configuration({ n: value }));

      assert.deepEqual(
        design.map((configuration) => configuration.values),
        expected.map((n) => ({ n })),
      );
    }),
);

void test('a continuous range among the factors that exist is refused by name', () => {
  const space = new SearchSpace({
    mode: [
      { value: 'fixed', source: 'test' },
      {
        value: 'tuned',
        source: 'test',
        factors: { rate: { type: 'float', low: 0, high: 1, source: 'test' } },
      },
    ],
  });

  assert.throws(
    () =>
      neighbourhood(space, space.configuration({ mode: 'tuned', rate: 0.5 })),
    refusedFor('"rate"', 'continuous'),
  );
});

void test('a continuous range under a level the configuration does not choose is not refused', () => {
  const space = new SearchSpace({
    mode: [
      { value: 'fixed', source: 'test' },
      {
        value: 'tuned',
        source: 'test',
        factors: { rate: { type: 'float', low: 0, high: 1, source: 'test' } },
      },
    ],
  });

  const design = neighbourhood(space, space.configuration({ mode: 'fixed' }));

  assert.deepEqual(
    design.map((configuration) => configuration.values),
    [{ mode: 'tuned', rate: 0 }],
  );
});

void test('leaving a level that owns factors removes them, and its own factors change after it', () => {
  const space = rerankerSpace();

  const design = neighbourhood(
    space,
    space.configuration({
      reranker: 'minilm-l6',
      depth: 100,
      batch: 16,
      rrfK: 60,
    }),
  );

  assert.deepEqual(
    design.map((configuration) => configuration.values),
    [
      { reranker: 'off', rrfK: 60 },
      { reranker: 'minilm-l6', depth: 40, batch: 16, rrfK: 60 },
      { reranker: 'minilm-l6', depth: 100, batch: 8, rrfK: 60 },
      { reranker: 'minilm-l6', depth: 100, batch: 24, rrfK: 60 },
      { reranker: 'minilm-l6', depth: 100, batch: 16, rrfK: 2 },
    ],
  );
});

void test('choosing a level that owns factors starts them at the first level and the low of a range', () => {
  const space = rerankerSpace();

  const design = neighbourhood(
    space,
    space.configuration({ reranker: 'off', rrfK: 2 }),
  );

  assert.deepEqual(
    design.map((configuration) => configuration.values),
    [
      { reranker: 'minilm-l6', depth: 40, batch: 8, rrfK: 2 },
      { reranker: 'off', rrfK: 60 },
    ],
  );
});

void test('a name declared under two levels takes the first level of the new declaration', () => {
  const space = new SearchSpace({
    model: [
      {
        value: 'small',
        source: 'test',
        factors: {
          size: [
            { value: 1, source: 'test' },
            { value: 2, source: 'test' },
          ],
        },
      },
      {
        value: 'large',
        source: 'test',
        factors: {
          size: [
            { value: 30, source: 'test' },
            { value: 40, source: 'test' },
          ],
        },
      },
    ],
  });

  const design = neighbourhood(
    space,
    space.configuration({ model: 'small', size: 2 }),
  );

  assert.deepEqual(
    design.map((configuration) => configuration.values),
    [
      { model: 'large', size: 30 },
      { model: 'small', size: 1 },
    ],
  );
});

void test('a neighbour a ban rejects is left out', () => {
  const space = new SearchSpace(
    {
      a: [
        { value: 'x', source: 'test' },
        { value: 'y', source: 'test' },
        { value: 'z', source: 'test' },
      ],
      n: { type: 'int', low: 1, high: 5, source: 'test' },
    },
    { bans: [{ when: { a: ['z'], n: { gte: 3 } }, source: 'test' }] },
  );

  const design = neighbourhood(space, space.configuration({ a: 'y', n: 3 }));

  assert.deepEqual(
    design.map((configuration) => configuration.values),
    [
      { a: 'x', n: 3 },
      { a: 'y', n: 2 },
      { a: 'y', n: 4 },
    ],
  );
});

void test('a configuration that is not in the space is refused as space.configuration refuses it', () => {
  const space = new SearchSpace<Factors>({
    a: [
      { value: 'x', source: 'test' },
      { value: 'y', source: 'test' },
    ],
  });

  assert.throws(
    () => neighbourhood(space, new Configuration({ a: 'w' })),
    refusedFor('not a configuration of this space', '"w"'),
  );
});
