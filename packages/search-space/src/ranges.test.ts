import assert from 'node:assert/strict';
import { hash } from 'node:crypto';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';

import { SearchSpace, grid, sample } from './index.ts';
import { declareUntyped } from './testing/declare-untyped.ts';
import { refusedFor } from './testing/refused-for.ts';

void test('an int range holds every integer from low to high, in order', () => {
  const space = new SearchSpace({
    concurrency: { type: 'int', low: 1, high: 4, source: 'vLLM max-num-seqs' },
  });

  assert.deepEqual(space.size, { kind: 'exact', count: 4n });
  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values),
    [
      { concurrency: 1 },
      { concurrency: 2 },
      { concurrency: 3 },
      { concurrency: 4 },
    ],
  );
});

void test.each(
  [
    { name: 'an integer inside', value: 3, holds: true },
    { name: 'the low bound', value: 1, holds: true },
    { name: 'the high bound', value: 4, holds: true },
    { name: 'a fraction', value: 2.5, holds: false },
    { name: 'a value below low', value: 0, holds: false },
    { name: 'a value above high', value: 5, holds: false },
    { name: 'a number given as a string', value: '3', holds: false },
    { name: 'NaN', value: Number.NaN, holds: false },
  ],
  (row) =>
    test(`contains() is ${String(row.holds)} for ${row.name} of an int range`, () => {
      const space = new SearchSpace({
        concurrency: { type: 'int', low: 1, high: 4, source: 'vLLM' },
      });

      assert.equal(space.contains({ concurrency: row.value }), row.holds);
    }),
);

void test('an int range on a log scale still holds every integer', () => {
  const space = new SearchSpace({
    batch: { type: 'int', low: 1, high: 8, log: true, source: 'TEI' },
  });

  assert.deepEqual(space.size, { kind: 'exact', count: 8n });
  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values.batch),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
});

void test('a stepped int range holds low and each step up to high', () => {
  const space = new SearchSpace({
    batch: { type: 'int', low: 8, high: 64, step: 8, source: 'TEI' },
  });

  assert.deepEqual(space.size, { kind: 'exact', count: 8n });
  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values.batch),
    [8, 16, 24, 32, 40, 48, 56, 64],
  );
  assert.equal(space.contains({ batch: 12 }), false);
});

void test('a stepped float range gives the decimal values of its steps, not their float sums', () => {
  const space = new SearchSpace({
    dropout: { type: 'float', low: 0, high: 1, step: 0.1, source: 'BERT' },
  });

  assert.deepEqual(space.size, { kind: 'exact', count: 11n });
  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values.dropout),
    [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1],
  );
});

void test('a stepped float range in exponent notation gives decimal values too', () => {
  const space = new SearchSpace({
    eps: { type: 'float', low: 1e-7, high: 5e-7, step: 1e-7, source: 'Adam' },
  });

  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values.eps),
    [1e-7, 2e-7, 3e-7, 4e-7, 5e-7],
  );
});

void test('a value on a step within float error is the grid value, with one id', () => {
  const space = new SearchSpace({
    dropout: { type: 'float', low: 0, high: 1, step: 0.1, source: 'BERT' },
  });
  // 0.30000000000000004, above 0.3.
  const sum = 0.1 + 0.2;

  const configuration = space.configuration({ dropout: sum });

  assert.equal(space.contains({ dropout: sum }), true);
  assert.equal(space.contains({ dropout: 0.35 }), false);
  assert.equal(configuration.values.dropout, 0.3);
  assert.equal(configuration.id, grid(space).at(3).id);
});

void test('a value within float error of the last step is on the range, as it is of any other step', () => {
  const space = new SearchSpace({
    dropout: { type: 'float', low: 0, high: 0.3, step: 0.1, source: 'BERT' },
  });
  // 0.30000000000000004, above 0.3.
  const sum = 0.1 + 0.2;

  const configuration = space.configuration({ dropout: sum });

  assert.equal(space.contains({ dropout: sum }), true);
  assert.equal(space.contains({ dropout: 0.4 }), false);
  assert.equal(configuration.values.dropout, 0.3);
  assert.equal(configuration.id, grid(space).at(3).id);
});

void test('a continuous float range makes the space infinite, holds what lies in its bounds, and has no grid', () => {
  const space = new SearchSpace({
    lr: { type: 'float', low: 1e-5, high: 1e-1, log: true, source: 'Adam' },
    dropout: { type: 'float', low: 0, high: 0.5, source: 'BERT' },
  });

  assert.deepEqual(space.size, { kind: 'infinite' });
  assert.equal(space.contains({ lr: 3.3e-4, dropout: 0.123 }), true);
  assert.equal(space.contains({ lr: 0.2, dropout: 0.1 }), false);
  assert.equal(space.contains({ lr: 1e-3, dropout: -0.1 }), false);
  assert.throws(() => grid(space), refusedFor('lr', 'step'));
});

