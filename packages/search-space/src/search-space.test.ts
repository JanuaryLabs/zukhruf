import assert from 'node:assert/strict';
import { hash } from 'node:crypto';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';

import {
  type Factors,
  type Level,
  type Random,
  SearchSpace,
  SearchSpaceError,
  grid,
  sample,
} from './index.ts';
import { declareUntyped } from './testing/declare-untyped.ts';
import { refusedFor } from './testing/refused-for.ts';

const readmeSpace = () =>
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

void test('a factor with no levels is refused, and the error names the factor', () => {
  assert.throws(() => declareUntyped({ reranker: [] }), refusedFor('reranker'));
});

void test('two levels with one value in a factor are refused, and the error names the factor and the value', () => {
  assert.throws(
    () =>
      new SearchSpace({
        rrfK: [
          { value: 60, source: 'Cormack 2009' },
          { value: 60, source: 'Elasticsearch default' },
        ],
      }),
    refusedFor('rrfK', '60'),
  );
});

void test.each(
  [
    { name: 'empty', source: '' },
    { name: 'blank (spaces and a tab)', source: '   \t' },
  ],
  (row) =>
    test(`a level with an ${row.name} source is refused, and the error names the factor and the level`, () => {
      assert.throws(
        () =>
          new SearchSpace({
            reranker: [
              { value: 'off', source: 'recall without a reranker' },
              { value: 'minilm-l6', source: row.source },
            ],
          }),
        refusedFor('reranker', 'minilm-l6'),
      );
    }),
);

void test('a factor name used twice in the tree is refused, and the error names it', () => {
  assert.throws(
    () =>
      new SearchSpace({
        depth: [
          { value: 10, source: 'Elasticsearch rank_window_size default' },
        ],
        reranker: [
          {
            value: 'minilm-l6',
            source: 'recall today',
            factors: { depth: [{ value: 40, source: 'recall today' }] },
          },
        ],
      }),
    refusedFor('depth'),
  );
});

void test.each(
  [
    { name: 'NaN', value: Number.NaN },
    { name: 'Infinity', value: Number.POSITIVE_INFINITY },
    { name: 'null', value: null },
    { name: 'undefined', value: undefined },
    { name: 'an object', value: { k: 1 } },
    { name: 'an array', value: [1] },
    { name: 'a bigint', value: 10n },
  ],
  (row) =>
    test(`a level whose value is ${row.name} is refused`, () => {
      assert.throws(
        () =>
          declareUntyped({ rrfK: [{ value: row.value, source: 'a source' }] }),
        refusedFor('rrfK'),
      );
    }),
);

void test('the size of a conditional space is the product over factors of the sum over levels', () => {
  // A level with factors that is not the first level, and factors two levels deep:
  // chunking: off (1) + on × (512 × overlap {0, 128} (2) + 800 (1)) = 4; × embedder 3 = 12.
  const deep = new SearchSpace({
    embedder: [
      { value: 'bge-small', source: 'BAAI card' },
      { value: 'gemma2', source: 'EmbeddingGemma 2 card' },
      { value: 'qwen3', source: 'Qwen3-Embedding card' },
    ],
    chunking: [
      { value: 'off', source: 'recall today' },
      {
        value: 'on',
        source: 'Dai & Callan 2019 (MaxP)',
        factors: {
          tokens: [
            {
              value: 512,
              source: 'Azure AI Search',
              factors: {
                overlap: [
                  { value: 0, source: 'no overlap' },
                  { value: 128, source: 'Azure AI Search, 25%' },
                ],
              },
            },
            { value: 800, source: 'OpenAI file search' },
          ],
        },
      },
    ],
  });

  assert.deepEqual(readmeSpace().size, { kind: 'exact', count: 6n });
  assert.deepEqual(deep.size, { kind: 'exact', count: 12n });
  assert.deepEqual(
    [...grid(deep)].map((configuration) => configuration.values),
    ['bge-small', 'gemma2', 'qwen3'].flatMap((embedder) => [
      { embedder, chunking: 'off' },
      { embedder, chunking: 'on', tokens: 512, overlap: 0 },
      { embedder, chunking: 'on', tokens: 512, overlap: 128 },
      { embedder, chunking: 'on', tokens: 800 },
    ]),
  );
});

