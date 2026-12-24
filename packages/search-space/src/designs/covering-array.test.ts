import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  type Configuration,
  type Factors,
  SearchSpace,
  coveringArray,
  grid,
} from '../index.ts';
import { nth } from '../nth.ts';
import { refusedFor } from '../testing/refused-for.ts';

const readme = () =>
  new SearchSpace({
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
  });

const steppedWithBan = () =>
  new SearchSpace(
    {
      cores: { type: 'int', low: 2, high: 8, step: 2, source: 'c7i sizes' },
      temperature: {
        type: 'float',
        low: 0,
        high: 0.3,
        step: 0.1,
        source: 'OpenAI API range',
      },
      cache: [
        { value: true, source: 'default' },
        { value: false, source: 'cold start' },
      ],
      model: [
        { value: 'small', source: 'card' },
        { value: 'large', source: 'card' },
      ],
    },
    {
      bans: [
        {
          when: { cores: { lt: 4 }, model: ['large'] },
          source: 'large does not fit on 2 cores',
        },
      ],
    },
  );

// ADR 0002: two levels of `index` each own a factor named `m`; the ban reaches into one branch.
const sameName = () =>
  new SearchSpace(
    {
      index: [
        { value: 'flat', source: 'exact search' },
        {
          value: 'hnsw',
          source: 'hnswlib',
          factors: {
            m: [
              { value: 16, source: 'hnswlib default' },
              { value: 32, source: 'Qdrant default' },
            ],
          },
        },
        {
          value: 'ivf',
          source: 'faiss',
          factors: {
            m: [
              { value: 32, source: 'faiss example' },
              { value: 64, source: 'faiss example' },
              { value: 128, source: 'faiss example' },
            ],
          },
        },
      ],
      batch: [
        { value: 8, source: 'small' },
        { value: 64, source: 'large' },
      ],
      quantize: [
        { value: true, source: 'int8' },
        { value: false, source: 'float32' },
      ],
    },
    {
      bans: [
        {
          when: { m: [64, 128], quantize: [true] },
          source: 'int8 loses recall at a wide m',
        },
      ],
    },
  );

// A grandchild: `ef` exists only under `graph: 'hnsw'`, which exists only under `index: 'ann'`.
const nested = () =>
  new SearchSpace({
    index: [
      { value: 'flat', source: 'exact search' },
      {
        value: 'ann',
        source: 'approximate search',
        factors: {
          graph: [
            {
              value: 'hnsw',
              source: 'hnswlib',
              factors: {
                ef: [
                  { value: 64, source: 'hnswlib default' },
                  { value: 128, source: 'Qdrant default' },
                ],
              },
            },
            { value: 'nsg', source: 'NSG paper' },
          ],
        },
      },
    ],
    batch: [
      { value: 8, source: 'small' },
      { value: 64, source: 'large' },
    ],
    warm: [
      { value: true, source: 'warm cache' },
      { value: false, source: 'cold cache' },
    ],
  });

// Two levels own a factor `mode` that shares the value 'on', and only the first 'on' owns `depth`:
// the value of `mode` alone cannot say whether `depth` exists.
const ambiguous = () =>
  new SearchSpace({
    kind: [
      {
        value: 'a',
        source: 'a',
        factors: {
          mode: [
            {
              value: 'on',
              source: 'on',
              factors: {
                depth: [
                  { value: 1, source: '1' },
                  { value: 2, source: '2' },
                ],
              },
            },
            { value: 'off', source: 'off' },
          ],
        },
      },
      {
        value: 'b',
        source: 'b',
        factors: {
          mode: [
            { value: 'on', source: 'on' },
            { value: 'auto', source: 'auto' },
          ],
        },
      },
    ],
    size: [
      { value: 's', source: 's' },
      { value: 'l', source: 'l' },
    ],
  });

