import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import {
  AveragePrecision,
  type AveragePrecisionOptions,
  BinaryPreference,
  type BinaryPreferenceOptions,
  HitRate,
  type HitRateOptions,
  InferredAveragePrecision,
  type InferredAveragePrecisionOptions,
  type Measure,
  NormalizedDcg,
  type NormalizedDcgOptions,
  RankedPrecision,
  type RankedPrecisionOptions,
  RankedRecall,
  type RankedRecallOptions,
  ReciprocalRank,
  type ReciprocalRankOptions,
  Unjudged,
  type UnjudgedOptions,
} from './index.ts';

// fixtures/ir-measures/expected.json holds the name that ir_measures 0.4.3
// prints (str(measure)) for each measure of ./ranking and its options: an
// option left out, given at its default, or given another value. generate.py
// makes it from ir_measures' own measures, not from the names of this
// package, and checks that parse_measure reads each name back to itself.
// Each case gives only the options that its measure reads.
type Case = { readonly name: string } & (
  | {
      readonly measure: 'NormalizedDcg';
      readonly options: NormalizedDcgOptions;
    }
  | { readonly measure: 'HitRate'; readonly options: HitRateOptions }
  | {
      readonly measure: 'ReciprocalRank';
      readonly options: ReciprocalRankOptions;
    }
  | {
      readonly measure: 'AveragePrecision';
      readonly options: AveragePrecisionOptions;
    }
  | {
      readonly measure: 'BinaryPreference';
      readonly options: BinaryPreferenceOptions;
    }
  | {
      readonly measure: 'InferredAveragePrecision';
      readonly options: InferredAveragePrecisionOptions;
    }
  | {
      readonly measure: 'RankedPrecision';
      readonly options: RankedPrecisionOptions;
    }
  | { readonly measure: 'RankedRecall'; readonly options: RankedRecallOptions }
  | { readonly measure: 'Unjudged'; readonly options: UnjudgedOptions }
);
const { cases }: { readonly cases: readonly Case[] } = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/ir-measures/expected.json'),
    'utf8',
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