void test('the grid follows the declaration, last factor fastest, and at(i) is the i-th configuration', () => {
  const design = grid(readmeSpace());

  const listed = [...design];

  assert.equal(design.length, 6);
  assert.deepEqual(design.size, { kind: 'exact', count: 6n });
  assert.deepEqual(
    listed.map((configuration) => configuration.values),
    [
      { reranker: 'off', rrfK: 60 },
      { reranker: 'off', rrfK: 2 },
      { reranker: 'minilm-l6', depth: 40, rrfK: 60 },
      { reranker: 'minilm-l6', depth: 40, rrfK: 2 },
      { reranker: 'minilm-l6', depth: 100, rrfK: 60 },
      { reranker: 'minilm-l6', depth: 100, rrfK: 2 },
    ],
  );
  listed.forEach((configuration, index) => {
    assert.equal(design.at(index).id, configuration.id);
  });
  assert.deepEqual(Object.keys(design.at(4).values), [
    'reranker',
    'depth',
    'rrfK',
  ]);
});

void test('a conditional factor appears only in the configurations of its level', () => {
  const space = readmeSpace();

  const values = [...grid(space)].map((configuration) => configuration.values);

  assert.deepEqual(
    values.map((value) => [value.reranker, Object.hasOwn(value, 'depth')]),
    [
      ['off', false],
      ['off', false],
      ['minilm-l6', true],
      ['minilm-l6', true],
      ['minilm-l6', true],
      ['minilm-l6', true],
    ],
  );
});

void test.each(
  [
    { name: 'below 0', index: -1 },
    { name: 'equal to the size', index: 6 },
    { name: 'a fraction', index: 0.5 },
    { name: 'NaN', index: Number.NaN },
  ],
  (row) =>
    test(`at() with an index ${row.name} throws RangeError`, () => {
      assert.throws(() => grid(readmeSpace()).at(row.index), RangeError);
    }),
);

void test('the size and the last configuration of a space too large to list come without listing it', () => {
  const levels = (name: string): [Level, ...Level[]] => {
    const level = (value: number) => ({
      value,
      source: `${name} level ${value}`,
    });
    return [
      level(0),
      ...Array.from({ length: 99 }, (_, index) => level(index + 1)),
    ];
  };
  // 100^6 = 10^12 configurations: listing them would not finish.
  const space = new SearchSpace({
    a: levels('a'),
    b: levels('b'),
    c: levels('c'),
    d: levels('d'),
    e: levels('e'),
    f: levels('f'),
  });

  const design = grid(space);
  const last = design.at(design.length - 1);

  assert.deepEqual(space.size, { kind: 'exact', count: 10n ** 12n });
  assert.equal(design.length, 1e12);
  assert.deepEqual(last.values, { a: 99, b: 99, c: 99, d: 99, e: 99, f: 99 });
});

const million = (name: string) =>
  ({ type: 'int', low: 0, high: 1_000_000, source: `any ${name}` }) as const;

void test('a space of more configurations than a number counts exactly has its exact count, and a sample draws from it', () => {
  const space = new SearchSpace({
    a: million('a'),
    b: million('b'),
    c: million('c'),
  });

  const drawn = sample(space, 5, defaultRng(3));

  assert.deepEqual(space.size, { kind: 'exact', count: 1_000_001n ** 3n });
  assert.equal(new Set(drawn.map(({ id }) => id)).size, 5);
});

