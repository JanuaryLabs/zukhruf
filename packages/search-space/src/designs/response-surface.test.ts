import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { nth } from '../nth.ts';
import { type Factors, SearchSpace, SearchSpaceError } from '../space.ts';
import { responseSurface } from './response-surface.ts';

// A continuous range from −1 to 1 holds its coded values as they are, so a design's values are its
// coded points.
const coded = { type: 'float', low: -1, high: 1, source: 'coded' } as const;

// pyDOE3 1.6.2 ccdesign(2, face='ccf') without its repeated centre points: ff2n(2), star(2), centre.
const CCF_2 = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [0, 0],
];

// pyDOE3 1.6.2 ccdesign(3, face='ccf') without its repeated centre points: ff2n(3), star(3), centre.
const CCF_3 = [
  [-1, -1, -1],
  [-1, -1, 1],
  [-1, 1, -1],
  [-1, 1, 1],
  [1, -1, -1],
  [1, -1, 1],
  [1, 1, -1],
  [1, 1, 1],
  [-1, 0, 0],
  [1, 0, 0],
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
  [0, 0, 0],
];

// pyDOE3 1.6.2 bbdesign(3) (its docstring) without its repeated centre points.
const BBD_3 = [
  [-1, -1, 0],
  [-1, 1, 0],
  [1, -1, 0],
  [1, 1, 0],
  [-1, 0, -1],
  [-1, 0, 1],
  [1, 0, -1],
  [1, 0, 1],
  [0, -1, -1],
  [0, -1, 1],
  [0, 1, -1],
  [0, 1, 1],
  [0, 0, 0],
];

const two: Factors = { a: coded, b: coded };
const three: Factors = { a: coded, b: coded, c: coded };

const asSet = (points: readonly (readonly unknown[])[]) =>
  new Set(points.map((point) => JSON.stringify(point)));

void test.each(
  [
    {
      name: 'a face-centred design over 2 ranges',
      factors: two,
      design: 'face-centered' as const,
      oracle: CCF_2,
    },
    {
      name: 'a face-centred design over 3 ranges',
      factors: three,
      design: 'face-centered' as const,
      oracle: CCF_3,
    },
    {
      name: 'a Box-Behnken design over 3 ranges',
      factors: three,
      design: 'box-behnken' as const,
      oracle: BBD_3,
    },
  ],
  (row) =>
    test(`${row.name} runs pyDOE3's coded points once each`, () => {
      const space = new SearchSpace(row.factors);
      const names = Object.keys(row.factors);

      const configurations = responseSurface(space, { design: row.design });

      const points = configurations.map((configuration) => {
        const values: Readonly<Record<string, unknown>> = configuration.values;
        return names.map((name) => values[name]);
      });
      assert.equal(points.length, row.oracle.length);
      assert.deepEqual(asSet(points), asSet(row.oracle));
    }),
);

void test('the middle of a log range is the geometric mean of its bounds', () => {
  const space = new SearchSpace({
    rate: { type: 'float', low: 1e-4, high: 1e-2, log: true, source: 'Adam' },
  });

  const configurations = responseSurface(space, { design: 'face-centered' });

  const rates = configurations.map(
    (configuration) => configuration.values.rate,
  );
  assert.equal(rates.length, 3);
  assert.deepEqual([rates[0], rates[1]], [1e-4, 1e-2]);
  assert.ok(Math.abs(nth(rates, 2) - 1e-3) < 1e-15);
});

void test('the middle of an int range is an integer the space holds', () => {
  const space = new SearchSpace({
    concurrency: { type: 'int', low: 1, high: 4, source: 'vLLM' },
    batch: { type: 'int', low: 1, high: 64, log: true, source: 'TEI' },
  });

  const configurations = responseSurface(space, { design: 'face-centered' });

  const centre = nth(configurations, configurations.length - 1).values;
  assert.equal(centre.concurrency, 3);
  assert.equal(centre.batch, 8);
  for (const configuration of configurations)
    assert.ok(space.contains(configuration.values));
});

void test('a stepped range takes the middle step as its value', () => {
  const space = new SearchSpace({
    timeout: { type: 'float', low: 0.1, high: 0.5, step: 0.1, source: 'SLO' },
  });

  const configurations = responseSurface(space, { design: 'face-centered' });

  assert.deepEqual(
    configurations.map((configuration) => configuration.values.timeout),
    [0.1, 0.5, 0.3],
  );
});