void test.each(
  [
    { name: 'an unknown type', range: { type: 'decimal', low: 0, high: 1 } },
    {
      name: 'a low that is not a number',
      range: { type: 'int', low: '1', high: 4 },
    },
    {
      name: 'an infinite high',
      range: { type: 'float', low: 0, high: Infinity },
    },
    { name: 'low equal to high', range: { type: 'int', low: 4, high: 4 } },
    { name: 'low above high', range: { type: 'int', low: 5, high: 4 } },
    {
      name: 'log with low 0',
      range: { type: 'float', low: 0, high: 1, log: true },
    },
    {
      name: 'log that is false',
      range: { type: 'float', low: 1, high: 2, log: false },
    },
    { name: 'a step of 0', range: { type: 'float', low: 0, high: 1, step: 0 } },
    {
      name: 'a negative step',
      range: { type: 'float', low: 0, high: 1, step: -0.1 },
    },
    {
      name: 'an int range with a fractional low',
      range: { type: 'int', low: 0.5, high: 4 },
    },
    {
      name: 'an int range with a fractional step',
      range: { type: 'int', low: 0, high: 4, step: 0.5 },
    },
    {
      name: 'a span that is not a whole number of steps',
      range: { type: 'float', low: 0, high: 1, step: 0.3 },
    },
    {
      name: 'both step and log',
      range: { type: 'float', low: 1, high: 2, step: 0.5, log: true },
    },
    {
      name: 'factors of its own',
      range: { type: 'int', low: 1, high: 4, factors: {} },
    },
    {
      name: 'a span too wide for a number',
      range: { type: 'float', low: -1.7e308, high: 1.7e308 },
    },
    {
      name: 'more steps than a number can count',
      range: { type: 'float', low: 0, high: 1e300, step: 1e-10 },
    },
  ],
  (row) =>
    test(`a range with ${row.name} is refused, and the error names the factor`, () => {
      assert.throws(
        () => declareUntyped({ batch: { ...row.range, source: 'TEI' } }),
        refusedFor('batch'),
      );
    }),
);

void test.each(
  [
    { name: 'empty', source: '' },
    { name: 'blank', source: ' \t' },
  ],
  (row) =>
    test(`a range with an ${row.name} source is refused, and the error names the factor`, () => {
      assert.throws(
        () =>
          declareUntyped({
            batch: { type: 'int', low: 1, high: 4, source: row.source },
          }),
        refusedFor('batch', 'source'),
      );
    }),
);

void test('a range may be a factor that a level owns', () => {
  const space = new SearchSpace({
    reranker: [
      { value: 'off', source: 'recall without a reranker' },
      {
        value: 'minilm-l6',
        source: 'recall today',
        factors: {
          depth: { type: 'int', low: 10, high: 12, source: 'recall today' },
        },
      },
    ],
  });

  assert.deepEqual(space.size, { kind: 'exact', count: 4n });
  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values),
    [
      { reranker: 'off' },
      { reranker: 'minilm-l6', depth: 10 },
      { reranker: 'minilm-l6', depth: 11 },
      { reranker: 'minilm-l6', depth: 12 },
    ],
  );
  assert.equal(space.contains({ reranker: 'off', depth: 10 }), false);
});

void test('an int range of every 32-bit seed is counted and indexed without listing it, which would not finish', () => {
  const space = new SearchSpace({
    model: [
      { value: 'bge-small', source: 'BAAI card' },
      { value: 'gemma2', source: 'EmbeddingGemma 2 card' },
    ],
    seed: { type: 'int', low: 0, high: 2 ** 31, source: 'the seed range' },
  });

  const design = grid(space);
  const last = design.at(design.length - 1);

  assert.deepEqual(space.size, { kind: 'exact', count: 2n * (2n ** 31n + 1n) });
  assert.deepEqual(last.values, { model: 'gemma2', seed: 2 ** 31 });
  assert.deepEqual(design.at(2 ** 31 + 1).values, {
    model: 'gemma2',
    seed: 0,
  });
});

void test('an int range of more values than a number counts exactly has its exact count', () => {
  const space = new SearchSpace({
    nonce: { type: 'int', low: 0, high: 2 ** 60, source: 'a 60-bit nonce' },
  });

  assert.deepEqual(space.size, { kind: 'exact', count: 2n ** 60n + 1n });
});

void test('a sample draws an int range on a log scale as Optuna does: half the draws of 1 to 1024 fall at or below 32', () => {
  const space = new SearchSpace({
    batch: { type: 'int', low: 1, high: 1024, log: true, source: 'TEI' },
    // Makes each draw a distinct configuration, so the sample keeps every draw of batch.
    jitter: { type: 'float', low: 0, high: 1, source: 'any jitter' },
  });

  const drawn = sample(space, 400, defaultRng(8));

  // Uniform in [log 0.5, log 1024.5]: P(batch <= 32) = log(65) / log(2049) = 0.55; evenly over the
  // integers it is 32 / 1024 = 0.03.
  const below = drawn.filter(({ values }) => values.batch <= 32).length / 400;
  assert.ok(Math.abs(below - 0.55) < 0.1, `P(batch <= 32) = ${below}`);
  assert.ok(drawn.every(({ values }) => Number.isInteger(values.batch)));
});

