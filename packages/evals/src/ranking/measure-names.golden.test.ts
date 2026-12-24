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
  type Measure,
  NormalizedDcg,
  RankedPrecision,
  RankedRecall,
  ReciprocalRank,
  Unjudged,
} from './index.ts';

// fixtures/ir-measures/expected.json holds the name that ir_measures 0.4.3
// prints (str(measure)) for each measure of ./ranking and its options: an
// option left out, given at its default, or given another value. generate.py
// makes it from ir_measures' own measures, not from the names of this
// package, and checks that parse_measure reads each name back to itself.
// Each case gives only the options that its measure reads.
const cutoff = { k: z.number() };
const level = { relevanceLevel: z.number().exactOptional() };
const judgedOnly = { judgedOnly: z.boolean().exactOptional() };
const wholeList = { k: z.number().exactOptional() };
const measured = <Name extends string, Options extends z.ZodRawShape>(
  measure: Name,
  options: Options,
) =>
  z.strictObject({
    name: z.string(),
    measure: z.literal(measure),
    options: z.strictObject(options),
  });
const measureCase = z.discriminatedUnion('measure', [
  measured('NormalizedDcg', { ...cutoff, ...judgedOnly }),
  measured('HitRate', { ...cutoff, ...level, ...judgedOnly }),
  measured('ReciprocalRank', { ...wholeList, ...level, ...judgedOnly }),
  measured('AveragePrecision', { ...wholeList, ...level, ...judgedOnly }),
  measured('BinaryPreference', level),
  measured('InferredAveragePrecision', level),
  measured('RankedPrecision', { ...cutoff, ...level, ...judgedOnly }),
  measured('RankedRecall', { ...cutoff, ...level, ...judgedOnly }),
  measured('Unjudged', cutoff),
]);
type Case = z.infer<typeof measureCase>;
const { cases } = z
  .object({ cases: z.array(measureCase) })
  .parse(
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'fixtures/ir-measures/expected.json'),
        'utf8',
      ),
    ),
  );

function measureOf(fixture: Case): Measure {
  switch (fixture.measure) {
    case 'NormalizedDcg':
      return new NormalizedDcg(fixture.options);
    case 'HitRate':
      return new HitRate(fixture.options);
    case 'ReciprocalRank':
      return new ReciprocalRank(fixture.options);
    case 'AveragePrecision':
      return new AveragePrecision(fixture.options);
    case 'BinaryPreference':
      return new BinaryPreference(fixture.options);
    case 'InferredAveragePrecision':
      return new InferredAveragePrecision(fixture.options);
    case 'RankedPrecision':
      return new RankedPrecision(fixture.options);
    case 'RankedRecall':
      return new RankedRecall(fixture.options);
    case 'Unjudged':
      return new Unjudged(fixture.options);
  }
}

void test.each(cases, (fixture) =>
  test(`${fixture.measure} with ${JSON.stringify(fixture.options)} is named ${fixture.name}, as ir_measures 0.4.3 prints it`, () => {
    assert.equal(measureOf(fixture).name, fixture.name);
  }),
);

test('the fixture names every measure of ./ranking', () => {
  assert.deepEqual(
    new Set(cases.map(({ measure }) => measure)),
    new Set([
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
  );
});
