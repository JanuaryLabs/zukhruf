import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';

import { type RunsOptions, SearchSpace, grid, runs } from '../index.ts';

const design = () => [
  ...grid(
    new SearchSpace({
      embedder: [
        { value: 'bge-small', source: 'BAAI card' },
        { value: 'gemma2', source: 'EmbeddingGemma 2 card' },
        { value: 'qwen3', source: 'Qwen3-Embedding card' },
      ],
      rrfK: [
        { value: 60, source: 'Cormack 2009' },
        { value: 20, source: 'OpenSearch hybrid optimizer' },
        { value: 2, source: 'Qdrant DEFAULT_RRF_K' },
      ],
    }),
  ),
];

void test('without randomization the runs keep the standard order of the design', () => {
  const configurations = design();

  const list = runs(configurations, { randomize: false });

  assert.deepEqual(
    list.map((run) => run.configuration),
    configurations,
  );
  assert.deepEqual(
    list.map((run) => [
      run.order,
      run.standardOrder,
      run.replicate,
      run.repeat,
      run.block,
    ]),
    configurations.map((_, index) => [index, index, 0, 0, 'all']),
  );
});

void test('every configuration runs once per block, replicate and repeat, and order counts the list', () => {
  const configurations = design();

  const list = runs(configurations, {
    randomize: defaultRng(31957),
    replicates: 3,
    repeats: 2,
    blocks: ['laptop', 'server'],
  });

  assert.equal(list.length, configurations.length * 2 * 3 * 2);
  assert.deepEqual(
    list.map((run) => run.order),
    list.map((_, index) => index),
  );
  const counts = Map.groupBy(
    list,
    (run) =>
      `${run.block}/${run.replicate}/${run.repeat}/${run.configuration.id}`,
  );
  assert.equal(counts.size, list.length);
});

void test('the repeats of a run come back to back', () => {
  const configurations = design();

  const list = runs(configurations, {
    randomize: defaultRng(31957),
    repeats: 3,
  });

  for (let start = 0; start < list.length; start += 3) {
    const group = list.slice(start, start + 3);
    assert.deepEqual(
      group.map((run) => run.repeat),
      [0, 1, 2],
    );
    assert.equal(new Set(group.map((run) => run.standardOrder)).size, 1);
  }
});

void test('each replicate is a permutation of the design, shuffled on its own', () => {
  const configurations = design();

  const list = runs(configurations, {
    randomize: defaultRng(31957),
    replicates: 4,
  });

  const orders = Object.values(
    Object.groupBy(list, (run) => run.replicate),
  ).map((replicate) => replicate!.map((run) => run.standardOrder));
  assert.equal(orders.length, 4);
  for (const order of orders)
    assert.deepEqual(
      order.toSorted((a, b) => a - b),
      configurations.map((_, index) => index),
    );
  assert.ok(new Set(orders.map((order) => order.join())).size > 1);
  assert.ok(
    orders.some((order) => order.some((value, index) => value !== index)),
  );
});

void test('blocks come in declaration order, each holding all its replicates, shuffled inside', () => {
  const configurations = design();

  const list = runs(configurations, {
    randomize: defaultRng(31957),
    replicates: 2,
    blocks: ['monday', 'tuesday', 'wednesday'],
  });

  const perBlock = configurations.length * 2;
  assert.deepEqual(
    list.map((run) => run.block),
    ['monday', 'tuesday', 'wednesday'].flatMap((block) =>
      new Array<string>(perBlock).fill(block),
    ),
  );
  assert.deepEqual(
    list.map((run) => run.replicate),
    [0, 1, 2].flatMap(() =>
      [0, 1].flatMap((replicate) =>
        new Array<number>(configurations.length).fill(replicate),
      ),
    ),
  );
  const blockOrders = ['monday', 'tuesday', 'wednesday'].map((block) =>
    list
      .filter((run) => run.block === block)
      .map((run) => run.standardOrder)
      .join(),
  );
  assert.ok(new Set(blockOrders).size > 1);
});

void test('standardOrder points back to the configuration in the input', () => {
  const configurations = design();

  const list = runs(configurations, {
    randomize: defaultRng(31957),
    replicates: 2,
    repeats: 2,
  });

  for (const run of list)
    assert.equal(run.configuration, configurations[run.standardOrder]);
});

void test('the same seed gives the same runs', () => {
  const configurations = design();
  const options = (seed: number): RunsOptions => ({
    randomize: defaultRng(seed),
    replicates: 2,
    blocks: ['a', 'b'],
  });

  const list = runs(configurations, options(31957));
  const again = runs(configurations, options(31957));

  assert.deepEqual(
    again.map((run) => run.standardOrder),
    list.map((run) => run.standardOrder),
  );
});

void test.each(
  [
    { name: 'replicates of 0', options: { replicates: 0 }, word: 'replicates' },
    {
      name: 'replicates of 1.5',
      options: { replicates: 1.5 },
      word: 'replicates',
    },
    { name: 'repeats of 0', options: { repeats: 0 }, word: 'repeats' },
    {
      name: 'repeats of NaN',
      options: { repeats: Number.NaN },
      word: 'repeats',
    },
    {
      name: 'a block name used twice',
      options: { blocks: ['laptop', 'server', 'laptop'] as const },
      word: "'laptop'",
    },
  ],
  (row) =>
    test(`runs with ${row.name} throws RangeError`, () => {
      const configurations = design();

      assert.throws(
        () => runs(configurations, { randomize: false, ...row.options }),
        (error) =>
          error instanceof RangeError && error.message.includes(row.word),
      );
    }),
);
