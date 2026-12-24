import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { nth } from '../nth.ts';
import { type Level, SearchSpace } from '../space.ts';
import { refusedFor } from '../testing/refused-for.ts';
import { type Estimate, type MainEffects, mainEffects } from './index.ts';

const twoLevels = (name: string): [Level, ...Level[]] => [
  { value: `${name}0`, source: 'test' },
  { value: `${name}1`, source: 'test' },
];

// The L4 orthogonal array of three two-level factors.
const L4: readonly (readonly [number, number, number])[] = [
  [0, 0, 0],
  [0, 1, 1],
  [1, 0, 1],
  [1, 1, 0],
];

const mean = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0) / values.length;

void test('in a balanced 2^3 orthogonal array with replicates each effect is its level mean minus the grand mean', () => {
  const space = new SearchSpace({
    a: twoLevels('a'),
    b: twoLevels('b'),
    c: twoLevels('c'),
  });
  const responses = [0.3, -0.2].flatMap((noise) =>
    L4.map(([a, b, c], row) => ({
      configuration: space.configuration({
        a: `a${a}`,
        b: `b${b}`,
        c: `c${c}`,
      }),
      value: 10 + 2 * a - 3 * b + 0.5 * c + noise * (row + 1),
    })),
  );

  const [result] = mainEffects(space, responses);

  const grand = mean(responses.map(({ value }) => value));
  assert.ok(result);
  assert.ok(Math.abs(result.mean.estimate - grand) <= 1e-12);
  for (const { name, levels } of result.factors)
    for (const { value, effect } of levels) {
      const levelMean = mean(
        responses
          .filter(
            ({ configuration }) =>
              new Map(Object.entries(configuration.values)).get(name) === value,
          )
          .map(({ value: response }) => response),
      );
      assert.ok(
        Math.abs(effect.estimate - (levelMean - grand)) <= 1e-12,
        `${name}=${String(value)}: ${effect.estimate} != ${levelMean - grand}`,
      );
    }
  assert.deepEqual(result.branch, {});
  assert.equal(result.residualDf, 4);
});

void test('a flat space gives one result whose factors and levels follow the declaration', () => {
  const space = new SearchSpace({
    a: twoLevels('a'),
    b: twoLevels('b'),
    c: twoLevels('c'),
  });
  const responses = [1, 2].flatMap((replicate) =>
    L4.map(([a, b, c]) => ({
      configuration: space.configuration({
        a: `a${a}`,
        b: `b${b}`,
        c: `c${c}`,
      }),
      value: replicate + a + b,
    })),
  );

  const results = mainEffects(space, responses);

  assert.deepEqual(
    results.map(({ factors }) =>
      factors.map(({ name, levels }) => [
        name,
        levels.map(({ value }) => value),
      ]),
    ),
    [
      [
        ['a', ['a0', 'a1']],
        ['b', ['b0', 'b1']],
        ['c', ['c0', 'c1']],
      ],
    ],
  );
});

void test('a range factor is coded by the values the responses hold, in ascending order', () => {
  const space = new SearchSpace({
    topK: { type: 'int', low: 0, high: 100, step: 10, source: 'test' },
  });
  const responses = [50, 10, 30, 10, 50, 30].map((topK, at) => ({
    configuration: space.configuration({ topK }),
    value: topK / 10 + (at % 2) * 0.1,
  }));

  const [result] = mainEffects(space, responses);

  assert.deepEqual(
    result?.factors.map(({ levels }) => levels.map(({ value }) => value)),
    [[10, 30, 50]],
  );
});

void test('a conditional space gives one result per branch that holds responses, in grid order, each with its own factors', () => {
  const space = new SearchSpace({
    reranker: [
      { value: 'off', source: 'test' },
      {
        value: 'minilm',
        source: 'test',
        factors: { depth: twoLevels('depth') },
      },
      {
        value: 'bge',
        source: 'test',
        factors: { batch: twoLevels('batch') },
      },
    ],
    rrfK: twoLevels('rrfK'),
  });
  const offRuns = [0, 1, 0, 1].map((rrfK, at) => ({
    configuration: space.configuration({
      reranker: 'off',
      rrfK: `rrfK${rrfK}`,
    }),
    value: at + rrfK,
  }));
  const minilmRuns = [1, 2].flatMap((replicate) =>
    (
      [
        [0, 0],
        [0, 1],
        [1, 0],
        [1, 1],
      ] as const
    ).map(([depth, rrfK]) => ({
      configuration: space.configuration({
        reranker: 'minilm',
        depth: `depth${depth}`,
        rrfK: `rrfK${rrfK}`,
      }),
      value: replicate * depth + rrfK,
    })),
  );

  const results = mainEffects(space, [...minilmRuns, ...offRuns]);

  assert.deepEqual(
    results.map(({ branch, factors }) => ({
      branch,
      factors: factors.map(({ name }) => name),
    })),
    [
      { branch: { reranker: 'off' }, factors: ['rrfK'] },
      { branch: { reranker: 'minilm' }, factors: ['depth', 'rrfK'] },
    ],
  );
});