void test('grid() indexes a space of exactly Number.MAX_SAFE_INTEGER configurations', () => {
  // 2^53 − 1 = 6361 × 69431 × 20394401.
  const space = new SearchSpace({
    a: { type: 'int', low: 0, high: 6360, source: 'any a' },
    b: { type: 'int', low: 0, high: 69_430, source: 'any b' },
    c: { type: 'int', low: 0, high: 20_394_400, source: 'any c' },
  });

  const design = grid(space);

  assert.equal(design.length, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(design.at(design.length - 1).values, {
    a: 6360,
    b: 69_430,
    c: 20_394_400,
  });
});

void test('a sample holds distinct configurations of the space, the same for the same seed', () => {
  const space = new SearchSpace({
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
    k1: [
      { value: 1.2, source: 'Lucene BM25Similarity default' },
      { value: 0.9, source: 'Anserini default' },
    ],
  });

  const drawn = sample(space, 5, defaultRng(31957));
  const again = sample(space, 5, defaultRng(31957));

  assert.equal(drawn.length, 5);
  assert.equal(new Set(drawn.map((configuration) => configuration.id)).size, 5);
  for (const configuration of drawn)
    assert.ok(space.contains(configuration.values));
  assert.deepEqual(
    again.map((configuration) => configuration.id),
    drawn.map((configuration) => configuration.id),
  );
});

void test('a sample draws each level of a factor with equal chance, whatever factors the level owns', () => {
  const space = readmeSpace();
  const random = defaultRng(31957);
  const draws = 4000;

  let off = 0;
  for (let draw = 0; draw < draws; draw++) {
    const [drawn] = sample(space, 1, random);
    if (drawn?.values.reranker === 'off') off++;
  }

  // Configuration-uniform draws give 2 of 6, branch-uniform draws 1 of 2 (ADR 0006).
  assert.ok(Math.abs(off / draws - 0.5) < 0.03, `P(off) = ${off / draws}`);
});

void test('a sample of at least the size of the space is the whole space', () => {
  const space = readmeSpace();

  const drawn = sample(space, 10, defaultRng(2));

  assert.deepEqual(
    drawn.map((configuration) => configuration.id).sort(),
    [...grid(space)].map((configuration) => configuration.id).sort(),
  );
});

void test('a sample whose draws stop adding configurations fills from the rest of the grid, so it ends', () => {
  const space = readmeSpace();
  // Always the lowest integer: every draw is the first configuration of the grid.
  const stuck: Random = {
    integers: (low, _high, size) => Array.from({ length: size }, () => low),
    random: (size) => Array.from({ length: size }, () => 0),
    permutation: (n) => Array.from({ length: n }, (_, index) => index),
  };

  const drawn = sample(space, 6, stuck);

  assert.equal(drawn[0]?.id, grid(space).at(0).id);
  assert.deepEqual(
    drawn.map((configuration) => configuration.id).sort(),
    [...grid(space)].map((configuration) => configuration.id).sort(),
  );
});

void test.each(
  [
    { name: '0', n: 0 },
    { name: 'a negative number of', n: -1 },
    { name: 'a fraction of', n: 1.5 },
    { name: 'NaN', n: Number.NaN },
  ],
  (row) =>
    test(`a sample of ${row.name} configurations throws RangeError`, () => {
      assert.throws(
        () => sample(readmeSpace(), row.n, defaultRng(1)),
        (error: unknown) =>
          error instanceof RangeError &&
          error.message.includes('positive whole number'),
      );
    }),
);

void test('a configuration id is the SHA-256 of its values as JSON with sorted keys, the same in any declaration order', () => {
  const first = new SearchSpace({
    rrfK: [{ value: 60, source: 'Cormack 2009' }],
    reranker: [{ value: 'off', source: 'recall without a reranker' }],
  });
  const reordered = new SearchSpace({
    reranker: [{ value: 'off', source: 'recall without a reranker' }],
    rrfK: [{ value: 60, source: 'Cormack 2009' }],
  });

  const id = first.configuration({ reranker: 'off', rrfK: 60 }).id;

  assert.equal(
    id,
    hash('sha256', JSON.stringify({ reranker: 'off', rrfK: 60 }), 'hex'),
  );
  assert.equal(grid(reordered).at(0).id, id);
  // 'B' sorts before 'a' by code unit and after it by locale: the id uses code-unit order.
  assert.equal(
    new SearchSpace({
      a: [{ value: 1, source: 'a source' }],
      B: [{ value: 2, source: 'a source' }],
    }).configuration({ a: 1, B: 2 }).id,
    hash('sha256', JSON.stringify({ B: 2, a: 1 }), 'hex'),
  );
});

void test('the declaration is readable with every source, nested factors included', () => {
  const rows: [string, unknown, string][] = [];
  const walk = (factors: Factors) => {
    for (const [name, factor] of Object.entries(factors)) {
      if ('type' in factor) continue;
      for (const level of factor) {
        rows.push([name, level.value, level.source]);
        if (level.factors) walk(level.factors);
      }
    }
  };

  walk(readmeSpace().factors);

  assert.deepEqual(rows, [
    ['reranker', 'off', 'recall without a reranker'],
    ['reranker', 'minilm-l6', 'recall today'],
    ['depth', 40, 'recall today'],
    ['depth', 100, 'Vespa rerank-count default'],
    ['rrfK', 60, 'Cormack 2009'],
    ['rrfK', 2, 'Qdrant DEFAULT_RRF_K'],
  ]);
});

void test('a change to the declaration object after construction does not change the space', () => {
  const rrfK: [Level, ...Level[]] = [
    { value: 60, source: 'Cormack 2009' },
    { value: 2, source: 'Qdrant DEFAULT_RRF_K' },
  ];
  const space = new SearchSpace({ rrfK });

  rrfK.push({ value: 20, source: 'OpenSearch hybrid optimizer' });

  assert.deepEqual(space.size, { kind: 'exact', count: 2n });
  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values),
    [{ rrfK: 60 }, { rrfK: 2 }],
  );
  assert.equal(space.factors.rrfK.length, 2);
  assert.ok(Object.isFrozen(space.factors.rrfK));
});

