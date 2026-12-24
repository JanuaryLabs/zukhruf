import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import { test } from '@zukhruf/parameterized-test';

import {
  AveragePrecision,
  BinaryPreference,
  HitRate,
  InferredAveragePrecision,
  NormalizedDcg,
  RankedPrecision,
  RankedRecall,
  ReciprocalRank,
  Unjudged,
  parseMeasure,
} from './index.ts';

const CLASSES = {
  NormalizedDcg,
  HitRate,
  ReciprocalRank,
  AveragePrecision,
  BinaryPreference,
  InferredAveragePrecision,
  RankedPrecision,
  RankedRecall,
  Unjudged,
} as const;

// fixtures/ir-measures/expected.json holds, beside the name of each measure
// and its options (`cases`), what ir_measures 0.4.3's parse_measure reads
// each name of `parsed` as: str() of the measure that it parses and
// validates, or the class of its error. generate.py makes it.
const parsedName = z.union([
  z.strictObject({ input: z.string(), name: z.string() }),
  z.strictObject({ input: z.string(), error: z.string() }),
]);
type Parsed = z.infer<typeof parsedName>;
const { cases, parsed } = z
  .object({
    cases: z.array(
      z.object({
        measure: z.enum([
          'NormalizedDcg',
          'HitRate',
          'ReciprocalRank',
          'AveragePrecision',
          'BinaryPreference',
          'InferredAveragePrecision',
          'RankedPrecision',
          'RankedRecall',
          'Unjudged',
        ]),
        name: z.string(),
      }),
    ),
    parsed: z.array(parsedName),
  })
  .parse(
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures/ir-measures/expected.json'),
        'utf8',
      ),
    ),
  );

// The names that ir_measures reads and the package refuses, each with its
// reason (ranking ADR 0025).
const REFUSED: ReadonlyMap<string, RegExp> = new Map([
  // The package's nDCG has a cut-off; trec_eval's ndcg over the whole list
  // is not one of its measures.
  ['nDCG', /nDCG needs a cut-off/],
  // A relevance level is 1 or more (ranking ADR 0001), and a cut-off too.
  ['R(rel=0)@5', /relevance level/],
  ['P@0', /k is a whole number of 1 or more, not 0/],
  // The cut-off is written after @ only, as Measure.__repr__ prints it.
  ['AP(cutoff=5)@10', /"cutoff=5" is not a param/],
  ['RR(cutoff=10)', /"cutoff=10" is not a param/],
  // A name is the printed grammar, not any Python expression that names it.
  ['P@1_0', /@ takes a whole number, not "1_0"/],
  ['nDCG @ 10', /is not the name of a measure/],
  // The package's nDCG reads the grade as the gain, with no dcg param.
  ["nDCG(dcg='exp-log2')@10", /is not a param/],
]);

// ir_measures prints the params in the order given; the package prints them
// in the order of SUPPORTED_PARAMS, rel before judged_only (ranking ADR 0020).
function inSupportedOrder(name: string): string {
  return name.replace(
    /\((judged_only=\w+),(rel=\d+)\)/,
    (_match, judgedOnly: string, rel: string) => `(${rel},${judgedOnly})`,
  );
}

void test.each(cases, ({ measure, name }) =>
  test(`parseMeasure reads ${name} back to a ${measure} with that name`, () => {
    const parsedMeasure = parseMeasure(name);

    assert.deepEqual(
      { constructor: parsedMeasure.constructor, name: parsedMeasure.name },
      { constructor: CLASSES[measure], name },
    );
  }),
);

void test.each(
  parsed.filter(
    (each): each is Extract<Parsed, { name: string }> =>
      'name' in each && !REFUSED.has(each.input),
  ),
  ({ input, name }) =>
    test(`parseMeasure reads ${input} as the measure that ir_measures 0.4.3 reads it as, ${name}`, () => {
      assert.equal(parseMeasure(input).name, inSupportedOrder(name));
    }),
);

void test.each(
  parsed.filter((each) => 'error' in each && each.input !== 'Unjudged@10'),
  ({ input }) =>
    test(`parseMeasure refuses ${input}, which ir_measures 0.4.3 refuses, with a RangeError that names it`, () => {
      assert.throws(
        () => parseMeasure(input),
        (error) => error instanceof RangeError && error.message.includes(input),
      );
    }),
);

void test.each([...REFUSED], ([input, reason]) =>
  test(`parseMeasure refuses ${input}, which ir_measures 0.4.3 reads, with a RangeError that names it and says why`, () => {
    assert.throws(
      () => parseMeasure(input),
      (error) =>
        error instanceof RangeError &&
        error.message.includes(input) &&
        reason.test(error.message),
    );
  }),
);

test('the names that ir_measures reads and the package refuses are the ones listed, and each is in the fixture', () => {
  assert.deepEqual(
    new Set(
      parsed
        .filter((each) => 'name' in each && !isRead(each.input))
        .map(({ input }) => input),
    ),
    new Set(REFUSED.keys()),
  );
});

test("parseMeasure reads Unjudged@k, the package's own name that ir_measures does not register (ranking ADR 0020, rule 5)", () => {
  assert.deepEqual(
    [
      parsed.find(({ input }) => input === 'Unjudged@10'),
      parseMeasure('Unjudged@10'),
    ],
    [{ input: 'Unjudged@10', error: 'NameError' }, new Unjudged({ k: 10 })],
  );
});

function isRead(input: string): boolean {
  try {
    parseMeasure(input);
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}
