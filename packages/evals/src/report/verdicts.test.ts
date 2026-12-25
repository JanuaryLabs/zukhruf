import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';
import { defaultRng } from '@zukhruf/random';
import { BcaInterval, Linear } from '@zukhruf/statistics';

import {
  type AdjustedVerdict,
  ManyToOneVerdicts,
  Note,
  PairedComparison,
  Ratio,
  RunLog,
  RunPair,
  type Sample,
  Table,
  type UntestedScore,
  type Weighted,
} from '../index.ts';
import { higher } from '../testing/higher.ts';
import { render } from '../testing/render.ts';
import { sample } from '../testing/sample.ts';
import { Verdicts } from './index.ts';

const log = (label: string, samples: Sample<string, Weighted>[]) =>
  new RunLog({ id: label, label, createdAt: new Date(0) }, samples);

const bca = new BcaInterval({ alpha: 0.05, method: new Linear() });

// Two tests, a and b, on which each score rises or falls by 0.5 from the
// baseline to the change. A bootstrap resample of [a, a] moves the score the
// other way (by 1), and one of [a, b] gives the observed difference. A
// permutation resample that swaps no pair gives the observed difference, and
// one that swaps every pair gives its negative.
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

// Tests a and b, and 9 tests of no whole that add nothing to a sum, so that
// 2^11 swap patterns are more than the resamples of scripted and the
// permutation test draws.
const tests = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'] as const;

// The pair of two runs on the tests, haiku the baseline and deepseek the
// change, with the shape of each score.
const pairOf = (scores: Record<string, Shape>) => {
  const side = (index: 0 | 1, testId: (typeof tests)[number]) =>
    sample(
      testId,
      Object.fromEntries(
        Object.entries(scores).map(([name, shape]) => [
          name,
          testId === 'a' || testId === 'b'
            ? shapes[shape][testId][index]
            : new Ratio(0, 0),
        ]),
      ),
    );
  return new RunPair(
    log(
      'haiku',
      tests.map((testId) => side(0, testId)),
    ),
    log(
      'deepseek',
      tests.map((testId) => side(1, testId)),
    ),
  );
};

// A paired comparison of 999 resamples for each verdict, in order: for the
// score of the i-th verdict, the first extreme[i] bootstrap resamples draw
// [a, a, c, …, k] and the others [a, b, c, …, k], and the first extreme[i]
// permutation resamples swap no pair and the others swap every pair. Only
// the resamples that swap no pair are as extreme as the observed difference,
// so p is 2 · (extreme[i] + 1) / 1000, at most 1. The bootstrap asks for an
// index of 11 tests and the permutation test for a swap of 2; an untested
// verdict draws no swap.
const scripted = (...extreme: number[]) => {
  const resamples = 999;
  const perVerdict = resamples * tests.length;
  let bootstrapped = 0;
  let swapped = 0;
  return new PairedComparison({
    nResamples: resamples,
    stream: () => (n) => {
      if (n === tests.length) {
        const at = bootstrapped;
        bootstrapped += 1;
        if (at % perVerdict === 0) swapped = 0;
        const position = at % tests.length;
        if (position !== 1) return position;
        const resample = Math.floor(at / tests.length) % resamples;
        const count = extreme[Math.floor(at / perVerdict)] ?? Number.NaN;
        return resample < count ? 0 : 1;
      }
      const count =
        extreme[Math.floor((bootstrapped - 1) / perVerdict)] ?? Number.NaN;
      const resample = Math.floor(swapped / tests.length);
      swapped += 1;
      return resample < count ? 0 : 1;
    },
    interval: bca,
  });
};

// The baseline and the change of the pair, with the ids of their logs.
const experimentsOf = (pair: RunPair<string, Weighted>) => ({
  baseline: {
    id: pair.baseline.info.id,
    experiment: pair.baseline.experiment(),
  },
  changes: [
    { id: pair.change.info.id, experiment: pair.change.experiment() },
  ] as const,
});

