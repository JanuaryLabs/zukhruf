import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import fixture from '../fixtures/bca/expected.json' with { type: 'json' };
import { BcaInterval, Linear, QuantileMethod } from '../index.ts';

// The linear method of scipy.stats.quantile, which scipy.stats.bootstrap
// 1.18.0 reads its interval with: (1 − g) y[j] + g y[j + 1], with
// j + 1 = floor(pn + 1 − p) and g its fraction (_quantile_hf of
// scipy/stats/_quantile.py). Its values are numpy.quantile's linear ones up
// to the last bits, which numpy's _lerp computes another way.
class ScipyLinear extends QuantileMethod {
  readonly name = 'linear';

  protected valueAt(sorted: readonly number[], p: number): number {
    const n = sorted.length;
    const jg = p * n + (1 - p);
    const next = Math.floor(jg);
    const fraction = next - 1 < 0 ? 0 : jg % 1;
    const at = (index: number) =>
      QuantileMethod.value(sorted, Math.min(Math.max(index, 0), n - 1));
    return (1 - fraction) * at(next - 1) + fraction * at(next);
  }
}

// The most by which an end read with numpy's linear method, at alpha / 2 in
// each tail, lies from SciPy's, read with scipy.stats.quantile at
// (1 − confidence_level) / 2: these cases measure at most 1.07e-14 (#8364).
const NUMPY_TOLERANCE = 1e-13;

// fixtures/bca/expected.json holds scipy 1.18.0 bootstrap(method="BCa",
// paired=True) of each case at each alpha, with its bootstrap distribution,
// and the observed statistic and the jackknife that _bca_interval reads;
// bca/generate.py makes it. null is an end that SciPy gives as NaN.
type Cut = {
  readonly alpha: number;
  readonly low: number | null;
  readonly high: number | null;
};
const cuts = fixture.cases.flatMap(({ cuts, ...estimate }) =>
  cuts.flatMap(({ alpha, low, high }: Cut) =>
    low === null || high === null ? [] : [{ ...estimate, alpha, low, high }],
  ),
);

void test.each(
  cuts,
  ({ case: name, alpha, low, high, distribution, observed, jackknife }) =>
    test(`BcaInterval gives the interval of scipy's bootstrap(method="BCa") for "${name}" at alpha ${alpha} to the last bit, with SciPy's quantile and its tail (1 − confidence_level) / 2`, () => {
      const interval = new BcaInterval({
        alpha: 1 - (1 - alpha),
        method: new ScipyLinear(),
      });

      const actual = interval.of({ distribution, observed, jackknife });

      assert.deepEqual([actual?.low, actual?.high], [low, high]);
    }),
);

void test.each(
  cuts,
  ({ case: name, alpha, low, high, distribution, observed, jackknife }) =>
    test(`BcaInterval with numpy's linear quantile at alpha ${alpha} gives the interval of scipy's bootstrap(method="BCa") for "${name}" within ${NUMPY_TOLERANCE}`, () => {
      const interval = new BcaInterval({ alpha, method: new Linear() });

      const actual = interval.of({ distribution, observed, jackknife });

      assert.ok(actual);
      for (const [end, expected] of [
        [actual.low, low],
        [actual.high, high],
      ] as const)
        assert.ok(
          Math.abs(end - expected) <= NUMPY_TOLERANCE,
          `${end} is ${Math.abs(end - expected)} from ${expected}`,
        );
    }),
);

test('where scipy gives NaN for two equal samples, whose every resample is 0, BcaInterval gives [0, 0], the only value of the distribution', () => {
  const equal = fixture.cases.find(({ case: name }) =>
    name.startsWith('two equal samples'),
  );
  assert.ok(equal);
  assert.deepEqual(
    equal.cuts.map(({ low, high }) => [low, high]),
    [[null, null]],
  );

  const actual = new BcaInterval({ alpha: 0.05, method: new Linear() }).of(
    equal,
  );

  assert.deepEqual([actual?.low, actual?.high], [0, 0]);
});
