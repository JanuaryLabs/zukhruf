import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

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

void test.each(
  [
    [2 ** 53, 2 ** 53 + 4],
    [-(2 ** 53) - 4, -(2 ** 53)],
  ] as const,
  ([low, high]) =>
    test.each(
      [
        ['RandomState.randint', () => new RandomState(0).randint(low, high, 1)],
        ['Generator.integers', () => defaultRng(0).integers(low, high, 1)],
      ] as const,
      ([method, draw]) =>
        test(`${method} from ${low} to ${high} throws a RangeError, where NumPy draws integers that a number does not hold`, () => {
          assert.throws(draw, {
            name: 'RangeError',
            message: `This port draws integers from -2^53 to 2^53, not from ${low} to ${high}`,
          });
        }),
    ),
);

// NumPy casts these sizes to int64, a cast that C does not define, so its
// error for them depends on the processor. No golden fixture holds them.
void test.each(
  [
    [
      'RandomState.choice',
      (size: number) => new RandomState(0).choice(5, size, { replace: false }),
      "Cannot take a larger sample than population when 'replace=False'",
      'Negative dimensions are not allowed',
    ],
    [
      'Generator.choice',
      (size: number) => defaultRng(0).choice(5, size, { replace: false }),
      'Cannot take a larger sample than population when replace is False',
      'negative dimensions are not allowed',
    ],
  ] as const,
  ([method, draw, larger, negative]) =>
    test.each(
      [
        [Number.NaN, { name: 'TypeError' }],
        [Number.POSITIVE_INFINITY, { name: 'RangeError', message: larger }],
        [Number.NEGATIVE_INFINITY, { name: 'RangeError', message: negative }],
      ] as const,
      ([size, error]) =>
        test(`${method} without replacement of a size of ${size} throws a ${error.name}`, () => {
          assert.throws(() => draw(size), error);
        }),
    ),
);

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