void test('factors the runs never vary apart are refused, naming the factor the runs cannot separate', () => {
  const space = new SearchSpace({
    a: twoLevels('a'),
    b: twoLevels('b'),
  });
  const responses = [1, 2, 3].flatMap((replicate) =>
    [0, 1].map((level) => ({
      configuration: space.configuration({ a: `a${level}`, b: `b${level}` }),
      value: replicate + level,
    })),
  );

  assert.throws(() => mainEffects(space, responses), refusedFor('"b"'));
});

void test('a factor the runs hold at one value is refused, naming it', () => {
  const space = new SearchSpace({
    a: twoLevels('a'),
    b: twoLevels('b'),
  });
  const responses = [1, 2, 3, 4].map((value) => ({
    configuration: space.configuration({ a: `a${value % 2}`, b: 'b0' }),
    value,
  }));

  assert.throws(() => mainEffects(space, responses), refusedFor('"b"'));
});

void test('a saturated design with no replicates is refused with a RangeError that asks to replicate the design', () => {
  const space = new SearchSpace({
    a: twoLevels('a'),
    b: twoLevels('b'),
    c: twoLevels('c'),
  });
  const responses = L4.map(([a, b, c], row) => ({
    configuration: space.configuration({
      a: `a${a}`,
      b: `b${b}`,
      c: `c${c}`,
    }),
    value: row,
  }));

  assert.throws(
    () => mainEffects(space, responses),
    (error) =>
      error instanceof RangeError &&
      error.message.includes('replicate the design'),
  );
});

void test('fewer runs than parameters are refused with a RangeError that asks to replicate the design', () => {
  const threeLevels = (name: string): [Level, ...Level[]] => [
    ...twoLevels(name),
    { value: `${name}2`, source: 'test' },
  ];
  const space = new SearchSpace({ a: threeLevels('a'), b: threeLevels('b') });
  const responses = [0, 1, 2].map((index) => ({
    configuration: space.configuration({ a: `a${index}`, b: `b${index}` }),
    value: index,
  }));

  assert.throws(
    () => mainEffects(space, responses),
    (error) =>
      error instanceof RangeError &&
      error.message.startsWith(
        'The 3 runs of the branch {} are fewer than its 5 parameters',
      ) &&
      error.message.includes('replicate the design'),
  );
});

void test('a factor declared with one level has no effect and is left out of the factors', () => {
  const space = new SearchSpace({
    a: twoLevels('a'),
    b: twoLevels('b'),
    c: twoLevels('c'),
    engine: [{ value: 'pg', source: 'the one database we run' }],
  });
  const responses = [0.3, -0.2].flatMap((noise) =>
    L4.map(([a, b, c], row) => ({
      configuration: space.configuration({
        a: `a${a}`,
        b: `b${b}`,
        c: `c${c}`,
        engine: 'pg',
      }),
      value: 10 + 2 * a + noise * (row + 1),
    })),
  );

  const [result] = mainEffects(space, responses);

  assert.deepEqual(
    result?.factors.map(({ name }) => name),
    ['a', 'b', 'c'],
  );
  assert.equal(result.residualDf, 4);
});

void test('a response whose configuration is not in the space is refused as space.configuration refuses it', () => {
  const space = new SearchSpace({ a: twoLevels('a') });
  const other = new SearchSpace({
    a: [...twoLevels('a'), { value: 'a2', source: 'test' }],
  });
  const responses = ['a0', 'a1', 'a2', 'a0'].map((a, value) => ({
    configuration: other.configuration({ a }),
    value,
  }));

  // The types refuse a configuration of another space; JavaScript callers do not.
  assert.throws(
    () => Reflect.apply(mainEffects, undefined, [space, responses]),
    refusedFor('not a configuration of this space', '"a2"'),
  );
});

void test('the level option sets the width of each interval around the same estimate', () => {
  const space = new SearchSpace({ a: twoLevels('a') });
  const responses = [1, 1.4, 2, 2.5, 0.8, 2.2].map((value, at) => ({
    configuration: space.configuration({ a: `a${at % 2}` }),
    value,
  }));

  const [wide] = mainEffects(space, responses);
  const [narrow] = mainEffects(space, responses, { level: 0.8 });

  const width = ({ interval }: Estimate) => interval.high - interval.low;
  const firstEffect = ({ factors }: MainEffects) =>
    nth(nth(factors, 0).levels, 0).effect;
  assert.ok(wide);
  assert.ok(narrow);
  assert.equal(narrow.mean.estimate, wide.mean.estimate);
  assert.ok(width(narrow.mean) < width(wide.mean));
  assert.ok(width(firstEffect(narrow)) < width(firstEffect(wide)));
});
