import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import fixture from '../fixtures/add-reduceat/expected.json' with { type: 'json' };
import { addReduceat } from '../index.ts';

// fixtures/add-reduceat/expected.json holds numpy.add.reduceat of NumPy 2.5.4
// for each array at its starts; add-reduceat/generate.py makes it. Segments
// from 1 to more than 128 values reach each branch of numpy's pairwise sum,
// and 5 of them sum to other bits from left to right.
void test.each(fixture.cases, ({ values, starts, sums }, index) =>
  test(`addReduceat of array ${index} at the starts ${JSON.stringify(starts)} gives numpy.add.reduceat, to the last bit`, () => {
    assert.deepEqual(addReduceat(values, starts), sums);
  }),
);
