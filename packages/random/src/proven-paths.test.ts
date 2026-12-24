import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RandomState, defaultRng } from './index.ts';

// The draws of a generator with no seed differ at each call, so no golden
// fixture can hold them. The test cannot fail by chance in practice: each seed
// has 128 random bits, so two seeds are equal once in 2^128 runs.
test('defaultRng with no seed gives a generator with other draws at each call, as NumPy seeds it from the entropy of the operating system', () => {
  const first = defaultRng();
  const second = defaultRng();

  assert.notDeepEqual(first.random(4), second.random(4));
});

// NumPy gives numbers for these calls, by paths that the golden fixture does
// not prove. The port throws a RangeError, so it never gives numbers that
// NumPy does not give. The golden fixture proves the range 2^53, the choice
// with replacement of 2^53 items, the choice of a 50th of 20,000, and the
// choice of 250 of 10,000.

test('Generator.integers with a range of 2^53 + 2 throws a RangeError that names the limit 2^53, where NumPy draws 64 bits', () => {
  const generator = defaultRng(0);

  assert.throws(() => generator.integers(0, 2 ** 53 + 2, 1), {
    name: 'RangeError',
    message: 'This port draws ranges of at most 2^53, not 9007199254740994',
  });
});

test('Generator.integers from -1 to 2^53, a range of 2^53 + 1 that the subtraction of numbers rounds to 2^53, throws a RangeError', () => {
  const generator = defaultRng(0);

  assert.throws(() => generator.integers(-1, 2 ** 53, 1), {
    name: 'RangeError',
    message: 'This port draws ranges of at most 2^53, not 9007199254740993',
  });
});

test('Generator.choice with replacement of 2^53 + 2 items throws a RangeError, where NumPy draws 64 bits', () => {
  const generator = defaultRng(0);

  assert.throws(() => generator.choice(2 ** 53 + 2, 1), {
    name: 'RangeError',
    message: 'This port draws ranges of at most 2^53, not 9007199254740994',
  });
});

test('Generator.choice without replacement from 2^53 + 2 items throws a RangeError, where NumPy draws 64 bits', () => {
  const generator = defaultRng(0);

  assert.throws(() => generator.choice(2 ** 53 + 2, 1, { replace: false }), {
    name: 'RangeError',
    message: 'This port draws ranges of at most 2^53, not 9007199254740994',
  });
});

test('RandomState.randint with a range of 2^32 + 1 throws a RangeError, where NumPy draws 64 bits', () => {
  const generator = new RandomState(0);

  assert.throws(() => generator.randint(-1, 2 ** 32, 1), {
    name: 'RangeError',
  });
});

test('Generator.choice of more than a 50th of a population above 10,000 throws a RangeError, where NumPy shuffles the tail of a permutation', () => {
  const generator = defaultRng(0);
  const population = Array.from({ length: 20_000 }, (_, index) => index);

  assert.throws(() => generator.choice(population, 401, { replace: false }), {
    name: 'RangeError',
  });
});

test('Generator.choice of more than a 50th of 10,001 throws a RangeError, where NumPy shuffles the tail of a permutation', () => {
  const generator = defaultRng(0);
  const population = Array.from({ length: 10_001 }, (_, index) => index);

  assert.throws(() => generator.choice(population, 201, { replace: false }), {
    name: 'RangeError',
  });
});

test('Generator.integers with a NaN bound throws a RangeError, where NumPy cannot cast NaN to int64', () => {
  const generator = defaultRng(0);

  assert.throws(() => generator.integers(Number.NaN, 5, 1), {
    name: 'RangeError',
    message: 'integers takes finite bounds, not NaN and 5',
  });
});

test('Generator.integers with an infinite bound throws a RangeError, where NumPy cannot cast infinity to int64', () => {
  const generator = defaultRng(0);

  assert.throws(() => generator.integers(0, Number.POSITIVE_INFINITY, 1), {
    name: 'RangeError',
    message: 'integers takes finite bounds, not 0 and Infinity',
  });
});
