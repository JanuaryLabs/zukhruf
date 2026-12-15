// Claims that only the type checker sees (ADRs 0002 and 0003). They hold when typecheck passes:
// each @ts-expect-error must meet an error, and each Equal must be true.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SearchSpace, SearchSpaceError, grid } from './index.ts';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
const holds = <T extends true>(): T | undefined => undefined;

const space = new SearchSpace({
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

void test('a conditional factor is readable only after narrowing to its level, with literal types', () => {
  const { values } = grid(space).at(0);

  // @ts-expect-error depth does not exist where the reranker is off
  void values.depth;

  if (values.reranker === 'minilm-l6') {
    holds<Equal<typeof values.depth, 40 | 100>>();
  }
  holds<Equal<typeof values.rrfK, 60 | 2>>();
  holds<Equal<typeof values.reranker, 'off' | 'minilm-l6'>>();
});

void test('a level without a source does not compile, and is refused when it runs', () => {
  assert.throws(
    // @ts-expect-error source is required on every level
    () => new SearchSpace({ rrfK: [{ value: 60 }] }),
    SearchSpaceError,
  );
});

void test('a factor name shared by two exclusive levels takes each branch type after narrowing', () => {
  const branches = new SearchSpace({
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
  });
  const { values } = grid(branches).at(0);

  if (values.search === 'dense') {
    holds<Equal<typeof values.embedder, 'bge-small'>>();
  } else {
    holds<Equal<typeof values.embedder, 'bge-small' | 'gemma2'>>();
  }
});

void test('a space of independent factors with a million configurations has a small configuration type', () => {
  const ten = [
    { value: 0, source: 'level 0' },
    { value: 1, source: 'level 1' },
    { value: 2, source: 'level 2' },
    { value: 3, source: 'level 3' },
    { value: 4, source: 'level 4' },
    { value: 5, source: 'level 5' },
    { value: 6, source: 'level 6' },
    { value: 7, source: 'level 7' },
    { value: 8, source: 'level 8' },
    { value: 9, source: 'level 9' },
  ] as const;
  // 10^6 configurations: one object type with six union-typed properties, not a union of 10^6 objects.
  const wide = new SearchSpace({
    a: ten,
    b: ten,
    c: ten,
    d: ten,
    e: ten,
    f: ten,
  });

  const { values } = grid(wide).at(0);

  holds<Equal<typeof values.a, 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9>>();
  assert.deepEqual(wide.size, { kind: 'exact', count: 1_000_000n });
});

void test('configuration() takes only the values of a configuration, and contains() narrows unknown values', () => {
  assert.throws(
    // @ts-expect-error depth does not exist where the reranker is off
    () => space.configuration({ reranker: 'off', depth: 40, rrfK: 60 }),
    SearchSpaceError,
  );

  const stored: unknown = JSON.parse(
    '{"reranker":"minilm-l6","depth":40,"rrfK":2}',
  );
  if (space.contains(stored)) {
    holds<Equal<typeof stored.reranker, 'off' | 'minilm-l6'>>();
    assert.equal(space.configuration(stored).values.reranker, 'minilm-l6');
  } else assert.fail('the stored values are a configuration of the space');
});