void test('a sample draws an int range wider than 2^32, such as a seed of 0 to 2^40, with values above 2^32', () => {
  const space = new SearchSpace({
    seed: { type: 'int', low: 0, high: 2 ** 40, source: 'a 40-bit seed' },
  });

  const drawn = sample(space, 20, defaultRng(3));

  assert.equal(new Set(drawn.map(({ id }) => id)).size, 20);
  assert.ok(drawn.every(({ values }) => space.contains(values)));
  assert.ok(drawn.some(({ values }) => values.seed > 2 ** 32));
});

void test('a sample over continuous, log and stepped ranges holds distinct legal configurations, the same for the same seed', () => {
  const space = new SearchSpace({
    lr: { type: 'float', low: 1e-5, high: 1e-1, log: true, source: 'Adam' },
    dropout: { type: 'float', low: 0, high: 0.5, source: 'BERT' },
    batch: { type: 'int', low: 8, high: 64, step: 8, source: 'TEI' },
    warmup: { type: 'float', low: 0, high: 1, step: 0.25, source: 'BERT' },
  });

  const drawn = sample(space, 400, defaultRng(31957));
  const again = sample(space, 400, defaultRng(31957));

  assert.equal(
    new Set(drawn.map((configuration) => configuration.id)).size,
    400,
  );
  for (const configuration of drawn)
    assert.ok(space.contains(configuration.values));
  assert.deepEqual(
    again.map((configuration) => configuration.id),
    drawn.map((configuration) => configuration.id),
  );
  assert.ok(
    drawn.every(({ values }) =>
      [0, 0.25, 0.5, 0.75, 1].includes(values.warmup),
    ),
  );
  // On a log scale half the draws fall below the geometric middle, 1e-3; on a linear scale 1%.
  const below = drawn.filter(({ values }) => values.lr < 1e-3).length / 400;
  assert.ok(Math.abs(below - 0.5) < 0.1, `P(lr < 1e-3) = ${below}`);
});

void test.each(
  [
    { name: 'empty', factors: {} },
    { name: 'a number', factors: 5 },
    { name: 'null', factors: null },
    { name: 'a list', factors: [] },
  ],
  (row) =>
    test(`a level whose factors are ${row.name} is refused, and the error names the factor and the level`, () => {
      assert.throws(
        () =>
          declareUntyped({
            mode: [
              { value: 'on', source: 'a source', factors: row.factors },
              { value: 'off', source: 'a source' },
            ],
          }),
        refusedFor('mode', 'on', 'factors'),
      );
    }),
);

void test('a space with no factor is refused', () => {
  assert.throws(() => declareUntyped({}), refusedFor('factor'));
});

void test('a level with a key other than value, source and factors is refused, and the error names the key', () => {
  assert.throws(
    () =>
      declareUntyped({
        a: [
          {
            value: 1,
            source: 'a source',
            factor: { b: [{ value: 2, source: 'a source' }] },
          },
        ],
      }),
    refusedFor('a', '1', '"factor"'),
  );
});

void test('a configuration id hashes the values as JSON with keys in code-unit order, integer-like names included', () => {
  const space = new SearchSpace({
    b: [{ value: 1, source: 'a source' }],
    10: [{ value: 1, source: 'a source' }],
    2: [{ value: 1, source: 'a source' }],
  });

  const configuration = space.configuration({ b: 1, 10: 1, 2: 1 });

  assert.equal(configuration.id, hash('sha256', '{"10":1,"2":1,"b":1}', 'hex'));
});

void test.each(
  [
    {
      name: 'options that are null',
      construct: () =>
        declareUntyped({ a: [{ value: 1, source: 'a source' }] }, null),
      words: ['bans'],
    },
    {
      name: 'a level that is null',
      construct: () => declareUntyped({ a: [null] }),
      words: ['a'],
    },
    {
      name: 'a level with a function in an extra key',
      construct: () =>
        declareUntyped({
          a: [{ value: 1, source: 'a source', note: () => 1 }],
        }),
      words: ['a', 'note'],
    },
    {
      name: 'a ban with a function in an extra key',
      construct: () =>
        declareUntyped(
          { a: [{ value: 1, source: 'a source' }] },
          { bans: [{ when: { a: [1] }, source: 'a source', note: () => 1 }] },
        ),
      words: ['ban'],
    },
  ],
  (row) =>
    test(`${row.name} is refused with a SearchSpaceError`, () => {
      assert.throws(row.construct, refusedFor(...row.words));
    }),
);
