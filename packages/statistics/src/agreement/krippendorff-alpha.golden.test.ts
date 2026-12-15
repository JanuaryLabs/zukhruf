import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import fixture from '../fixtures/krippendorff-alpha/expected.json' with { type: 'json' };
import {
  type DistanceMetric,
  IntervalMetric,
  KrippendorffAlpha,
  NominalMetric,
  OrdinalMetric,
} from '../index.ts';

type Value = number | string;

// The interval level reads numbers, so it has no entry: its cases give
// numbers to IntervalMetric.
const metrics: Record<string, DistanceMetric<Value> | undefined> = {
  nominal: new NominalMetric(),
  ordinal: new OrdinalMetric(),
};

// fixtures/krippendorff-alpha/expected.json holds krippendorff 0.9.0
// alpha(reliability_data, value_domain=domain, level_of_measurement=level)
// for each case and level; krippendorff-alpha/generate.py makes it. null in
// the data is a missing value; null as the value is the case where
// krippendorff gives NaN or raises because no unit has two values.
void test.each(
  fixture.cases.flatMap(
    ({
      case: name,
      domain,
      data,
      expected,
    }: {
      case: string;
      domain: readonly Value[];
      data: readonly (readonly (Value | null)[])[];
      expected: Record<string, number | null>;
    }) =>
      Object.entries(expected)
        .filter(
          ([level]) => level !== 'interval' || typeof domain[0] === 'number',
        )
        .map(([level, alpha]) => ({
          name,
          domain,
          data: data.map((row) => row.map((value) => value ?? undefined)),
          level,
          alpha,
        })),
  ),
  ({ name, domain, data, level, alpha }) =>
    test(`KrippendorffAlpha gives alpha of krippendorff at the ${level} level for "${name}", to the last bit`, () => {
      const metric = metrics[level];
      const actual =
        metric === undefined
          ? new KrippendorffAlpha({
              domain: domain.map(Number),
              metric: new IntervalMetric(),
            }).of(
              data.map((row) =>
                row.map((value) =>
                  value === undefined ? undefined : Number(value),
                ),
              ),
            )
          : new KrippendorffAlpha({ domain, metric }).of(data);

      assert.equal(actual, alpha ?? undefined);
    }),
);