void test('values of different types are different levels, and a boolean is a value', () => {
  const space = new SearchSpace({
    flag: [
      { value: 1, source: 'a number' },
      { value: '1', source: 'a string' },
      { value: true, source: 'a boolean' },
    ],
  });

  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values),
    [{ flag: 1 }, { flag: '1' }, { flag: true }],
  );
});

void test('a factor name repeated under two levels of one factor is allowed, each branch with its own levels', () => {
  const space = new SearchSpace({
    search: [
      {
        value: 'dense',
        source: 'dense retrieval alone',
        factors: {
          embedder: [{ value: 'bge-small', source: 'BAAI card' }],
        },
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
  });

  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values),
    [
      { search: 'dense', embedder: 'bge-small' },
      { search: 'hybrid', embedder: 'bge-small' },
      { search: 'hybrid', embedder: 'gemma2' },
    ],
  );
});

void test('a factor name in the subtrees of two factors that appear together is refused', () => {
  assert.throws(
    () =>
      new SearchSpace({
        dense: [
          {
            value: 'on',
            source: 'dense retrieval',
            factors: {
              embedder: [{ value: 'bge-small', source: 'BAAI card' }],
            },
          },
        ],
        rerank: [
          {
            value: 'on',
            source: 'a reranker',
            factors: {
              embedder: [{ value: 'gemma2', source: 'EmbeddingGemma 2 card' }],
            },
          },
        ],
      }),
    refusedFor('embedder'),
  );
});