// The oracle: every combination of `t` factor values that one configuration holds.
const tuples = <F extends Factors>(
  configuration: Configuration<F>,
  t: number,
): string[] => {
  const entries = Object.entries(configuration.values).sort(([a], [b]) => {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });
  const found: string[] = [];
  const choose = (start: number, chosen: [string, unknown][]) => {
    if (chosen.length === t) {
      found.push(JSON.stringify(chosen));
      return;
    }
    for (let index = start; index < entries.length; index++)
      choose(index + 1, [...chosen, nth(entries, index)]);
  };
  choose(0, []);
  return found;
};

// Every legal configuration from the grid, and what the covering array holds and misses.
const audit = <F extends Factors>(space: SearchSpace<F>, strength: number) => {
  const legal = new Set(
    [...grid(space)].flatMap((configuration) =>
      tuples(configuration, strength),
    ),
  );

  const design = coveringArray(space, { strength });

  const covered = new Set(
    design.flatMap((configuration) => tuples(configuration, strength)),
  );
  return {
    illegal: design.filter(
      (configuration) => !space.contains(configuration.values),
    ),
    missing: [...legal.difference(covered)],
  };
};

const audits = {
  readme: (strength: number) => audit(readme(), strength),
  steppedWithBan: (strength: number) => audit(steppedWithBan(), strength),
  sameName: (strength: number) => audit(sameName(), strength),
  nested: (strength: number) => audit(nested(), strength),
  ambiguous: (strength: number) => audit(ambiguous(), strength),
};

void test.each(
  Object.entries(audits).flatMap(([name, run]) =>
    [1, 2, 3].map((strength) => ({ name, run, strength })),
  ),
  (row) =>
    test(`the ${row.name} space at strength ${row.strength} holds only legal configurations and every legal combination`, () => {
      const { illegal, missing } = row.run(row.strength);

      assert.deepEqual(illegal, []);
      assert.deepEqual(missing, []);
    }),
);

void test('strength 1 puts each level of each factor in at least one configuration', () => {
  const space = sameName();

  const design = coveringArray(space, { strength: 1 });

  const seen = new Set(
    design.flatMap((configuration) =>
      Object.entries(configuration.values).map((entry) =>
        JSON.stringify(entry),
      ),
    ),
  );
  assert.deepEqual(
    [
      ['index', 'flat'],
      ['index', 'hnsw'],
      ['index', 'ivf'],
      ['m', 16],
      ['m', 32],
      ['m', 64],
      ['m', 128],
      ['batch', 8],
      ['batch', 64],
      ['quantize', true],
      ['quantize', false],
    ].filter((entry) => !seen.has(JSON.stringify(entry))),
    [],
  );
  assert.ok(design.length < [...grid(space)].length);
});

void test('the same space and strength give the same configurations', () => {
  const first = coveringArray(steppedWithBan(), { strength: 2 });

  const second = coveringArray(steppedWithBan(), { strength: 2 });

  assert.deepEqual(
    first.map((configuration) => configuration.id),
    second.map((configuration) => configuration.id),
  );
});

void test.each(
  [
    { name: '0', strength: 0 },
    { name: '1.5', strength: 1.5 },
    { name: 'NaN', strength: Number.NaN },
    { name: 'above the number of factors', strength: 4 },
  ],
  (row) =>
    test(`a strength of ${row.name} throws RangeError`, () => {
      const space = readme();

      assert.throws(
        () => coveringArray(space, { strength: row.strength }),
        RangeError,
      );
    }),
);

void test('a continuous range throws SearchSpaceError that names the factor', () => {
  const space = new SearchSpace({
    learningRate: {
      type: 'float',
      low: 1e-5,
      high: 1e-1,
      log: true,
      source: 'Bengio 2012',
    },
    batch: [{ value: 8, source: 'small' }],
  });

  assert.throws(
    () => coveringArray(space, { strength: 1 }),
    refusedFor('learningRate'),
  );
});
