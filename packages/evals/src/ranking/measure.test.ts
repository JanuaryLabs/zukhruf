import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  AveragePrecision,
  BinaryPreference,
  HitRate,
  InferredAveragePrecision,
  type Measure,
  NormalizedDcg,
  RankedPrecision,
  RankedRecall,
  ReciprocalRank,
  Unjudged,
} from './index.ts';

// typecheck proves the type half of these tests: each call compiles only when
// the type of the measure's name is exactly the name that it prints, so a
// type-level name that drifts from the runtime one fails the build.
type Exactly<Actual, Expected> = [Actual] extends [Expected]
  ? [Expected] extends [Actual]
    ? []
    : [never]
  : [never];

function assertName<Actual extends string, const Expected extends string>(
  measure: Measure<Actual>,
  expected: Expected,
  ..._exactly: Exactly<Actual, Expected>
): void {
  assert.equal(measure.name, expected);
}

// The type half alone, for a name whose value the options do not fix.
const assertNameType =
  <Expected extends string>() =>
  <Actual extends string>(
    _measure: Measure<Actual>,
    ..._exactly: Exactly<Actual, Expected>
  ): void => {};

// A cut-off or a level typed number, as a host reads it from a file.
const wide = (value: number): number => value;
// A flag typed boolean.
const flag = (value: boolean): boolean => value;

test('NormalizedDcg is named nDCG@k, and nDCG(judged_only=True)@k when it is judged-only, in its value and its type', () => {
  assertName(new NormalizedDcg({ k: 10 }), 'nDCG@10');
  assertName(new NormalizedDcg({ k: 10, judgedOnly: false }), 'nDCG@10');
  assertName(
    new NormalizedDcg({ k: 5, judgedOnly: true }),
    'nDCG(judged_only=True)@5',
  );
  assertNameType<`nDCG@${number}`>()(new NormalizedDcg({ k: wide(3) }));
  assertNameType<`nDCG@3` | `nDCG(judged_only=True)@3`>()(
    new NormalizedDcg({ k: 3, judgedOnly: flag(true) }),
  );
});

test('HitRate is named Success@k, its rel when it is not 1 and judged_only when it is True, in its value and its type', () => {
  assertName(new HitRate({ k: 5 }), 'Success@5');
  assertName(
    new HitRate({ k: 5, relevanceLevel: 1, judgedOnly: false }),
    'Success@5',
  );
  assertName(new HitRate({ k: 5, relevanceLevel: 2 }), 'Success(rel=2)@5');
  assertName(
    new HitRate({ k: 10, relevanceLevel: 2, judgedOnly: true }),
    'Success(rel=2,judged_only=True)@10',
  );
  assertName(
    new HitRate({ k: 10, judgedOnly: true }),
    'Success(judged_only=True)@10',
  );
  assertNameType<`Success@${number}`>()(new HitRate({ k: wide(5) }));
  assertNameType<'Success@5' | `Success(rel=${number})@5`>()(
    new HitRate({ k: 5, relevanceLevel: wide(2) }),
  );
});

test('ReciprocalRank is named RR, with @k when it has a cut-off, never MRR, in its value and its type', () => {
  assertName(new ReciprocalRank(), 'RR');
  assertName(new ReciprocalRank({ k: 10 }), 'RR@10');
  assertName(new ReciprocalRank({ k: 10, relevanceLevel: 2 }), 'RR(rel=2)@10');
  assertName(
    new ReciprocalRank({ relevanceLevel: 2, judgedOnly: true }),
    'RR(rel=2,judged_only=True)',
  );
  assertName(
    new ReciprocalRank({ k: 10, relevanceLevel: 1, judgedOnly: false }),
    'RR@10',
  );
  assertNameType<`RR@${number}`>()(new ReciprocalRank({ k: wide(10) }));
});

test('AveragePrecision is named AP, with @k when it has a cut-off, never MAP, in its value and its type', () => {
  assertName(new AveragePrecision(), 'AP');
  assertName(new AveragePrecision({ k: 100 }), 'AP@100');
  assertName(
    new AveragePrecision({ k: 100, relevanceLevel: 3 }),
    'AP(rel=3)@100',
  );
  assertName(
    new AveragePrecision({ judgedOnly: true }),
    'AP(judged_only=True)',
  );
});

test('BinaryPreference is named Bpref, and Bpref(rel=L) at another level, in its value and its type', () => {
  assertName(new BinaryPreference(), 'Bpref');
  assertName(new BinaryPreference({ relevanceLevel: 1 }), 'Bpref');
  assertName(new BinaryPreference({ relevanceLevel: 2 }), 'Bpref(rel=2)');
  assertNameType<'Bpref' | `Bpref(rel=${number})`>()(
    new BinaryPreference({ relevanceLevel: wide(2) }),
  );
});

