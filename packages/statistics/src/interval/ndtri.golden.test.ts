import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import fixture from '../fixtures/ndtri/expected.json' with { type: 'json' };
import { ndtri } from './ndtri.ts';

// The most units in the last place by which a value read through log may
// differ from SciPy's. Cephes' ndtri reads log from the C library in its
// tails, and this port reads V8's Math.log, which can give other last bits.
// A fuzz of 150,000 y (#8364) found at most 5 ULP, all in the P1/Q1 way
// (ADR 0010).
const LOG_ULP = 5n;

// The count of floats from a to b, of the same sign: 0 when they are the
// same float.
const ulps = (a: number, b: number): bigint => {
  const [x = 0n, y = 0n] = new BigInt64Array(
    new Float64Array([Math.abs(a), Math.abs(b)]).buffer,
  );
  return x > y ? x - y : y - x;
};

const value = (written: number | string): number =>
  written === 'inf' ? Infinity : written === '-inf' ? -Infinity : +written;

// fixtures/ndtri/expected.json holds scipy 1.18.0 special.ndtri(y) and the
// way of Cephes' ndtri that y takes; ndtri/generate.py makes it. The ways
// without log are SciPy's to the last bit.
void test.each(fixture.cases, ({ way, y, ndtri: written }) =>
  test(`ndtri gives scipy's special.ndtri of ${y} (${way}) ${way.startsWith('P1') || way.startsWith('P2') ? `within ${LOG_ULP} ULP` : 'to the last bit'}`, () => {
    const expected = value(written);

    const actual = ndtri(y);

    if (way === 'P1/Q1' || way === 'P2/Q2') {
      assert.equal(Math.sign(actual), Math.sign(expected));
      assert.ok(
        ulps(actual, expected) <= LOG_ULP,
        `ndtri ${actual} is ${ulps(actual, expected)} ULP from ${expected}`,
      );
    } else assert.equal(actual, expected);
  }),
);

void test.each([-0.1, 1.5, Number.NaN], (y) =>
  test(`ndtri refuses ${y}, which is no probability`, () => {
    assert.throws(() => ndtri(y), {
      name: 'RangeError',
      message: `ndtri reads a probability from 0 to 1, not ${y}`,
    });
  }),
);
