import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import kendall from '../fixtures/kendall-tau/expected.json' with { type: 'json' };
import normal from '../fixtures/ndtr/expected.json' with { type: 'json' };
import { kendallTauB } from '../index.ts';
import { ndtr } from './ndtr.ts';

// The most units in the last place by which a value read through exp may
// differ from SciPy's. Cephes' erfc reads exp(-x^2) from the C library, and
// this port reads V8's Math.exp (fdlibm), which can give other last bits.
// The fuzz of the review of #7182 found at most 4 ULP over 60,000 z of ndtr
// (ADR 0008).
const EXP_ULP = 4n;

// The count of floats from a to b: 0 when they are the same float. Both are
// at least 0 here, so the order of their bits is the order of the floats.
const ulps = (a: number, b: number): bigint => {
  const [x = 0n, y = 0n] = new BigInt64Array(new Float64Array([a, b]).buffer);
  return x > y ? x - y : y - x;
};

// fixtures/kendall-tau/expected.json holds the statistic and the pvalue of
// scipy 1.18.0 kendalltau(x, y) with its defaults for each case, and the
// method that method="auto" takes; kendall-tau/generate.py makes it. null is
// the case where scipy gives NaN. The statistic and the exact p-value are
// SciPy's to the last bit; the asymptotic p-value reads exp, so it is within
// EXP_ULP of SciPy's.
void test.each(kendall.cases, ({ case: name, method, x, y, expected }) =>
  test(`kendallTauB gives the statistic of scipy's kendalltau to the last bit and its ${method ?? 'no'} p-value ${method === 'asymptotic' ? `within ${EXP_ULP} ULP` : 'to the last bit'} for "${name}"`, () => {
    const actual = kendallTauB(x, y);

    if (expected === null || method !== 'asymptotic')
      assert.deepEqual(actual, expected ?? undefined);
    else {
      assert.ok(actual);
      assert.equal(actual.statistic, expected.statistic);
      assert.ok(
        ulps(actual.p, expected.p) <= EXP_ULP,
        `p ${actual.p} is ${ulps(actual.p, expected.p)} ULP from ${expected.p}`,
      );
    }
  }),
);

// fixtures/ndtr/expected.json holds scipy 1.18.0 special.ndtr(z) and the way
// of Cephes' ndtr that z takes; ndtr/generate.py makes it. The ways without
// exp are SciPy's to the last bit.
void test.each(normal.cases, ({ way, z, ndtr: expected }) =>
  test(`ndtr gives scipy's special.ndtr of ${z} (${way}) ${way.startsWith('erfc') ? `within ${EXP_ULP} ULP` : 'to the last bit'}`, () => {
    const actual = ndtr(z);

    if (way.startsWith('erfc'))
      assert.ok(
        ulps(actual, expected) <= EXP_ULP,
        `ndtr ${actual} is ${ulps(actual, expected)} ULP from ${expected}`,
      );
    else assert.equal(actual, expected);
  }),
);