// The section of the verdicts that ManyToOneVerdicts gives on the pair, its
// change the one change of the family, as a host composes them.
const verdictsSection = (
  pair: RunPair<string, Weighted>,
  options: ConstructorParameters<typeof ManyToOneVerdicts>[0],
) => {
  const [verdicts] = new ManyToOneVerdicts(options).verdicts(
    experimentsOf(pair),
  );
  return new Verdicts(pair, { verdicts });
};

const table = (section: Verdicts<string, Weighted>) => {
  const [primitive] = section.primitives;
  assert.ok(primitive instanceof Table);
  return primitive;
};

const texts = (section: Verdicts<string, Weighted>) => {
  const { columns, rows } = table(section);
  return { columns, rows: rows.map((cells) => cells.map(({ text }) => text)) };
};

test('each tested row gives the means of its verdict, here Experiment#total of each run, and the numbers of its verdict, with the primary score first and the secondary scores in the order of the verdicts', () => {
  const ratios = (recall: Ratio, precision: Ratio, f1: Ratio) => ({
    recall,
    precision,
    f1,
  });
  // Each of the 4 tests three times, so that the permutation test of recall
  // can reach a p below 0.05 and the gate opens.
  const copies = (testId: string) =>
    [1, 2, 3].map((copy) => `${testId}${copy}`);
  const pair = new RunPair(
    log('baseline', [
      ...copies('a').map((id) =>
        sample(id, ratios(new Ratio(1, 4), new Ratio(2, 3), new Ratio(1, 2))),
      ),
      ...copies('b').map((id) =>
        sample(id, ratios(new Ratio(3, 5), new Ratio(1, 1), new Ratio(0, 1))),
      ),
      ...copies('c').map((id) =>
        sample(id, ratios(new Ratio(2, 2), new Ratio(1, 3), new Ratio(2, 3))),
      ),
      ...copies('d').map((id) =>
        sample(id, ratios(new Ratio(0, 3), new Ratio(4, 5), new Ratio(1, 1))),
      ),
    ]),
    log('change', [
      ...copies('a').map((id) =>
        sample(id, ratios(new Ratio(3, 4), new Ratio(3, 3), new Ratio(2, 2))),
      ),
      ...copies('b').map((id) =>
        sample(id, ratios(new Ratio(4, 5), new Ratio(0, 1), new Ratio(1, 1))),
      ),
      ...copies('c').map((id) =>
        sample(id, ratios(new Ratio(2, 2), new Ratio(2, 3), new Ratio(3, 3))),
      ),
      ...copies('d').map((id) =>
        sample(id, ratios(new Ratio(2, 3), new Ratio(5, 5), new Ratio(0, 1))),
      ),
    ]),
  );
  const generator = defaultRng(11);
  const baseline = pair.baseline.experiment();
  const change = pair.change.experiment();
  const [verdicts] = new ManyToOneVerdicts({
    primary: higher('recall'),
    secondaries: [higher('precision'), higher('f1')],
    comparison: new PairedComparison({
      nResamples: 200,
      stream: () => (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
      interval: bca,
    }),
  }).verdicts({
    baseline: { id: 'baseline', experiment: baseline },
    changes: [{ id: 'change', experiment: change }],
  });
  const signed = (value: number) =>
    value.toLocaleString('en', {
      signDisplay: 'exceptZero',
      minimumFractionDigits: 3,
      maximumFractionDigits: 3,
    });
  const row = (entry: AdjustedVerdict | UntestedScore) => {
    assert.ok('adjusted' in entry);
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
      entry.adjusted.toFixed(3),
    ];
  };

  const { rows } = texts(new Verdicts(pair, { verdicts }));

  assert.equal(verdicts.gate, 'open');
  assert.deepEqual(
    rows.map((cells) => cells.slice(0, -2)),
    [verdicts.primary, ...verdicts.secondaries].map(row),
  );
  // recall is rejected and leaves the graph, and precision and f1, which are
  // not, end with half of its weight each: 0.025, cut at 97.5%.
  assert.deepEqual(
    rows.map((cells) => cells.at(-2)),
    ['[0, ∞)', '[-0.083, +0.263] at 97.5%', '[-0.150, +0.503] at 97.5%'],
  );
  assert.deepEqual(
    rows.map(([name]) => name),
    ['recall', 'precision', 'f1'],
  );
});

