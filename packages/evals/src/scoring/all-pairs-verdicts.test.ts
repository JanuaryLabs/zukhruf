import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { Holm, Linear, PercentileInterval } from '@zukhruf/statistics';

import {
  AllPairsVerdicts,
  Experiment,
  PairedComparison,
  Ratio,
} from '../index.ts';
import { higher } from '../testing/higher.ts';

// Three experiments of nDCG on 40 queries: a value for each query, and each
// experiment lifts it by 0, 0.08 or 0.16 with noise of ±0.3. With seed 29, the
// raw p of bm25 against unicode61 is about 0.034 and of unicode61 against
// porter about 0.156.
const experimentsOf = () => {
  const noise = defaultRng(29);
  const draw = () => noise.random(1)[0] ?? Number.NaN;
  const values = Array.from({ length: 40 }, draw);
  const experiment = (lift: number) => {
    const result = new Experiment();
    for (const [at, value] of values.entries())
      result.add(
        `q${at}`,
        {
          ratios: new Map([
            ['ndcg', new Ratio(value + lift + (draw() - 0.5) * 0.6, 1)],
          ]),
        },
        1,
      );
    return result;
  };
  return [
    { id: 'bm25', experiment: experiment(0) },
    { id: 'unicode61', experiment: experiment(0.08) },
    { id: 'porter', experiment: experiment(0.16) },
  ] as const;
};

const comparison = () => {
  const generator = defaultRng(11);
  return new PairedComparison({
    nResamples: 1000,
    stream: () => (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
    interval: new PercentileInterval({
      low: 0.025,
      high: 0.975,
      method: new Linear(),
    }),
  });
};

test('the pairs of three experiments, in the order of the experiments, are one Holm family', () => {
  const experiments = experimentsOf();
  const raw = comparison();
  const alone = [
    raw.verdict(experiments[0], experiments[1], 'ndcg', {
      higherIsBetter: true,
    }),
    raw.verdict(experiments[0], experiments[2], 'ndcg', {
      higherIsBetter: true,
    }),
    raw.verdict(experiments[1], experiments[2], 'ndcg', {
      higherIsBetter: true,
    }),
  ];
  const adjusted = new Holm().adjust(
    alone.map((verdict) => (verdict.result === 'untested' ? 1 : verdict.p)),
  );

  const verdicts = new AllPairsVerdicts({
    score: higher('ndcg'),
    comparison: comparison(),
  }).verdicts(experiments);

  assert.deepEqual(
    verdicts.map((verdict) => [verdict.first, verdict.second, verdict.result]),
    [
      ['bm25', 'unicode61', 'inconclusive'],
      ['bm25', 'porter', 'better'],
      ['unicode61', 'porter', 'inconclusive'],
    ],
  );
  assert.deepEqual(
    verdicts.map(({ verdict }) => verdict),
    alone,
  );
  // The Holm graph decides as Holm and its adjusted p lies within 4 machine
  // epsilons of Holm's, not on its last bit (statistics ADR 0004).
  for (const [at, verdict] of verdicts.entries()) {
    const holm = adjusted[at] ?? Number.NaN;
    assert.ok('adjusted' in verdict);
    assert.ok(
      Math.abs(verdict.adjusted - holm) <= 4 * Number.EPSILON * holm,
      `${verdict.adjusted} and Holm's ${holm} differ by more than 4 epsilons`,
    );
    assert.equal(verdict.result !== 'inconclusive', holm <= 0.05);
  }
  assert.deepEqual(
    alone.map(({ result }) => result),
    ['better', 'better', 'inconclusive'],
  );
});

test('the pair that the Holm graph rejects leaves it with local level 0, so its simultaneous interval is bounded at 0 only; the two others end with 0.025 each and are cut at 0.025', () => {
  const experiments = experimentsOf();
  const raw = comparison();
  const alone = [
    raw.draw(experiments[0], experiments[1], 'ndcg', { higherIsBetter: true }),
    raw.draw(experiments[0], experiments[2], 'ndcg', { higherIsBetter: true }),
    raw.draw(experiments[1], experiments[2], 'ndcg', { higherIsBetter: true }),
  ];
  const cutAt = (at: number, alpha: number) => {
    const drawn = alone[at];
    assert.ok(drawn !== undefined && 'cut' in drawn);
    const { low, high } = drawn.cut(alpha);
    return { low, high };
  };

  const verdicts = new AllPairsVerdicts({
    score: higher('ndcg'),
    comparison: comparison(),
  }).verdicts(experiments);

  assert.deepEqual(
    verdicts.map((verdict) =>
      'adjusted' in verdict ? [verdict.result, verdict.simultaneous] : [],
    ),
    [
      ['inconclusive', { bounds: 'both', level: 0.975, ...cutAt(0, 0.025) }],
      ['better', { bounds: 'low', low: 0 }],
      ['inconclusive', { bounds: 'both', level: 0.975, ...cutAt(2, 0.025) }],
    ],
  );
  assert.notDeepEqual(cutAt(0, 0.025), cutAt(0, 0.05));
});

void test.each(
  [
    { name: 'two experiments with one id', ids: ['bm25', 'bm25'] },
    {
      name: 'a third experiment with the id of the first',
      ids: ['bm25', 'porter', 'bm25'],
    },
  ],
  ({ name, ids }) =>
    test(`${name} are a RangeError that names the id`, () => {
      const [first = '', second = '', ...rest] = ids;
      const [{ experiment: bm25 }] = experimentsOf();
      const verdicts = new AllPairsVerdicts({
        score: higher('ndcg'),
        comparison: comparison(),
      });

      assert.throws(
        () =>
          verdicts.verdicts([
            { id: first, experiment: bm25 },
            { id: second, experiment: bm25 },
            ...rest.map((id) => ({ id, experiment: bm25 })),
          ]),
        {
          name: 'RangeError',
          message:
            'Two experiments have the id "bm25": each experiment of a comparison has its own id',
        },
      );
    }),
);
