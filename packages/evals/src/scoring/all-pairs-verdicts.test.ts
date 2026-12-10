import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { Holm, Linear, PercentileInterval } from '@zukhruf/statistics';

import { AllPairsVerdicts, PairedComparison, Ratio, Run } from '../index.ts';
import { higher } from '../testing/higher.ts';

// Three runs of nDCG on 40 queries: a value for each query, and each run
// lifts it by 0, 0.08 or 0.16 with noise of ±0.3. With seed 29, the raw p of
// bm25 against unicode61 is about 0.034 and of unicode61 against porter
// about 0.156.
const runsOf = () => {
  const noise = defaultRng(29);
  const draw = () => noise.random(1)[0] ?? Number.NaN;
  const values = Array.from({ length: 40 }, draw);
  const run = (lift: number) => {
    const result = new Run();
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
    { id: 'bm25', run: run(0) },
    { id: 'unicode61', run: run(0.08) },
    { id: 'porter', run: run(0.16) },
  ] as const;
};

const comparison = () => {
  const generator = defaultRng(11);
  return new PairedComparison({
    nResamples: 1000,
    randomIndex: (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
    interval: new PercentileInterval({
      low: 0.025,
      high: 0.975,
      method: new Linear(),
    }),
  });
};

test('the pairs of three runs, in the order of the runs, are one Holm family', () => {
  const runs = runsOf();
  const raw = comparison();
  const alone = [
    raw.verdict(runs[0].run, runs[1].run, 'ndcg', { higherIsBetter: true }),
    raw.verdict(runs[0].run, runs[2].run, 'ndcg', { higherIsBetter: true }),
    raw.verdict(runs[1].run, runs[2].run, 'ndcg', { higherIsBetter: true }),
  ];
  const adjusted = new Holm().adjust(
    alone.map((verdict) => (verdict.result === 'untested' ? 1 : verdict.p)),
  );

  const verdicts = new AllPairsVerdicts({
    score: higher('ndcg'),
    comparison: comparison(),
  }).verdicts(runs);

  assert.deepEqual(
    verdicts.map((verdict) => [verdict.first, verdict.second, verdict.result]),
    [
      ['bm25', 'unicode61', 'inconclusive'],
      ['bm25', 'porter', 'better'],
      ['unicode61', 'porter', 'inconclusive'],
    ],
  );
  assert.deepEqual(
    verdicts.map((verdict) => ({
      verdict: verdict.verdict,
      adjusted: 'adjusted' in verdict ? verdict.adjusted : undefined,
    })),
    alone.map((verdict, at) => ({ verdict, adjusted: adjusted[at] })),
  );
  assert.deepEqual(
    alone.map(({ result }) => result),
    ['better', 'better', 'inconclusive'],
  );
});

void test.each(
  [
    { name: 'two runs with one id', ids: ['bm25', 'bm25'] },
    {
      name: 'a third run with the id of the first',
      ids: ['bm25', 'porter', 'bm25'],
    },
  ],
  ({ name, ids }) =>
    test(`${name} are a RangeError that names the id`, () => {
      const [first = '', second = '', ...rest] = ids;
      const [{ run: bm25 }] = runsOf();
      const verdicts = new AllPairsVerdicts({
        score: higher('ndcg'),
        comparison: comparison(),
      });

      assert.throws(
        () =>
          verdicts.verdicts([
            { id: first, run: bm25 },
            { id: second, run: bm25 },
            ...rest.map((id) => ({ id, run: bm25 })),
          ]),
        {
          name: 'RangeError',
          message:
            'Two runs have the id "bm25": each run of a comparison has its own id',
        },
      );
    }),
);
