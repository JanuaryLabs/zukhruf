import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Ratio, RatioOfSums, Recall, ScorerSet, Totals } from '../index.ts';
import { TreeWalk, ValueMatches, ValueVarsCase } from '../structured/index.ts';

test('Totals adds the scorecards of a run into micro averages: all right values over all expected values, not the mean of each record', () => {
  const scorer = new ScorerSet(
    { recall: new Recall(new ValueMatches()) },
    { comparer: new TreeWalk() },
  );
  const totals = new Totals();

  for (const [actual, expected] of [
    [{ a: 1 }, { a: 1 }],
    [{ a: 1 }, { a: 1, b: 2, c: 3 }],
  ] as const)
    totals.add(scorer.score(actual, new ValueVarsCase().from({ expected })), 1);

  assert.equal(totals.get('recall').value, 2 / 4);
});

test('Totals takes the ratios of a scorecard alone, so a host that scores without a scorer of this package adds its own numbers', () => {
  const totals = new Totals();

  totals.add({ ratios: new Map([['recall', new Ratio(1, 2)]]) }, 1);
  totals.add({ ratios: new Map([['recall', new Ratio(2, 2)]]) }, 1);

  assert.equal(totals.get('recall').value, 3 / 4);
});

test('Totals names a ratio that no scorecard gave', () => {
  const totals = new Totals();

  assert.throws(
    () => totals.get('recal'),
    /No scorecard gave a ratio named "recal"/,
  );
});

test('a ratio of sums adds as the sum() of CPython does, so ten tenths make one', () => {
  const sum = new RatioOfSums();

  for (let index = 0; index < 10; index++) sum.add(new Ratio(0.1, 1));

  assert.equal(sum.value, 0.1);
  assert.deepEqual(sum.ratio, new Ratio(1, 10));
});

test('a ratio of sums keeps a small part that a large one hides, as CPython gives sum([1.0, 1e100, 1.0, -1e100]) == 2.0', () => {
  const sum = new RatioOfSums();

  for (const part of [1, 1e100, 1, -1e100]) sum.add(new Ratio(part, 1));

  assert.deepEqual(sum.ratio, new Ratio(2, 4));
});

test('RatioOfSums.of pools a list of ratios in one call, with the compensated sum of CPython', () => {
  const sum = RatioOfSums.of(
    [1, 1e100, 1, -1e100].map((part) => new Ratio(part, 1)),
  );

  assert.deepEqual(sum.ratio, new Ratio(2, 4));
});

test('a ratio with no whole has the value 0', () => {
  assert.equal(new Ratio(3, 0).value, 0);
});