test('InferredAveragePrecision is named infAP, and infAP(rel=L) at another level, in its value and its type', () => {
  assertName(new InferredAveragePrecision(), 'infAP');
  assertName(new InferredAveragePrecision({ relevanceLevel: 1 }), 'infAP');
  assertName(
    new InferredAveragePrecision({ relevanceLevel: 2 }),
    'infAP(rel=2)',
  );
});

test('RankedPrecision is named P@k, its rel when it is not 1 and judged_only when it is True, in its value and its type', () => {
  assertName(new RankedPrecision({ k: 10 }), 'P@10');
  assertName(new RankedPrecision({ k: 10, relevanceLevel: 2 }), 'P(rel=2)@10');
  assertName(
    new RankedPrecision({ k: 10, relevanceLevel: 2, judgedOnly: true }),
    'P(rel=2,judged_only=True)@10',
  );
  assertNameType<`P@${number}`>()(new RankedPrecision({ k: wide(10) }));
});

test('RankedRecall is named R@k, its rel when it is not 1 and judged_only when it is True, in its value and its type', () => {
  assertName(new RankedRecall({ k: 100 }), 'R@100');
  assertName(new RankedRecall({ k: 10, relevanceLevel: 2 }), 'R(rel=2)@10');
  assertName(
    new RankedRecall({ k: 10, judgedOnly: true }),
    'R(judged_only=True)@10',
  );
  assertNameType<`R@${number}`>()(new RankedRecall({ k: wide(100) }));
});

test('Unjudged is named Unjudged@k, a name of its own in the grammar of ir_measures, in its value and its type', () => {
  assertName(new Unjudged({ k: 10 }), 'Unjudged@10');
  assertNameType<`Unjudged@${number}`>()(new Unjudged({ k: wide(10) }));
});

test('a name of another type does not compile', () => {
  // typecheck proves this test: an @ts-expect-error that has no error fails it.
  const illegal = [
    // @ts-expect-error MRR is an alias that ir_measures never prints.
    () => assertName(new ReciprocalRank({ k: 10 }), 'MRR@10'),
    () =>
      // @ts-expect-error A default level is not printed.
      assertName(new HitRate({ k: 5, relevanceLevel: 1 }), 'Success(rel=1)@5'),
    () =>
      // @ts-expect-error rel is printed before judged_only.
      assertName(
        new RankedPrecision({ k: 10, relevanceLevel: 2, judgedOnly: true }),
        'P(judged_only=True,rel=2)@10',
      ),
    // @ts-expect-error A k typed number is not one cut-off.
    () => assertName(new NormalizedDcg({ k: wide(10) }), 'nDCG@10'),
  ];

  assert.equal(illegal.length, 4);
});

test('a measure prints and types its name from the options that it reads, and an option that it does not read does not compile, also from a shared variable', () => {
  const shared = { k: 10, relevanceLevel: 2 } as const;
  const incomplete = { k: 100, relevanceLevel: 2, judgedOnly: true } as const;

  // @ts-expect-error nDCG reads no relevance level.
  const ndcg = new NormalizedDcg(shared);
  // @ts-expect-error bpref reads no cut-off and no judged-only flag.
  const bpref = new BinaryPreference(incomplete);
  // @ts-expect-error infAP reads no cut-off and no judged-only flag.
  const infAP = new InferredAveragePrecision(incomplete);

  assertName(new HitRate(shared), 'Success(rel=2)@10');
  assertName(new RankedRecall(shared), 'R(rel=2)@10');
  assert.deepEqual(
    [ndcg.name, bpref.name, infAP.name],
    ['nDCG@10', 'Bpref(rel=2)', 'infAP(rel=2)'],
  );
});

test('a name type comes from the options given, not from type arguments: an optional literal option gives each name it may print', () => {
  const optional: { readonly k: 5; readonly relevanceLevel?: 2 } = { k: 5 };

  assertNameType<'Success@5' | 'Success(rel=2)@5'>()(new HitRate(optional));
  assert.equal(new HitRate(optional).name, 'Success@5');
  const illegal = [
    // @ts-expect-error A type argument is the options, not a cut-off.
    () => new ReciprocalRank<10>(),
    // @ts-expect-error One type argument, the options.
    () => new AveragePrecision<undefined, 3>(),
  ];
  assert.equal(illegal.length, 2);
});
