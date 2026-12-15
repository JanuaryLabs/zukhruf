import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';

import { type Level, SearchSpace } from '../space.ts';
import { refusedFor } from '../testing/refused-for.ts';
import { grid } from './grid.ts';
import { sample } from './sample.ts';

void test('a stalled sample of a grid too large to list throws without listing it, naming the bans', () => {
  const space = new SearchSpace(
    {
      a: { type: 'int', low: 0, high: 99_999, source: 'any a' },
      b: { type: 'int', low: 0, high: 99_999, source: 'any b' },
    },
    { bans: [{ when: { a: { gte: 10 } }, source: 'only a below 10' }] },
  );

  assert.throws(
    () => sample(space, 5, defaultRng(1)),
    refusedFor('too large to list', 'Bans: "only a below 10".'),
  );
});

void test('a stalled sample of a space of more configurations than a grid can index says it is too large to list', () => {
  const any = (name: string) =>
    ({ type: 'int', low: 0, high: 1_000_000, source: `any ${name}` }) as const;
  const space = new SearchSpace(
    { a: any('a'), b: any('b'), c: any('c') },
    {
      bans: [
        { when: { a: { gte: 1 } }, source: 'only a 0' },
        { when: { b: { gte: 1 } }, source: 'only b 0' },
      ],
    },
  );

  assert.throws(
    () => sample(space, 5, defaultRng(1)),
    refusedFor('1,000,003,000,003,000,001 is too large to list'),
  );
});

void test('a stalled sample of a grid small enough to list fills from the rest of the legal grid', () => {
  const space = new SearchSpace(
    {
      a: { type: 'int', low: 0, high: 999, source: 'any a' },
      b: { type: 'int', low: 0, high: 99, source: 'any b' },
    },
    { bans: [{ when: { a: { gte: 10 } }, source: 'only a below 10' }] },
  );

  const drawn = sample(space, 1000, defaultRng(5));

  assert.deepEqual(
    drawn.map((configuration) => configuration.id).sort(),
    [...grid(space)].map((configuration) => configuration.id).sort(),
  );
});

void test('a sample of an infinite space draws its continuous branches once the other branches are used up', () => {
  const plain: Level[] = Array.from({ length: 2000 }, (_, index) => ({
    value: `m${index}`,
    source: 'a fixed model',
  }));
  const space = new SearchSpace({
    model: [
      {
        value: 'tuned',
        source: 'a tuned model',
        factors: {
          lr: {
            type: 'float',
            low: 1e-5,
            high: 1e-1,
            log: true,
            source: 'Adam range',
          },
        },
      },
      ...plain,
    ],
  });

  const drawn = sample(space, 2100, defaultRng(0));

  assert.equal(drawn.length, 2100);
  assert.equal(
    new Set(drawn.map((configuration) => configuration.id)).size,
    2100,
  );
  for (const configuration of drawn)
    assert.ok(space.contains(configuration.values));
});

void test('a sample of an infinite space whose bans reject every continuous draw throws naming the bans', () => {
  const space = new SearchSpace(
    {
      model: [
        { value: 'small', source: 'a fixed model' },
        { value: 'large', source: 'a fixed model' },
        {
          value: 'tuned',
          source: 'a tuned model',
          factors: {
            lr: { type: 'float', low: 0, high: 1, source: 'any rate' },
          },
        },
      ],
    },
    { bans: [{ when: { lr: { gte: 0 } }, source: 'no tuned rate' }] },
  );

  assert.throws(
    () => sample(space, 3, defaultRng(7)),
    refusedFor(
      '2 of 3 configurations',
      'the bans reject the draws from the continuous ranges',
      'Bans: "no tuned rate".',
    ),
  );
});