void test('a space too large for an exact index has its exact count, and grid() refuses it naming the limit', () => {
  const levels = (name: string): [Level, ...Level[]] => {
    const level = (value: number) => ({
      value,
      source: `${name} level ${value}`,
    });
    return [
      level(0),
      ...Array.from({ length: 99 }, (_, index) => level(index + 1)),
    ];
  };

  // 100^9 = 10^18 configurations, above Number.MAX_SAFE_INTEGER.
  const space = new SearchSpace({
    a: levels('a'),
    b: levels('b'),
    c: levels('c'),
    d: levels('d'),
    e: levels('e'),
    f: levels('f'),
    g: levels('g'),
    h: levels('h'),
    i: levels('i'),
  });

  assert.deepEqual(space.size, { kind: 'exact', count: 10n ** 18n });
  assert.throws(
    () => grid(space),
    refusedFor('1000000000000000000', 'index', '9007199254740991'),
  );
});

void test('a declaration that is not an object is refused', () => {
  assert.throws(() => declareUntyped(null), SearchSpaceError);
});

void test('a level that owns two factors decodes every combination of them', () => {
  const space = new SearchSpace({
    reranker: [
      { value: 'off', source: 'recall without a reranker' },
      {
        value: 'minilm-l6',
        source: 'recall today',
        factors: {
          depth: [
            { value: 10, source: 'Elasticsearch rank_window_size default' },
            { value: 40, source: 'recall today' },
          ],
          textChars: [
            { value: 1500, source: 'recall today' },
            { value: 2048, source: 'the model maximum, in characters' },
          ],
        },
      },
    ],
  });

  assert.deepEqual(space.size, { kind: 'exact', count: 5n });
  assert.deepEqual(
    [...grid(space)].map((configuration) => configuration.values),
    [
      { reranker: 'off' },
      { reranker: 'minilm-l6', depth: 10, textChars: 1500 },
      { reranker: 'minilm-l6', depth: 10, textChars: 2048 },
      { reranker: 'minilm-l6', depth: 40, textChars: 1500 },
      { reranker: 'minilm-l6', depth: 40, textChars: 2048 },
    ],
  );
});

void test.each(
  [
    {
      name: 'a branch without its conditional factor',
      values: { reranker: 'off', rrfK: 60 },
      holds: true,
    },
    {
      name: 'a branch with its conditional factor',
      values: { reranker: 'minilm-l6', depth: 100, rrfK: 2 },
      holds: true,
    },
    {
      name: 'a conditional factor beside a level that does not own it',
      values: { reranker: 'off', depth: 40, rrfK: 60 },
      holds: false,
    },
    {
      name: 'a level without the factor it owns',
      values: { reranker: 'minilm-l6', rrfK: 60 },
      holds: false,
    },
    {
      name: 'a value that is not a level',
      values: { reranker: 'off', rrfK: 3 },
      holds: false,
    },
    {
      name: 'a number given as a string',
      values: { reranker: 'off', rrfK: '60' },
      holds: false,
    },
    { name: 'a missing factor', values: { reranker: 'off' }, holds: false },
    {
      name: 'a name that is not a factor',
      values: { reranker: 'off', rrfK: 60, k1: 1.2 },
      holds: false,
    },
    { name: 'null', values: null, holds: false },
  ],
  (row) =>
    test(`contains() is ${String(row.holds)} for ${row.name}`, () => {
      assert.equal(readmeSpace().contains(row.values), row.holds);
    }),
);

void test('configuration(values) is the configuration the grid holds for the same values', () => {
  const space = readmeSpace();
  const design = grid(space);

  const ids = [...design].map(
    (configuration) => space.configuration(configuration.values).id,
  );

  assert.deepEqual(
    ids,
    [...design].map((configuration) => configuration.id),
  );
});

void test('configuration(values) with values the space does not contain is refused', () => {
  // The types refuse these values; JavaScript callers give them.
  const space: { configuration(values: unknown): unknown } = readmeSpace();

  assert.throws(
    () => space.configuration({ reranker: 'off', depth: 40, rrfK: 60 }),
    refusedFor('depth'),
  );
});
