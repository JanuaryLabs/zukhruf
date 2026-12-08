import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { Linear, PercentileInterval } from '@zukhruf/statistics';

import {
  type CorrectedVerdict,
  PairedBootstrap,
  PairedVerdicts,
  type PrimaryVerdict,
  Ratio,
  RunLog,
  RunPair,
  type Sample,
  Table,
  type Weighted,
} from '../index.ts';
import { higher } from '../testing/higher.ts';
import { render } from '../testing/render.ts';
import { sample } from '../testing/sample.ts';
import { Verdicts } from './index.ts';

const log = (label: string, samples: Sample<string, Weighted>[]) =>
  new RunLog({ id: label, label, createdAt: new Date(0) }, samples);

const percentile = new PercentileInterval({
  low: 0.025,
  high: 0.975,
  method: new Linear(),
});

// Two tests, a and b, on which each score rises or falls by 0.5 from the
// baseline to the change. A resample of [a, a] moves the score the other way
// (by 1), and a resample of [a, b] gives the observed difference.
const shapes = {
  // a: 1 of 1, then 0 of 1; b: 0 of 3, then 3 of 3. 0.25 → 0.75.
  rises: {
    a: [new Ratio(1, 1), new Ratio(0, 1)],
    b: [new Ratio(0, 3), new Ratio(3, 3)],
  },
  // a: 0 of 1, then 1 of 1; b: 3 of 3, then 0 of 3. 0.75 → 0.25.
  falls: {
    a: [new Ratio(0, 1), new Ratio(1, 1)],
    b: [new Ratio(3, 3), new Ratio(0, 3)],
  },
  // No whole on a or b in either run, so no resample has a value: untested.
  empty: {
    a: [new Ratio(0, 0), new Ratio(0, 0)],
    b: [new Ratio(0, 0), new Ratio(0, 0)],
  },
} as const;

type Shape = keyof typeof shapes;

// The pair of two runs on a and b, haiku the baseline and deepseek the
// change, with the shape of each score.
const pairOf = (scores: Record<string, Shape>) => {
  const side = (index: 0 | 1, testId: 'a' | 'b') =>
    sample(
      testId,
      Object.fromEntries(
        Object.entries(scores).map(([name, shape]) => [
          name,
          shapes[shape][testId][index],
        ]),
      ),
    );
  return new RunPair(
    log('haiku', [side(0, 'a'), side(0, 'b')]),
    log('deepseek', [side(1, 'a'), side(1, 'b')]),
  );
};

// A paired bootstrap of 100 resamples for each verdict, in order: for the
// score of the i-th verdict, the first against[i] resamples are [a, a] and the
// others [a, b], so its p is 2 · against[i] / 100 (at most 1).
const scripted = (...against: number[]) => {
  const draws = against.flatMap((count) =>
    Array.from({ length: 100 }, (_, resample) =>
      resample < count ? [0, 0] : [0, 1],
    ).flat(),
  );
  return new PairedBootstrap({
    nResamples: 100,
    randomIndex: () => draws.shift() ?? Number.NaN,
    interval: percentile,
  });
};

// The section of the verdicts that PairedVerdicts gives on the two runs of
// the pair, as a host composes them.
const verdictsSection = (
  pair: RunPair<string, Weighted>,
  options: ConstructorParameters<typeof PairedVerdicts>[0],
) =>
  new Verdicts(pair, {
    verdicts: new PairedVerdicts(options).verdicts(
      pair.baseline.run(),
      pair.change.run(),
    ),
  });

const table = (section: Verdicts<string, Weighted>) => {
  const [primitive] = section.primitives;
  assert.ok(primitive instanceof Table);
  return primitive;
};

const texts = (section: Verdicts<string, Weighted>) => {
  const { columns, rows } = table(section);
  return { columns, rows: rows.map((cells) => cells.map(({ text }) => text)) };
};

