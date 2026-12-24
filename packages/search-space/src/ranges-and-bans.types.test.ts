// Claims that only the type checker sees (ADRs 0007 and 0008). They hold when typecheck passes:
// each @ts-expect-error must meet an error, and each Equal must be true.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  type Ban,
  type Bound,
  SearchSpace,
  SearchSpaceError,
  grid,
} from './index.ts';

type Equal<A, B> =
  (<T>(given: T) => T extends A ? 1 : 2) extends <T>(
    given: T,
  ) => T extends B ? 1 : 2
    ? true
    : false;
const holds = <T extends true>(proof?: T): T | undefined => proof;

const factors = {
  reranker: [
    { value: 'off', source: 'recall without a reranker' },
    {
      value: 'minilm-l6',
      source: 'recall today',
      factors: {
        depth: { type: 'int', low: 10, high: 100, source: 'recall today' },
      },
    },
  ],
  lr: { type: 'float', low: 1e-5, high: 1e-1, log: true, source: 'Adam' },
} as const;

void test('a range factor has number values, and a conditional range is readable after narrowing', () => {
  const space = new SearchSpace({
    ...factors,
    lr: { type: 'float', low: 0, high: 1, step: 0.5, source: 'Adam' },
  });
  const { values } = grid(space).at(0);

  holds<Equal<typeof values.lr, number>>();
  holds<Equal<typeof values.reranker, 'off' | 'minilm-l6'>>();
  if (values.reranker === 'minilm-l6')
    holds<Equal<typeof values.depth, number>>();
  // @ts-expect-error depth does not exist where the reranker is off
  assert.equal(values.depth, undefined);
});

void test('a ban names only factors of the space, conditional ones included', () => {
  const space = new SearchSpace(factors, {
    bans: [{ when: { depth: { gt: 50 }, lr: { lt: 1e-4 } }, source: 'slow' }],
  });

  assert.equal(space.bans.length, 1);
  assert.throws(
    () =>
      new SearchSpace(factors, {
        bans: [
          {
            when: {
              // @ts-expect-error rrfK is not a factor of this space
              rrfK: [60],
            },
            source: 'a fact',
          },
        ],
      }),
    SearchSpaceError,
  );
});

void test('a range with both step and log does not compile, and is refused when it runs', () => {
  assert.throws(
    () =>
      new SearchSpace({
        // @ts-expect-error a range takes a step or a log scale, not both
        lr: {
          type: 'float',
          low: 1,
          high: 2,
          step: 0.5,
          log: true,
          source: 's',
        },
      }),
    SearchSpaceError,
  );
});

void test('a ban takes for each factor only the clauses its domain accepts', () => {
  type When = Ban<typeof factors>['when'];

  holds<
    Equal<
      NonNullable<When['reranker']>,
      readonly ['off' | 'minilm-l6', ...('off' | 'minilm-l6')[]]
    >
  >();
  holds<
    Equal<NonNullable<When['depth']>, readonly [number, ...number[]] | Bound>
  >();
  holds<Equal<NonNullable<When['lr']>, Bound>>();
  const space = new SearchSpace(factors, {
    bans: [
      {
        when: { reranker: ['minilm-l6'], depth: [10, 20], lr: { lt: 1e-3 } },
        source: 'a fact',
      },
      { when: { depth: { gte: 90 } }, source: 'a fact' },
    ],
  });

  assert.equal(space.bans.length, 2);
});

void test('a name declared under two levels takes the clauses of either declaration', () => {
  const branches = {
    search: [
      {
        value: 'dense',
        source: 'dense retrieval alone',
        factors: {
          k: [
            { value: 10, source: 'a default' },
            { value: 50, source: 'a deeper read' },
          ],
        },
      },
      {
        value: 'hybrid',
        source: 'dense and BM25',
        factors: { k: { type: 'float', low: 0, high: 1, source: 'a weight' } },
      },
    ],
  } as const;
  type When = Ban<typeof branches>['when'];

  holds<
    Equal<NonNullable<When['k']>, readonly [10 | 50, ...(10 | 50)[]] | Bound>
  >();
});

void test('a ban whose clause its factor does not accept does not compile, and is refused when it runs', () => {
  const declare = (when: Ban<typeof factors>['when']) =>
    new SearchSpace(factors, { bans: [{ when, source: 'a fact' }] });

  // @ts-expect-error a levels factor takes a list of its levels, not a bound
  assert.throws(() => declare({ reranker: { gt: 1 } }), SearchSpaceError);
  // @ts-expect-error 'on' is not a level of the reranker
  assert.throws(() => declare({ reranker: ['on'] }), SearchSpaceError);
  // @ts-expect-error a continuous range holds no list of values; it takes a bound
  assert.throws(() => declare({ lr: [0.01] }), SearchSpaceError);
  // @ts-expect-error a range holds numbers
  assert.throws(() => declare({ depth: ['10'] }), SearchSpaceError);
});
