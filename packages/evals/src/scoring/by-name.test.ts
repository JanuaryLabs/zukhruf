import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type Score, byName } from '../index.ts';

test('byName gives each measure of a list under its name, so a host reads the direction of a measure that it knows by name', () => {
  const recall: Score = { name: 'recall', higherIsBetter: true };
  const brier: Score = { name: 'brier', higherIsBetter: false };

  const named = byName([recall, brier]);

  assert.equal(named.get('brier'), brier);
  assert.equal(named.get('recall')?.higherIsBetter, true);
  assert.deepEqual([...named.keys()], ['recall', 'brier']);
});

test('byName refuses a list that names a measure twice with a RangeError that names it, so one measure never takes the place of another', () => {
  assert.throws(
    () =>
      byName([
        { name: 'recall', higherIsBetter: true },
        { name: 'brier', higherIsBetter: false },
        { name: 'recall', higherIsBetter: false },
      ]),
    {
      name: 'RangeError',
      message:
        'A list of measures names each measure once; named again: recall',
    },
  );
});
