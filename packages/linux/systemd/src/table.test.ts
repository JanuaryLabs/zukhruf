import assert from 'node:assert/strict';
import { inspect } from 'node:util';

import { test } from '@zukhruf/parameterized-test';

import { type Columns, isWord, tableRows } from './table.ts';

interface Row {
  readonly name: string;
  readonly jobs: number;
  readonly state: 'on' | 'off';
}

const COLUMNS: Columns<Row> = {
  name: (value) => typeof value === 'string',
  jobs: (value) => typeof value === 'number',
  state: (value) => isWord({ on: true, off: true }, value),
};

const GOOD = { name: 'a', jobs: 1, state: 'on' };

void test('rejects a value of a wrong type, and the error holds nothing of the output', () => {
  const stdout = JSON.stringify([{ ...GOOD, jobs: 'hunter2' }]);

  assert.throws(
    () => tableRows('systemd-analyze', stdout, COLUMNS),
    (error) => {
      assert.ok(Error.isError(error));
      assert.equal(
        error.message,
        'systemd-analyze gave row 0, which this package does not know: an unknown value in the column jobs',
      );
      assert.doesNotMatch(inspect(error, { showHidden: true }), /hunter2/);
      return true;
    },
  );
});