test('the columns name each number, the difference is signed with its interval, and a score behind a closed gate shows its numbers and reads no difference', () => {
  const section = verdictsSection(
    pairOf({ values_f1: 'rises', recall: 'falls' }),
    {
      primary: higher('values_f1'),
      secondaries: [higher('recall')],
      comparison: scripted(499, 0),
    },
  );

  assert.deepEqual(texts(section), {
    columns: [
      'score',
      'baseline',
      'change',
      'difference, marginal interval',
      'p',
      'adjusted p',
      'simultaneous interval',
      'verdict',
    ],
    rows: [
      [
        'values_f1',
        '0.250',
        '0.750',
        '+0.500 [-1.000, +0.500]',
        '1.000',
        '1.000',
        '[-1.000, +0.500] at 95%',
        'no difference',
      ],
      [
        'recall',
        '0.750',
        '0.250',
        '-0.500 [-0.500, -0.500]',
        '0.002',
        '1.000',
        '(−∞, ∞)',
        'no difference',
      ],
    ],
  });
});

void test.each(
  [
    {
      name: 'a p of 0.04 among two scores is 0.08 after Holm',
      extreme: [19, 19, 99],
      expected: [
        ['primary', '0.040', '0.040', 'better'],
        ['recall', '0.040', '0.080', 'no difference'],
        ['precision', '0.200', '0.200', 'no difference'],
      ],
    },
    {
      name: 'a p of 0.02 among two scores is 0.04 after Holm',
      extreme: [19, 9, 99],
      expected: [
        ['primary', '0.040', '0.040', 'better'],
        ['recall', '0.020', '0.040', 'better'],
        ['precision', '0.200', '0.200', 'no difference'],
      ],
    },
  ],
  ({ name, extreme, expected }) =>
    test(`each row shows its adjusted p: ${name}`, () => {
      const section = verdictsSection(
        pairOf({ primary: 'rises', recall: 'rises', precision: 'rises' }),
        {
          primary: higher('primary'),
          secondaries: [higher('recall'), higher('precision')],
          comparison: scripted(...extreme),
        },
      );

      assert.deepEqual(
        texts(section).rows.map(([score, , , , p, holm, , verdict]) => [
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
      extreme: 0,
      verdict: 'better',
      tone: 'good',
    },
    {
      shape: 'falls',
      higherIsBetter: true,
      extreme: 0,
      verdict: 'worse',
      tone: 'bad',
    },
    {
      shape: 'rises',
      higherIsBetter: false,
      extreme: 0,
      verdict: 'worse',
      tone: 'bad',
    },
    {
      shape: 'falls',
      higherIsBetter: false,
      extreme: 0,
      verdict: 'better',
      tone: 'good',
    },
    {
      shape: 'rises',
      higherIsBetter: true,
      extreme: 499,
      verdict: 'no difference',
      tone: 'neutral',
    },
    {
      shape: 'falls',
      higherIsBetter: false,
      extreme: 499,
      verdict: 'no difference',
      tone: 'neutral',
    },
  ] as const,
  ({ shape, higherIsBetter, extreme, verdict, tone }) =>
    test(`a score that ${shape}, better ${higherIsBetter ? 'higher' : 'lower'}, with a p of ${Math.min(1, (extreme + 1) / 500)}, reads ${verdict} with the tone ${tone}`, () => {
      const section = verdictsSection(pairOf({ cost: shape }), {
        primary: { name: 'cost', higherIsBetter },
        secondaries: [],
        comparison: scripted(extreme),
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
      extreme: [0],
      claim:
        'deepseek is better than haiku beyond chance on values_f1: +0.500, simultaneous [0, ∞)',
    },
    {
      name: 'a primary score worse beyond chance, and two secondary scores behind its closed gate',
      scores: { values_f1: 'falls', recall: 'rises', precision: 'rises' },
      extreme: [0, 0, 0],
      claim:
        'deepseek is worse than haiku beyond chance on values_f1: -0.500, simultaneous (−∞, 0]; the other 2 scores are not beyond chance: the primary score is worse',
    },
    {
      name: 'a primary score with no difference, and one secondary score behind its closed gate',
      scores: { values_f1: 'rises', recall: 'falls' },
      extreme: [499, 0],
      claim:
        'No difference of deepseek over haiku beyond chance on values_f1 (+0.500, simultaneous [-1.000, +0.500] at 95%); the other score is not beyond chance: the primary score did not pass',
    },
    {
      name: 'a primary score better beyond chance, and two secondary scores',
      scores: { values_f1: 'rises', recall: 'rises', precision: 'falls' },
      extreme: [0, 0, 499],
      claim:
        'deepseek is better than haiku beyond chance on values_f1: +0.500, simultaneous [0, ∞); of the other 2 scores, 1 better and 0 worse',
    },
    {
      name: 'an untested primary score, with no other score',
      scores: { values_f1: 'empty' },
      extreme: [0],
      claim:
        'values_f1 is untested for deepseek against haiku: no resample gave it a whole in both runs',
    },
    {
      name: 'an untested primary score, and two secondary scores behind its closed gate of which one is untested',
      scores: { values_f1: 'empty', recall: 'rises', precision: 'empty' },
      extreme: [0, 0, 0],
      claim:
        'values_f1 is untested for deepseek against haiku: no resample gave it a whole in both runs; of the other 2 scores, 1 not beyond chance and 1 untested: the primary score did not pass',
    },
    {
      name: 'an untested primary score, and two tested secondary scores behind its closed gate',
      scores: { values_f1: 'empty', recall: 'rises', precision: 'falls' },
      extreme: [0, 0, 0],
      claim:
        'values_f1 is untested for deepseek against haiku: no resample gave it a whole in both runs; the other 2 scores are not beyond chance: the primary score did not pass',
    },
    {
      name: 'a primary score worse beyond chance, and two secondary scores behind its closed gate that are untested',
      scores: { values_f1: 'falls', recall: 'empty', precision: 'empty' },
      extreme: [0, 0, 0],
      claim:
        'deepseek is worse than haiku beyond chance on values_f1: -0.500, simultaneous (−∞, 0]; the other 2 scores are untested',
    },
    {
      name: 'a primary score better beyond chance, and two secondary scores of which one is untested',
      scores: { values_f1: 'rises', recall: 'rises', precision: 'empty' },
      extreme: [0, 0, 0],
      claim:
        'deepseek is better than haiku beyond chance on values_f1: +0.500, simultaneous [0, ∞); of the other 2 scores, 1 better, 0 worse and 1 untested',
    },
    {
      name: 'a primary score better beyond chance, and one other score that is untested',
      scores: { values_f1: 'rises', recall: 'empty' },
      extreme: [0, 0],
      claim:
        'deepseek is better than haiku beyond chance on values_f1: +0.500, simultaneous [0, ∞); the other score is untested',
    },
    {
      name: 'a primary score better beyond chance, and two secondary scores that are untested',
      scores: { values_f1: 'rises', recall: 'empty', precision: 'empty' },
      extreme: [0, 0, 0],
      claim:
        'deepseek is better than haiku beyond chance on values_f1: +0.500, simultaneous [0, ∞); the other 2 scores are untested',
    },
  ] as const,
  ({ name, scores, extreme, claim }) =>
    test(`the claim leads with the primary score: ${name}`, () => {
      const [, ...secondaries] = Object.keys(scores);
      const section = verdictsSection(pairOf(scores), {
        primary: higher('values_f1'),
        secondaries: secondaries.map(higher),
        comparison: scripted(...extreme),
      });

      assert.equal(section.claim, claim);
    }),
);

// A paired comparison of one resample that draws the first test: enough
// for a verdict whose score is empty or behind a closed gate.
const oneResample = () =>
  new PairedComparison({
    nResamples: 1,
    stream: () => () => 0,
    interval: bca,
  });

void test.each(
  [
    {
      name: 'an untested primary score, and every other score untested',
      primary: 'empty',
      rising: [],
      comparison: oneResample,
      claim:
        'values_f1 is untested for deepseek against haiku: no resample gave it a whole in both runs; the other 1,200 scores are untested',
    },
    {
      name: 'an untested primary score, and one other score behind its closed gate',
      primary: 'empty',
      rising: ['recall'],
      comparison: oneResample,
      claim:
        'values_f1 is untested for deepseek against haiku: no resample gave it a whole in both runs; of the other 1,201 scores, 1 not beyond chance and 1,200 untested: the primary score did not pass',
    },
    {
      name: 'a primary score better beyond chance, and one other score better',
      primary: 'rises',
      rising: ['recall'],
      comparison: () => scripted(0, 0),
      claim:
        'deepseek is better than haiku beyond chance on values_f1: +0.500, simultaneous [0, ∞); of the other 1,201 scores, 1 better, 0 worse and 1,200 untested',
    },
  ] as const,
  ({ name, primary, rising, comparison, claim }) =>
    test(`the claim counts thousands of untested other scores with a thousands separator: ${name}`, () => {
      const empty = Array.from({ length: 1200 }, (_, at) => `score_${at}`);
      const section = verdictsSection(
        pairOf({
          values_f1: primary,
          ...Object.fromEntries(rising.map((name) => [name, 'rises' as const])),
          ...Object.fromEntries(empty.map((name) => [name, 'empty' as const])),
        }),
        {
          primary: higher('values_f1'),
          secondaries: [...rising, ...empty].map(higher),
          comparison: comparison(),
        },
      );

      assert.equal(section.claim, claim);
    }),
);

test('the row of an untested score has its totals of no whole, no difference and no p', () => {
  const section = verdictsSection(
    pairOf({ primary: 'rises', empty: 'empty', recall: 'rises' }),
    {
      primary: higher('primary'),
      secondaries: [higher('empty'), higher('recall')],
      comparison: scripted(19, 0, 19),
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
      { text: '[0, ∞)', tone: 'neutral' },
      { text: 'better', tone: 'good' },
    ],
  ]);
});

test('verdicts render as HTML and Markdown with their claim and with no NaN', () => {
  const section = verdictsSection(
    pairOf({ values_f1: 'rises', recall: 'falls' }),
    {
      primary: higher('values_f1'),
      secondaries: [{ name: 'recall', higherIsBetter: false }],
      comparison: scripted(0, 499),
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
          'deepseek is better than haiku beyond chance on values_f1: +0.500, simultaneous [0, ∞); of the other 1 score, 0 better and 0 worse',
        nan: false,
      },
    },
  );
});

void test.each(
  [
    {
      name: 'a test of 9 resamples, whose smallest p is 0.2, is named below the table',
      nResamples: 9,
      notes: [
        'values_f1: this test cannot give a p below 0.2000, above its local level 0.0500, so it cannot reject: it needs more queries, or more resamples when its p is drawn',
      ],
    },
    {
      name: 'a test of 999 resamples, whose smallest p is 0.002, is not',
      nResamples: 999,
      notes: [],
    },
  ],
  ({ name, nResamples, notes }) =>
    test(`an inconclusive score whose test cannot reject it at its local level: ${name}`, () => {
      const generator = defaultRng(3);
      const section = verdictsSection(pairOf({ values_f1: 'rises' }), {
        primary: higher('values_f1'),
        secondaries: [],
        comparison: new PairedComparison({
          nResamples,
          stream: () => (n) => generator.integers(0, n, 1)[0] ?? Number.NaN,
          interval: bca,
        }),
      });

      const { html, blocks } = render(section);

      assert.deepEqual(
        {
          verdict: table(section).rows[0]?.at(-1)?.text,
          notes: section.primitives.flatMap((primitive) =>
            primitive instanceof Note ? [primitive.text] : [],
          ),
          markdown: blocks.slice(1),
          html: notes.map((note) => html.includes(note)),
        },
        {
          verdict: 'no difference',
          notes,
          markdown: notes.map(() => 'paragraph'),
          html: notes.map(() => true),
        },
      );
    }),
);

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
  // The bootstrap's [a, a], then [b, b], which has no whole in either run;
  // then the permutation test's 2 resamples, which swap no pair.
  const draws = [0, 0, 1, 1, 0, 0, 0, 0];

  const section = verdictsSection(pair, {
    primary: higher('recall'),
    secondaries: [],
    comparison: new PairedComparison({
      nResamples: 2,
      stream: () => () => draws.shift() ?? Number.NaN,
      interval: bca,
    }),
  });

  assert.deepEqual(
    texts(section).rows.map(([, , , difference]) => difference),
    ['+1.000 [+1.000, +1.000] from 1 of 2 resamples'],
  );
});

test('the claim names the family when it holds more than one change', () => {
  const pair = pairOf({ values_f1: 'rises', recall: 'rises' });
  const { baseline, changes } = experimentsOf(pair);
  const [deepseek] = changes;

  const [verdicts] = new ManyToOneVerdicts({
    primary: higher('values_f1'),
    secondaries: [higher('recall')],
    comparison: scripted(0, 0, 0, 0, 0, 0),
  }).verdicts({
    baseline,
    changes: [
      deepseek,
      { id: 'qwen', experiment: deepseek.experiment },
      { id: 'mistral', experiment: deepseek.experiment },
    ],
  });

  assert.equal(
    new Verdicts(pair, { verdicts }).claim,
    'deepseek is better than haiku beyond chance on values_f1, corrected for 3 changes: +0.500, simultaneous [0, ∞); of the other 1 score, 1 better and 0 worse',
  );
});

void test.each(
  [
    {
      name: 'with no difference',
      shape: 'rises',
      claims: [
        'No difference of deepseek over haiku beyond chance on values_f1, corrected for 2 changes (+0.500, simultaneous [-1.000, +0.500] at 97.5%)',
        'No difference of qwen over haiku beyond chance on values_f1, corrected for 2 changes (+0.500, simultaneous [-1.000, +0.500] at 97.5%)',
      ],
    },
    {
      name: 'untested',
      shape: 'empty',
      claims: [
        'values_f1 is untested for deepseek against haiku: no resample gave it a whole in both runs',
        'values_f1 is untested for qwen against haiku: no resample gave it a whole in both runs',
      ],
    },
  ] as const,
  ({ name, shape, claims }) =>
    test(`two changes of one family with the same numbers have claims that name their change: ${name}`, () => {
      const deepseek = pairOf({ values_f1: shape });
      const qwen = new RunPair(
        deepseek.baseline,
        log('qwen', [...deepseek.change.samples]),
      );

      const [first, second] = new ManyToOneVerdicts({
        primary: higher('values_f1'),
        secondaries: [],
        comparison: scripted(499, 499),
      }).verdicts({
        baseline: experimentsOf(deepseek).baseline,
        changes: [
          ...experimentsOf(deepseek).changes,
          ...experimentsOf(qwen).changes,
        ],
      });

      assert.ok(second);
      assert.deepEqual(
        [
          new Verdicts(deepseek, { verdicts: first }).claim,
          new Verdicts(qwen, { verdicts: second }).claim,
        ],
        claims,
      );
    }),
);

void test.each(
  [
    { name: "the baseline's", baseline: 'gpt', change: 'deepseek' },
    { name: "the change's", baseline: 'haiku', change: 'gpt' },
  ],
  ({ name, baseline, change }) =>
    test(`a pair whose ids are not the verdicts' is a RangeError: ${name}`, () => {
      const pair = pairOf({ values_f1: 'rises' });
      const experiments = experimentsOf(pair);

      const [verdicts] = new ManyToOneVerdicts({
        primary: higher('values_f1'),
        secondaries: [],
        comparison: scripted(0),
      }).verdicts({
        baseline: { ...experiments.baseline, id: baseline },
        changes: [{ ...experiments.changes[0], id: change }],
      });

      assert.throws(() => new Verdicts(pair, { verdicts }), {
        name: 'RangeError',
        message: `The pair compares "deepseek" with "haiku", and the verdicts compare "${change}" with "${baseline}"`,
      });
    }),
);
