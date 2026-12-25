import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import { selectionRule } from './rule.ts';

const ROUNDS = join(import.meta.dirname, '../rounds');

void test.each(readdirSync(ROUNDS), (round) =>
  test(`the fitter reads the stored selection rule of round ${round}`, () => {
    const stored: unknown = JSON.parse(
      readFileSync(join(ROUNDS, round, 'selection-rule.json'), 'utf8'),
    );

    const { error } = selectionRule.safeParse(stored);

    assert.equal(error, undefined);
  }),
);