void test('a stepped middle halfway between two steps takes the step above', () => {
  const space = new SearchSpace({
    timeout: { type: 'float', low: 0.1, high: 0.4, step: 0.1, source: 'SLO' },
  });

  const configurations = responseSurface(space, { design: 'face-centered' });

  assert.deepEqual(
    configurations.map((configuration) => configuration.values.timeout),
    [0.1, 0.4, 0.3],
  );
});

void test('points that snap to one configuration are kept once', () => {
  const space = new SearchSpace({
    replicas: { type: 'int', low: 1, high: 2, source: 'cluster' },
    load: coded,
  });

  const configurations = responseSurface(space, { design: 'face-centered' });

  // The middle of 1 and 2 snaps to 2, so the 9 coded points fall on 6 configurations.
  assert.equal(configurations.length, 6);
  assert.equal(
    new Set(configurations.map((configuration) => configuration.id)).size,
    6,
  );
});

void test('a design runs once per combination of the levels, over the ranges of that combination', () => {
  const space = new SearchSpace({
    engine: [
      { value: 'vllm', source: 'vLLM' },
      {
        value: 'tei',
        source: 'TEI',
        factors: { batch: coded },
      },
    ],
    load: coded,
  });

  const configurations = responseSurface(space, { design: 'face-centered' });

  const vllm = configurations.filter(
    (configuration) => configuration.values.engine === 'vllm',
  );
  const tei = configurations.filter(
    (configuration) => configuration.values.engine === 'tei',
  );
  assert.equal(vllm.length, 3);
  assert.equal(tei.length, 9);
  assert.deepEqual(configurations.slice(0, 3), vllm);
});

void test('a categorical factor multiplies the points per combination', () => {
  const space = new SearchSpace({
    model: [
      { value: 'minilm', source: 'MTEB' },
      { value: 'bge', source: 'MTEB' },
    ],
    a: coded,
    b: coded,
  });

  const configurations = responseSurface(space, { design: 'face-centered' });

  assert.equal(configurations.length, 2 * 9);
});

void test('a design drops the points a ban rejects', () => {
  const space = new SearchSpace(
    { a: coded, b: coded },
    { bans: [{ when: { a: { gt: 0 }, b: { gt: 0 } }, source: 'OOM' }] },
  );

  const configurations = responseSurface(space, { design: 'face-centered' });

  assert.equal(configurations.length, 8);
  assert.ok(
    configurations.every(
      (configuration) =>
        !(configuration.values.a === 1 && configuration.values.b === 1),
    ),
  );
});

void test('a Box-Behnken design over 2 ranges throws and names the combination', () => {
  const space = new SearchSpace({
    model: [{ value: 'bge', source: 'MTEB' }],
    a: coded,
    b: coded,
  });

  assert.throws(
    () => responseSurface(space, { design: 'box-behnken' }),
    (error) =>
      error instanceof SearchSpaceError &&
      error.message.includes('{"model":"bge"}') &&
      error.message.includes('at least 3'),
  );
});

void test('a combination with no range throws and names the combination', () => {
  const space = new SearchSpace({
    engine: [
      { value: 'vllm', source: 'vLLM' },
      { value: 'tei', source: 'TEI', factors: { batch: coded } },
    ],
  });

  assert.throws(
    () => responseSurface(space, { design: 'face-centered' }),
    (error) =>
      error instanceof SearchSpaceError &&
      error.message.includes('{"engine":"vllm"}') &&
      error.message.includes('no range factor'),
  );
});

void test('a design is legal, distinct and the same on every call', () => {
  const space = new SearchSpace({
    model: [
      { value: 'minilm', source: 'MTEB' },
      { value: 'bge', source: 'MTEB' },
    ],
    batch: { type: 'int', low: 1, high: 64, log: true, source: 'TEI' },
    timeout: { type: 'float', low: 0.5, high: 2, step: 0.5, source: 'SLO' },
    rate: { type: 'float', low: 1e-4, high: 1e-2, log: true, source: 'Adam' },
  });

  const first = responseSurface(space, { design: 'box-behnken' });
  const second = responseSurface(space, { design: 'box-behnken' });

  assert.equal(first.length, 2 * 13);
  assert.ok(
    first.every((configuration) => space.contains(configuration.values)),
  );
  assert.equal(
    new Set(first.map((configuration) => configuration.id)).size,
    first.length,
  );
  assert.deepEqual(
    first.map((configuration) => configuration.id),
    second.map((configuration) => configuration.id),
  );
});