test('each row gives Run#total of each run and the numbers of its verdict, with the primary score first and the others in the order of the verdicts', () => {
  const ratios = (recall: Ratio, precision: Ratio, f1: Ratio) => ({
    recall,
    precision,
    f1,
  });
  const pair = new RunPair(
    log('baseline', [
      sample('a', ratios(new Ratio(1, 4), new Ratio(2, 3), new Ratio(1, 2))),
      sample('b', ratios(new Ratio(3, 5), new Ratio(1, 1), new Ratio(0, 1))),
      sample('c', ratios(new Ratio(2, 2), new Ratio(1, 3), new Ratio(2, 3))),
      sample('d', ratios(new Ratio(0, 3), new Ratio(4, 5), new Ratio(1, 1))),
    ]),
    log('change', [
      sample('a', ratios(new Ratio(3, 4), new Ratio(3, 3), new Ratio(2, 2))),
      sample('b', ratios(new Ratio(4, 5), new Ratio(0, 1), new Ratio(1, 1))),
      sample('c', ratios(new Ratio(2, 2), new Ratio(2, 3), new Ratio(3, 3))),
      sample('d', ratios(new Ratio(2, 3), new Ratio(5, 5), new Ratio(0, 1))),
    ]),
  );
  const generator = defaultRng(11);
  const baseline = pair.baseline.run();
  const change = pair.change.run();
  const verdicts = new PairedVerdicts({
    scores: [higher('recall'), higher('precision'), higher('f1')],
    primary: 'precision',
    bootstrap: new PairedBootstrap({
      nResamples: 200,
      randomIndex: (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
      interval: percentile,
    }),
  }).verdicts(baseline, change);
  const signed = (value: number) =>
    value.toLocaleString('en', {
      signDisplay: 'exceptZero',
      minimumFractionDigits: 3,
      maximumFractionDigits: 3,
    });
  const row = (entry: PrimaryVerdict | CorrectedVerdict) => {
    assert.ok(entry.result !== 'untested');
    const {
      name,
      difference: { observed, low, high },
      p,
    } = entry.verdict;
    return [
      name,
      baseline.total(name).value.toFixed(3),
      change.total(name).value.toFixed(3),
      `${signed(observed)} [${signed(low)}, ${signed(high)}]`,
      p.toFixed(3),
      'holm' in entry ? entry.holm.toFixed(3) : '—',
    ];
  };

  const { rows } = texts(new Verdicts(pair, { verdicts }));

  assert.deepEqual(
    rows.map((cells) => cells.slice(0, -1)),
    [verdicts.primary, ...verdicts.others].map(row),
  );
  assert.deepEqual(
    rows.map(([name]) => name),
    ['precision', 'recall', 'f1'],
  );
});

test('the columns name each number, and the difference is signed with its interval', () => {
  const section = verdictsSection(
    pairOf({ values_f1: 'rises', recall: 'falls' }),
    {
      scores: [higher('values_f1'), higher('recall')],
      primary: 'values_f1',
      bootstrap: scripted(50, 50),
    },
  );

  assert.deepEqual(texts(section), {
    columns: [
      'score',
      'baseline',
      'change',
      'difference',
      'p',
      'Holm p',
      'verdict',
    ],
    rows: [
      [
        'values_f1',
        '0.250',
        '0.750',
        '+0.500 [-1.000, +0.500]',
        '1.000',
        '—',
        'no difference',
      ],
      [
        'recall',
        '0.750',
        '0.250',
        '-0.500 [-0.500, +1.000]',
        '1.000',
        '1.000',
        'no difference',
      ],
    ],
  });
});

void test.each(
  [
    {
      name: 'a p of 0.04 among two scores is 0.08 after Holm',
      against: [2, 2, 10],
      expected: [
        ['primary', '0.040', '—', 'better'],
        ['recall', '0.040', '0.080', 'no difference'],
        ['precision', '0.200', '0.200', 'no difference'],
      ],
    },
    {
      name: 'a p of 0.02 among two scores is 0.04 after Holm',
      against: [2, 1, 10],
      expected: [
        ['primary', '0.040', '—', 'better'],
        ['recall', '0.020', '0.040', 'better'],
        ['precision', '0.200', '0.200', 'no difference'],
      ],
    },
  ],
  ({ name, against, expected }) =>
    test(`the primary score's row has no Holm p and each other row shows its Holm p: ${name}`, () => {
      const section = verdictsSection(
        pairOf({ primary: 'rises', recall: 'rises', precision: 'rises' }),
        {
          scores: [higher('primary'), higher('recall'), higher('precision')],
          primary: 'primary',
          bootstrap: scripted(...against),
        },
      );

      assert.deepEqual(
        texts(section).rows.map(([score, , , , p, holm, verdict]) => [
          score,
          p,
          holm,
          verdict,
        ]),
        expected,
      );
    }),
);

void test.each(
  [
    {
      shape: 'rises',
      higherIsBetter: true,
      against: 0,
      verdict: 'better',
      tone: 'good',
    },
    {
      shape: 'falls',
      higherIsBetter: true,
      against: 0,
      verdict: 'worse',
      tone: 'bad',
    },
    {
      shape: 'rises',
      higherIsBetter: false,
      against: 0,
      verdict: 'worse',
      tone: 'bad',
    },
    {
      shape: 'falls',
      higherIsBetter: false,
      against: 0,
      verdict: 'better',
      tone: 'good',
    },
    {
      shape: 'rises',
      higherIsBetter: true,
      against: 50,
      verdict: 'no difference',
      tone: 'neutral',
    },
    {
      shape: 'falls',
      higherIsBetter: false,
      against: 50,
      verdict: 'no difference',
      tone: 'neutral',
    },
  ] as const,
  ({ shape, higherIsBetter, against, verdict, tone }) =>
    test(`a score that ${shape}, better ${higherIsBetter ? 'higher' : 'lower'}, with a p of ${(2 * against) / 100}, reads ${verdict} with the tone ${tone}`, () => {
      const section = verdictsSection(pairOf({ cost: shape }), {
        scores: [{ name: 'cost', higherIsBetter }],
        primary: 'cost',
        bootstrap: scripted(against),
      });

      const [row] = table(section).rows;
      assert.deepEqual(row?.at(-1), { text: verdict, tone });
    }),
);

void test.each(
  [
    {
      name: 'a primary score better beyond chance, with no other score',
      scores: { values_f1: 'rises' },
      against: [0],
      claim:
        'deepseek is better than haiku beyond chance on values_f1: +0.500 [+0.500, +0.500]',
    },
    {
      name: 'a primary score worse beyond chance, and two other scores',
      scores: { values_f1: 'falls', recall: 'rises', precision: 'rises' },
      against: [0, 0, 50],
      claim:
        'deepseek is worse than haiku beyond chance on values_f1: -0.500 [-0.500, -0.500]; of the other 2 scores, after Holm, 1 better and 0 worse',
    },
    {
      name: 'a primary score with no difference, and one other score',
      scores: { values_f1: 'rises', recall: 'falls' },
      against: [50, 0],
      claim:
        'No difference beyond chance on values_f1 (+0.500 [-1.000, +0.500]); of the other 1 score, after Holm, 0 better and 1 worse',
    },
    {
      name: 'an untested primary score, with no other score',
      scores: { values_f1: 'empty' },
      against: [0],
      claim: 'values_f1 is untested: no resample gave it a whole in both runs',
    },
    {
      name: 'an untested primary score, and two other scores of which one is untested',
      scores: { values_f1: 'empty', recall: 'rises', precision: 'empty' },
      against: [0, 0, 0],
      claim:
        'values_f1 is untested: no resample gave it a whole in both runs; of the other 2 scores, after Holm, 1 better, 0 worse and 1 untested',
    },
    {
      name: 'a primary score better beyond chance, and one other score that is untested',
      scores: { values_f1: 'rises', recall: 'empty' },
      against: [0, 0],
      claim:
        'deepseek is better than haiku beyond chance on values_f1: +0.500 [+0.500, +0.500]; the other score is untested',
    },
    {
      name: 'every score untested',
      scores: { values_f1: 'empty', recall: 'empty', precision: 'empty' },
      against: [0, 0, 0],
      claim:
        'values_f1 is untested: no resample gave it a whole in both runs; the other 2 scores are untested',
    },
  ] as const,
  ({ name, scores, against, claim }) =>
    test(`the claim leads with the primary score: ${name}`, () => {
      const section = verdictsSection(pairOf(scores), {
        scores: Object.keys(scores).map(higher),
        primary: 'values_f1',
        bootstrap: scripted(...against),
      });

      assert.equal(section.claim, claim);
    }),
);

test('the row of an untested score has its totals of no whole, no difference and no p', () => {
  const section = verdictsSection(
    pairOf({ primary: 'rises', empty: 'empty', recall: 'rises' }),
    {
      scores: [higher('primary'), higher('empty'), higher('recall')],
      primary: 'primary',
      bootstrap: scripted(2, 0, 2),
    },
  );

  assert.deepEqual(table(section).rows.slice(1), [
    [
      { text: 'empty', tone: 'neutral' },
      { text: '—', tone: 'neutral' },
      { text: '—', tone: 'neutral' },
      { text: '—', tone: 'neutral' },
      { text: '—', tone: 'neutral' },
      { text: '—', tone: 'neutral' },
      { text: 'untested', tone: 'neutral' },
    ],
    [
      { text: 'recall', tone: 'neutral' },
      { text: '0.250', tone: 'neutral' },
      { text: '0.750', tone: 'neutral' },
      { text: '+0.500 [+0.500, +0.500]', tone: 'neutral' },
      { text: '0.040', tone: 'neutral' },
      { text: '0.040', tone: 'neutral' },
      { text: 'better', tone: 'good' },
    ],
  ]);
});

test('verdicts render as HTML and Markdown with their claim and with no NaN', () => {
  const section = verdictsSection(
    pairOf({ values_f1: 'rises', recall: 'falls' }),
    {
      scores: [higher('values_f1'), { name: 'recall', higherIsBetter: false }],
      primary: 'values_f1',
      bootstrap: scripted(0, 50),
    },
  );
  const { html, markdown, heading } = render(section);

  assert.deepEqual(
    {
      html: { claim: html.includes(section.claim), nan: html.includes('NaN') },
      markdown: { heading, nan: markdown.includes('NaN') },
    },
    {
      html: { claim: true, nan: false },
      markdown: {
        heading:
          'deepseek is better than haiku beyond chance on values_f1: +0.500 [+0.500, +0.500]; of the other 1 score, after Holm, 0 better and 0 worse',
        nan: false,
      },
    },
  );
});

test('a difference from fewer resamples than the bootstrap drew says how many it kept', () => {
  const pair = new RunPair(
    log('baseline', [
      sample('a', { recall: new Ratio(0, 1) }),
      sample('b', { recall: new Ratio(0, 0) }),
    ]),
    log('change', [
      sample('a', { recall: new Ratio(1, 1) }),
      sample('b', { recall: new Ratio(0, 0) }),
    ]),
  );
  // [a, a], then [b, b], which has no whole in either run.
  const draws = [0, 0, 1, 1];

  const section = verdictsSection(pair, {
    scores: [higher('recall')],
    primary: 'recall',
    bootstrap: new PairedBootstrap({
      nResamples: 2,
      randomIndex: () => draws.shift() ?? Number.NaN,
      interval: percentile,
    }),
  });

  assert.deepEqual(
    texts(section).rows.map(([, , , difference]) => difference),
    ['+1.000 [+1.000, +1.000] from 1 of 2 resamples'],
  );
});
