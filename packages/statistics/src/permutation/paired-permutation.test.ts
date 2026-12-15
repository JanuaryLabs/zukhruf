import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { PairedPermutation } from '../index.ts';

// A generator that gives these indices in turn and records each n it gets.
const scripted = (indices: readonly number[]) => {
  const queue = [...indices];
  const calls: number[] = [];
  return {
    calls,
    randomIndex: (n: number) => {
      calls.push(n);
      const index = queue.shift();
      if (index === undefined) throw new Error('No index is left');
      return index;
    },
  };
};

// mulberry32: a small seeded generator, so that two runs draw the same indices.
const seeded = (seed: number) => {
  let state = seed;
  return (n: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
};

const difference = (x: readonly number[], y: readonly number[]) =>
  x.reduce((total, value) => total + value, 0) -
  y.reduce((total, value) => total + value, 0);

void test.each(
  [
    { x: [1, 2, 3], y: [1, 2] },
    { x: [1], y: [1, 2] },
  ],
  ({ x, y }) =>
    test(`PairedPermutation refuses x of ${x.length} values and y of ${y.length}, which are not paired`, () => {
      const permutation = new PairedPermutation({
        nResamples: 10,
        randomIndex: () => 0,
      });
      assert.throws(() => permutation.test(x, y, difference), {
        name: 'RangeError',
        message: `x and y are paired, so they have the same length, not ${x.length} and ${y.length}`,
      });
    }),
);

void test.each([0, 1], (n) =>
  test(`PairedPermutation refuses ${n} pairs, as scipy needs two or more observations`, () => {
    const permutation = new PairedPermutation({
      nResamples: 10,
      randomIndex: () => 0,
    });
    const values = Array.from({ length: n }, () => 1);
    assert.throws(() => permutation.test(values, values, difference), {
      name: 'RangeError',
      message: `A paired permutation test needs at least two pairs, not ${n}`,
    });
  }),
);

void test.each(
  [0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY],
  (nResamples) =>
    test(`PairedPermutation refuses ${nResamples} resamples, as scipy takes only a positive integer or infinity`, () => {
      assert.throws(
        () => new PairedPermutation({ nResamples, randomIndex: () => 0 }),
        {
          name: 'RangeError',
          message: `nResamples is a positive whole number or Infinity, not ${nResamples}`,
        },
      );
    }),
);

test('PairedPermutation with Infinity resamples takes every swap pattern and draws no random index', () => {
  const generator = scripted([]);
  const permutation = new PairedPermutation({
    nResamples: Number.POSITIVE_INFINITY,
    randomIndex: generator.randomIndex,
  });

  const result = permutation.test([1, 2], [0, 0], difference);

  // No swap, the second pair, the first pair, both: 3, 1 - 2, 2 - 1, -3.
  assert.deepEqual(result?.nullDistribution, [3, -1, 1, -3]);
  assert.deepEqual(generator.calls, []);
});

void test.each([2, -1, 0.5, Number.NaN], (index) =>
  test(`PairedPermutation refuses the random index ${index}, which is not 0 or 1`, () => {
    const permutation = new PairedPermutation({
      nResamples: 3,
      randomIndex: () => index,
    });
    assert.throws(() => permutation.test([1, 2], [0, 0], difference), {
      name: 'RangeError',
      message: `A random index is from 0 to 1, not ${index}`,
    });
  }),
);

test('when 2^n is above nResamples, each resample draws randomIndex(2) for each pair in order, resample by resample, and 1 swaps the pair', () => {
  // 2 pairs have 4 swap patterns, one more than the 3 resamples.
  const generator = scripted([1, 0, 0, 1, 1, 1]);
  const permutation = new PairedPermutation({
    nResamples: 3,
    randomIndex: generator.randomIndex,
  });
  const resamples: { x: string[]; y: string[] }[] = [];

  const result = permutation.test(['a', 'b'], ['A', 'B'], (x, y) => {
    resamples.push({ x: [...x], y: [...y] });
    return resamples.length;
  });

  assert.deepEqual(generator.calls, [2, 2, 2, 2, 2, 2]);
  assert.deepEqual(resamples.slice(1), [
    { x: ['A', 'b'], y: ['a', 'B'] },
    { x: ['a', 'B'], y: ['A', 'b'] },
    { x: ['A', 'B'], y: ['a', 'b'] },
  ]);
  assert.deepEqual(result?.nullDistribution, [2, 3, 4]);
});

test('a drawn p is never 0: the observed statistic counts as one resample, so a value no resample reaches gives 2 / (nResamples + 1)', () => {
  // Every draw swaps every pair, so each resample gives -6 and none reaches 6.
  const permutation = new PairedPermutation({
    nResamples: 4,
    randomIndex: () => 1,
  });

  const result = permutation.test([1, 2, 3], [0, 0, 0], difference);

  assert.deepEqual(result, {
    statistic: 6,
    p: 2 / 5,
    smallestP: 2 / 5,
    nullDistribution: [-6, -6, -6, -6],
  });
});

test('two runs with generators of the same seed give the same result', () => {
  const x = [0.3, 0.8, 0.5, 0.9, 0.1, 0.7, 0.6, 0.4];
  const y = [0.2, 0.6, 0.55, 0.5, 0.15, 0.65, 0.3, 0.35];
  const run = () =>
    new PairedPermutation({ nResamples: 50, randomIndex: seeded(42) }).test(
      x,
      y,
      difference,
    );

  const first = run();
  const second = run();

  assert.deepEqual(first, second);
  assert.equal(first?.nullDistribution.length, 50);
});

test('a drawn resample whose statistic is undefined is left out of the null distribution and of the count that divides p', () => {
  // The resamples swap the pairs 1 1 1, 1 0 0, 0 1 1 and 1 0 0. The statistic
  // has no value when the first pair is swapped alone.
  const permutation = new PairedPermutation({
    nResamples: 4,
    randomIndex: scripted([1, 1, 1, 1, 0, 0, 0, 1, 1, 1, 0, 0]).randomIndex,
  });

  const result = permutation.test([1, 2, 3], [0, 0, 0], (x, y) =>
    x[0] === 0 && x[1] !== 0 ? undefined : difference(x, y),
  );

  // Of the 2 kept values (-6 and -4) none reaches 6: p is 2 × (0 + 1) / (2 + 1).
  assert.deepEqual(result, {
    statistic: 6,
    p: 2 / 3,
    smallestP: 2 / 3,
    nullDistribution: [-6, -4],
  });
});

test('with every swap pattern, a pattern whose statistic is undefined is left out of the null distribution and of the count that divides p, with no 1 added', () => {
  const permutation = new PairedPermutation({
    nResamples: 8,
    randomIndex: scripted([]).randomIndex,
  });

  const result = permutation.test([1, 2, 4], [0, 0, 0], (x, y) =>
    x[2] === 0 ? undefined : difference(x, y),
  );

  // The patterns that keep the third pair give 7, 3, 5 and 1: p is 2 × 1 / 4.
  assert.deepEqual(result, {
    statistic: 7,
    p: 0.5,
    smallestP: 0.5,
    nullDistribution: [7, 3, 5, 1],
  });
});

test('when the observed statistic is undefined there is no result, and no index is drawn', () => {
  const generator = scripted([]);
  const permutation = new PairedPermutation({
    nResamples: 3,
    randomIndex: generator.randomIndex,
  });

  const result = permutation.test([1, 2], [0, 0], () => undefined);

  assert.equal(result, undefined);
  assert.deepEqual(generator.calls, []);
});

test('when no drawn resample has a statistic there is no result', () => {
  const permutation = new PairedPermutation({
    nResamples: 3,
    randomIndex: () => 1,
  });

  const result = permutation.test([1, 2], [0, 0], (x, y) =>
    x[0] === 0 ? undefined : difference(x, y),
  );

  assert.equal(result, undefined);
});

test('an observed statistic of NaN gives a p of NaN, as scipy gives', () => {
  const permutation = new PairedPermutation({
    nResamples: 4,
    randomIndex: () => 0,
  });

  const result = permutation.test([1, 2], [0, 0], () => Number.NaN);

  assert.ok(Number.isNaN(result?.p));
});

test('with every swap pattern, smallestP is the p of the most extreme arrangement of the pairs, and every arrangement gives it', () => {
  const permutation = new PairedPermutation({
    nResamples: 8,
    randomIndex: scripted([]).randomIndex,
  });

  const mixed = permutation.test([0.2, 0.6, 0.3], [0.5, 0.1, 0.9], difference);
  const highest = permutation.test(
    [0.5, 0.6, 0.9],
    [0.2, 0.1, 0.3],
    difference,
  );
  const lowest = permutation.test([0.2, 0.1, 0.3], [0.5, 0.6, 0.9], difference);

  assert.equal(mixed?.smallestP, 2 / 2 ** 3);
  assert.equal(highest?.p, 2 / 2 ** 3);
  assert.equal(lowest?.p, 2 / 2 ** 3);
  assert.deepEqual(
    [highest?.smallestP, lowest?.smallestP],
    [mixed.smallestP, mixed.smallestP],
  );
});

test('with every swap pattern, a pair of equal values ties the extremes, so smallestP is the p of the most extreme arrangement, above 2 / 2^n', () => {
  const permutation = new PairedPermutation({
    nResamples: 8,
    randomIndex: scripted([]).randomIndex,
  });

  const mixed = permutation.test([1, 0, 3], [1, 2, 0], difference);
  const highest = permutation.test([1, 2, 3], [1, 0, 0], difference);

  // The first pair swaps to itself, so 5 comes twice among the 8 values.
  assert.equal(mixed?.smallestP, (2 * 2) / 2 ** 3);
  assert.equal(highest?.p, mixed.smallestP);
});

test('with every swap pattern and a statistic of NaN on every pattern, smallestP is NaN', () => {
  const permutation = new PairedPermutation({
    nResamples: 4,
    randomIndex: scripted([]).randomIndex,
  });

  const result = permutation.test([1, 2], [0, 0], () => Number.NaN);

  assert.ok(Number.isNaN(result?.smallestP));
});

void test.each(
  [
    { nResamples: 4, smallestP: 2 / 5 },
    { nResamples: 1, smallestP: 1 },
  ],
  ({ nResamples, smallestP }) =>
    test(`a drawn test of ${nResamples} resamples has a smallestP of ${smallestP}, the p of an observed value beyond every drawn one, whatever p it gives`, () => {
      // No draw swaps a pair, so every resample reaches the observed value.
      const permutation = new PairedPermutation({
        nResamples,
        randomIndex: () => 0,
      });

      const result = permutation.test([1, 2, 3], [0, 0, 0], difference);

      assert.equal(result?.p, 1);
      assert.equal(result.smallestP, smallestP);
    }),
);
