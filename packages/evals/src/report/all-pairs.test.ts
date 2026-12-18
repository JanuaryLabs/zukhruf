import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { Linear, PercentileInterval } from '@zukhruf/statistics';

import {
  AllPairsVerdicts,
  Note,
  PairedComparison,
  Ratio,
  RunLog,
  Table,
  type Weighted,
} from '../index.ts';
import { render } from '../testing/render.ts';
import { sample } from '../testing/sample.ts';
import { AllPairs } from './index.ts';

// The parts of a score on 8 tests, the first parts on tests a, c, e and g and
// the second on b, d, f and h, each of a whole of 4. A run one part above
// another on every test is above it by 0.25 in every bootstrap resample. The
// permutation test takes each of the 2^8 swap patterns, as 256 resamples
// allow, and only the pattern that swaps no pair is as extreme as the runs
// themselves, so its p is 2 / 256, about 0.008. Two runs of the same parts
// differ by 0 in every resample, so their p is 1. An empty run has no whole
// on any test, so no pair of it is tested.
const runs = {
  low: [1, 2],
  mid: [2, 3],
  high: [3, 4],
  empty: 'empty',
} as const;

type Parts = (typeof runs)[keyof typeof runs];

const logOf = (label: string, parts: Parts) =>
  new RunLog(
    { id: label, label, createdAt: new Date(0) },
    (['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const).map((testId, at) =>
      sample(testId, {
        ndcg:
          parts === 'empty'
            ? new Ratio(0, 0)
            : new Ratio(parts[at % 2] ?? 0, 4),
      }),
    ),
  );

const percentile = new PercentileInterval({
  low: 0.025,
  high: 0.975,
  method: new Linear(),
});

// The section that a host composes: AllPairsVerdicts over the runs of the
// logs, in their order, and AllPairs over the logs and the verdicts. The
// bootstrap resamples take the tests in turn, so each is the whole run.
const sectionOf = (
  logs: readonly [
    RunLog<string, Weighted>,
    RunLog<string, Weighted>,
    ...RunLog<string, Weighted>[],
  ],
  { higherIsBetter = true } = {},
) => {
  let drawn = 0;
  const identified = (log: RunLog<string, Weighted>) => ({
    id: log.info.id,
    experiment: log.experiment(),
  });
  const [first, second, ...rest] = logs;
  const verdicts = new AllPairsVerdicts({
    score: { name: 'ndcg', higherIsBetter },
    comparison: new PairedComparison({
      nResamples: 256,
      stream: () => (n) => drawn++ % n,
      interval: percentile,
    }),
  }).verdicts([identified(first), identified(second), ...rest.map(identified)]);
  return new AllPairs(logs, { verdicts });
};

// The texts of the two tables; a note below them is read by notesOf.
const tablesOf = (section: AllPairs<string, Weighted>) =>
  section.primitives.flatMap((primitive) =>
    primitive instanceof Table
      ? [
          [
            primitive.columns,
            ...primitive.rows.map((cells) => cells.map(({ text }) => text)),
          ],
        ]
      : [],
  );

const notesOf = (section: AllPairs<string, Weighted>) =>
  section.primitives.flatMap((primitive) =>
    primitive instanceof Note ? [primitive.text] : [],
  );

test('a table gives the total of each run and the runs it is better than, and a table gives each pair with its difference, p, Holm-adjusted p and verdict', () => {
  const section = sectionOf([
    logOf('bm25', runs.low),
    logOf('unicode61', runs.high),
    logOf('porter', runs.high),
  ]);

  assert.deepEqual(tablesOf(section), [
    [
      ['run', 'ndcg', 'better than'],
      ['bm25', '0.375', '—'],
      ['unicode61', '0.875', 'bm25'],
      ['porter', '0.875', 'bm25'],
    ],
    [
      [
        'run',
        'against',
        'difference, marginal interval',
        'p',
        'Holm-adjusted p',
        'simultaneous interval',
        'verdict',
      ],
      [
        'unicode61',
        'bm25',
        '+0.500 [+0.500, +0.500]',
        '0.008',
        '0.023',
        '[0, ∞)',
        'better',
      ],
      [
        'porter',
        'bm25',
        '+0.500 [+0.500, +0.500]',
        '0.008',
        '0.023',
        '[0, ∞)',
        'better',
      ],
      [
        'porter',
        'unicode61',
        '0.000 [0.000, 0.000]',
        '1.000',
        '1.000',
        '[0.000, 0.000] at 95%',
        'no difference',
      ],
    ],
  ]);
});

void test.each(
  [
    {
      name: 'three runs, each better than the runs below it',
      logs: [
        ['bm25', 'low'],
        ['unicode61', 'mid'],
        ['porter', 'high'],
      ],
      higherIsBetter: true,
      claim:
        'Beyond chance on ndcg, corrected for 3 pairs: unicode61 is better than bm25; porter is better than bm25 and unicode61',
    },
    {
      name: 'two runs, one better',
      logs: [
        ['bm25', 'low'],
        ['porter', 'high'],
      ],
      higherIsBetter: true,
      claim: 'Beyond chance on ndcg: porter is better than bm25',
    },
    {
      name: 'two runs, the first better on a score where lower is better',
      logs: [
        ['bm25', 'low'],
        ['porter', 'high'],
      ],
      higherIsBetter: false,
      claim: 'Beyond chance on ndcg: bm25 is better than porter',
    },
    {
      name: 'two runs of the same scores',
      logs: [
        ['bm25', 'high'],
        ['porter', 'high'],
      ],
      higherIsBetter: true,
      claim: 'No difference beyond chance on ndcg',
    },
    {
      name: 'three runs of the same scores and an empty one',
      logs: [
        ['bm25', 'high'],
        ['unicode61', 'high'],
        ['porter', 'high'],
        ['e5', 'empty'],
      ],
      higherIsBetter: true,
      claim:
        'No difference beyond chance on ndcg, corrected for 3 pairs; 3 untested pairs',
    },
    {
      name: 'two runs better than a third, the same as each other, and an empty run',
      logs: [
        ['bm25', 'low'],
        ['unicode61', 'high'],
        ['porter', 'high'],
        ['e5', 'empty'],
      ],
      higherIsBetter: true,
      claim:
        'Beyond chance on ndcg, corrected for 3 pairs: unicode61 is better than bm25; porter is better than bm25; 1 pair with no difference; 3 untested pairs',
    },
    {
      name: 'two runs better than a third and the same as each other, with two pairs of no difference',
      logs: [
        ['bm25', 'low'],
        ['unicode61', 'high'],
        ['porter', 'high'],
        ['e5', 'high'],
      ],
      higherIsBetter: true,
      claim:
        'Beyond chance on ndcg, corrected for 6 pairs: unicode61 is better than bm25; porter is better than bm25; e5 is better than bm25; 3 pairs with no difference',
    },
    {
      name: 'a run better than one other, and an empty run',
      logs: [
        ['bm25', 'low'],
        ['porter', 'high'],
        ['e5', 'empty'],
      ],
      higherIsBetter: true,
      claim:
        'Beyond chance on ndcg: porter is better than bm25; 2 untested pairs',
    },
    {
      name: 'two empty runs',
      logs: [
        ['bm25', 'empty'],
        ['porter', 'empty'],
      ],
      higherIsBetter: true,
      claim:
        'ndcg is untested: no resample gave it a whole in both runs of any pair',
    },
    {
      name: '46 runs of the same scores, a family of thousands of pairs',
      logs: Array.from(
        { length: 46 },
        (_, at) => [`run-${at}`, 'high'] as const,
      ),
      higherIsBetter: true,
      claim: 'No difference beyond chance on ndcg, corrected for 1,035 pairs',
    },
    {
      name: 'two runs of the same scores and 45 empty runs, thousands of untested pairs',
      logs: [
        ['bm25', 'high'],
        ['porter', 'high'],
        ...Array.from(
          { length: 45 },
          (_, at) => [`empty-${at}`, 'empty'] as const,
        ),
      ],
      higherIsBetter: true,
      claim: 'No difference beyond chance on ndcg; 1,080 untested pairs',
    },
  ] as const,
  ({ name, logs, higherIsBetter, claim }) =>
    test(`the claim names each run that is better than another: ${name}`, () => {
      const [first, second, ...rest] = logs.map(([label, parts]) =>
        logOf(label, runs[parts]),
      );
      assert.ok(first !== undefined && second !== undefined);

      const section = sectionOf([first, second, ...rest], { higherIsBetter });

      assert.equal(section.claim, claim);
    }),
);

test('the row of an untested pair has no difference and no p, and an empty run has no total', () => {
  const section = sectionOf([logOf('bm25', runs.low), logOf('e5', runs.empty)]);

  assert.deepEqual(section.primitives, [
    new Table(
      ['run', 'ndcg', 'better than'],
      [
        [
          { text: 'bm25', tone: 'neutral' },
          { text: '0.375', tone: 'neutral' },
          { text: '—', tone: 'neutral' },
        ],
        [
          { text: 'e5', tone: 'neutral' },
          { text: '—', tone: 'neutral' },
          { text: '—', tone: 'neutral' },
        ],
      ],
    ),
    new Table(
      [
        'run',
        'against',
        'difference, marginal interval',
        'p',
        'Holm-adjusted p',
        'simultaneous interval',
        'verdict',
      ],
      [
        [
          { text: 'e5', tone: 'neutral' },
          { text: 'bm25', tone: 'neutral' },
          { text: '—', tone: 'neutral' },
          { text: '—', tone: 'neutral' },
          { text: '—', tone: 'neutral' },
          { text: '—', tone: 'neutral' },
          { text: 'untested', tone: 'neutral' },
        ],
      ],
    ),
  ]);
});

void test.each(
  [
    { parts: 'high', verdict: 'better', tone: 'good' },
    { parts: 'low', verdict: 'worse', tone: 'bad' },
    { parts: 'mid', verdict: 'no difference', tone: 'neutral' },
  ] as const,
  ({ parts, verdict, tone }) =>
    test(`a second run of ${parts} parts against one of mid parts reads ${verdict} with the tone ${tone}`, () => {
      const section = sectionOf([
        logOf('bm25', runs.mid),
        logOf('porter', runs[parts]),
      ]);

      const pairs = section.primitives[1];
      assert.ok(pairs instanceof Table);
      assert.deepEqual(pairs.rows[0]?.at(-1), { text: verdict, tone });
    }),
);

test('each pair shows the p and the Holm-adjusted p of its verdict', () => {
  const noise = defaultRng(5);
  const draw = () => noise.random(1)[0] ?? Number.NaN;
  const base = Array.from({ length: 30 }, draw);
  const logWith = (label: string, lift: number) =>
    new RunLog(
      { id: label, label, createdAt: new Date(0) },
      base.map((value, at) =>
        sample(`q${at}`, {
          ndcg: new Ratio(value + lift + (draw() - 0.5) * 0.6, 1),
        }),
      ),
    );
  const logs = [
    logWith('bm25', 0),
    logWith('unicode61', 0.04),
    logWith('porter', 0.08),
  ] as const;
  const comparison = (seed: number) => {
    const generator = defaultRng(seed);
    return new PairedComparison({
      nResamples: 500,
      stream: () => (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
      interval: percentile,
    });
  };
  const identified = (log: RunLog<string, Weighted>) => ({
    id: log.info.id,
    experiment: log.experiment(),
  });
  const verdicts = new AllPairsVerdicts({
    score: { name: 'ndcg', higherIsBetter: true },
    comparison: comparison(3),
  }).verdicts([identified(logs[0]), identified(logs[1]), identified(logs[2])]);

  const [, pairs] = tablesOf(new AllPairs(logs, { verdicts }));

  const numbers = verdicts.map((entry) => {
    assert.ok('adjusted' in entry);
    return [entry.verdict.p.toFixed(3), entry.adjusted.toFixed(3)];
  });
  assert.ok(numbers.some(([p, adjusted]) => p !== adjusted));
  assert.deepEqual(
    pairs?.slice(1).map(([, , , p, adjusted]) => [p, adjusted]),
    numbers,
  );
});

test('a difference from fewer resamples than the bootstrap drew says how many it kept', () => {
  const logWith = (label: string, part: number) =>
    new RunLog({ id: label, label, createdAt: new Date(0) }, [
      sample('a', { recall: new Ratio(part, 1) }),
      sample('b', { recall: new Ratio(0, 0) }),
    ]);
  const logs = [logWith('bm25', 0), logWith('porter', 1)] as const;
  // The bootstrap's [a, a], then [b, b], which has no whole in either run;
  // then the permutation test's 2 resamples, which swap no pair.
  const draws = [0, 0, 1, 1, 0, 0, 0, 0];
  const verdicts = new AllPairsVerdicts({
    score: { name: 'recall', higherIsBetter: true },
    comparison: new PairedComparison({
      nResamples: 2,
      stream: () => () => draws.shift() ?? Number.NaN,
      interval: percentile,
    }),
  }).verdicts([
    { id: 'bm25', experiment: logs[0].experiment() },
    { id: 'porter', experiment: logs[1].experiment() },
  ]);

  const [, pairs] = tablesOf(new AllPairs(logs, { verdicts }));

  assert.equal(
    pairs?.[1]?.[2],
    '+1.000 [+1.000, +1.000] from 1 of 2 resamples',
  );
});

const three = '(bm25, unicode61), (bm25, porter), (unicode61, porter)';

void test.each(
  [
    {
      name: 'the runs in another order',
      logs: ['bm25', 'unicode61', 'porter'],
      runs: ['unicode61', 'bm25', 'porter'],
      pairs: three,
      verdicts: '(unicode61, bm25), (unicode61, porter), (bm25, porter)',
    },
    {
      name: 'the runs of two of the logs',
      logs: ['bm25', 'unicode61', 'porter'],
      runs: ['bm25', 'unicode61'],
      pairs: three,
      verdicts: '(bm25, unicode61)',
    },
    {
      name: 'a last run that no log has',
      logs: ['bm25', 'unicode61', 'porter'],
      runs: ['bm25', 'unicode61', 'e5'],
      pairs: three,
      verdicts: '(bm25, unicode61), (bm25, e5), (unicode61, e5)',
    },
    {
      name: 'a first run that no log has',
      logs: ['bm25', 'unicode61', 'porter'],
      runs: ['e5', 'unicode61', 'porter'],
      pairs: three,
      verdicts: '(e5, unicode61), (e5, porter), (unicode61, porter)',
    },
    {
      name: 'a run more than the logs',
      logs: ['bm25', 'unicode61'],
      runs: ['bm25', 'unicode61', 'porter'],
      pairs: '(bm25, unicode61)',
      verdicts: three,
    },
  ] as const,
  ({ name, logs: labels, runs: ids, pairs, verdicts: compared }) =>
    test(`logs whose pairs are not the verdicts' are a RangeError: ${name}`, () => {
      const [firstLog, secondLog, ...restLogs] = labels.map((label) =>
        logOf(label, runs.low),
      );
      const [first, second, ...rest] = ids.map((id) => ({
        id,
        experiment: logOf(id, runs.low).experiment(),
      }));
      assert.ok(
        firstLog !== undefined &&
          secondLog !== undefined &&
          first !== undefined &&
          second !== undefined,
      );
      const verdicts = new AllPairsVerdicts({
        score: { name: 'ndcg', higherIsBetter: true },
        comparison: new PairedComparison({
          nResamples: 2,
          stream: () => () => 0,
          interval: percentile,
        }),
      }).verdicts([first, second, ...rest]);

      assert.throws(
        () => new AllPairs([firstLog, secondLog, ...restLogs], { verdicts }),
        {
          name: 'RangeError',
          message: `The runs give the pairs [${pairs}], and the verdicts compare [${compared}]`,
        },
      );
    }),
);

test('no verdicts are a RangeError', () => {
  assert.throws(
    () =>
      new AllPairs([logOf('bm25', runs.low), logOf('porter', runs.high)], {
        verdicts: [],
      }),
    {
      name: 'RangeError',
      message:
        'The runs give the pairs [(bm25, porter)], and the verdicts compare []',
    },
  );
});

test('the section renders as HTML and Markdown with its claim, its two tables and no NaN', () => {
  const section = sectionOf([
    logOf('bm25', runs.low),
    logOf('unicode61', runs.high),
    logOf('porter', runs.high),
  ]);

  const { html, heading, blocks } = render(section);

  assert.deepEqual(
    {
      html: { claim: html.includes(section.claim), nan: html.includes('NaN') },
      heading,
      blocks,
    },
    {
      html: { claim: true, nan: false },
      heading:
        'Beyond chance on ndcg, corrected for 3 pairs: unicode61 is better than bm25; porter is better than bm25; 1 pair with no difference',
      blocks: [
        [
          ['run', 'ndcg', 'better than'],
          ['bm25', '0.375', '—'],
          ['unicode61', '0.875', 'bm25'],
          ['porter', '0.875', 'bm25'],
        ],
        [
          [
            'run',
            'against',
            'difference, marginal interval',
            'p',
            'Holm-adjusted p',
            'simultaneous interval',
            'verdict',
          ],
          [
            'unicode61',
            'bm25',
            '+0.500 [+0.500, +0.500]',
            '0.008',
            '0.023',
            '[0, ∞)',
            '✓ better',
          ],
          [
            'porter',
            'bm25',
            '+0.500 [+0.500, +0.500]',
            '0.008',
            '0.023',
            '[0, ∞)',
            '✓ better',
          ],
          [
            'porter',
            'unicode61',
            '0.000 [0.000, 0.000]',
            '1.000',
            '1.000',
            '[0.000, 0.000] at 95%',
            'no difference',
          ],
        ],
        'paragraph',
      ],
    },
  );
});

test('a pair that the graph does not reject and whose test cannot reject it at its local level has a note below the tables, and one whose test can has none', () => {
  // bm25 and unicode61 have the same parts, so every swap pattern gives a
  // difference of 0 and the smallest p is 1. porter has the parts of bm25 the
  // other way round, so the 2^8 patterns give a smallest p of 2 / 256, below
  // the local level of 0.05 / 3 of each pair that no pair's rejection raises.
  const logWith = (label: string, parts: readonly [number, number]) =>
    new RunLog(
      { id: label, label, createdAt: new Date(0) },
      (['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const).map((testId, at) =>
        sample(testId, { ndcg: new Ratio(parts[at % 2] ?? 0, 4) }),
      ),
    );
  const section = sectionOf([
    logWith('bm25', [1, 2]),
    logWith('unicode61', [1, 2]),
    logWith('porter', [2, 1]),
  ]);

  const { html, blocks } = render(section);

  assert.deepEqual(
    {
      verdicts: tablesOf(section)[1]
        ?.slice(1)
        .map((row) => [row[0], row[1], row.at(-1)]),
      notes: notesOf(section),
      markdown: blocks.slice(2),
      html: notesOf(section).map((note) => html.includes(note)),
    },
    {
      verdicts: [
        ['unicode61', 'bm25', 'no difference'],
        ['porter', 'bm25', 'no difference'],
        ['porter', 'unicode61', 'no difference'],
      ],
      notes: [
        'unicode61 against bm25: this test cannot give a p below 1.0000, above its local level 0.0167, so it cannot reject: it needs more queries, or more resamples when its p is drawn',
      ],
      markdown: ['paragraph'],
      html: [true],
    },
  );
});

test('the claim and the tables name each run by its label, not its id', () => {
  const relabel = (log: RunLog<string, Weighted>, label: string) =>
    new RunLog({ ...log.info, label }, log.samples);
  const section = sectionOf([
    relabel(logOf('run-1', runs.low), 'bm25'),
    relabel(logOf('run-2', runs.high), 'porter'),
  ]);

  assert.deepEqual(
    { claim: section.claim, tables: tablesOf(section) },
    {
      claim: 'Beyond chance on ndcg: porter is better than bm25',
      tables: [
        [
          ['run', 'ndcg', 'better than'],
          ['bm25', '0.375', '—'],
          ['porter', '0.875', 'bm25'],
        ],
        [
          [
            'run',
            'against',
            'difference, marginal interval',
            'p',
            'Holm-adjusted p',
            'simultaneous interval',
            'verdict',
          ],
          [
            'porter',
            'bm25',
            '+0.500 [+0.500, +0.500]',
            '0.008',
            '0.008',
            '[0, ∞)',
            'better',
          ],
        ],
      ],
    },
  );
});
