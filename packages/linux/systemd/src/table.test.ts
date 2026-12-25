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

void test('gives each row of a table, also with a column that systemd added', () => {
  const rows = [GOOD, { ...GOOD, added: true }];

  assert.deepEqual(tableRows('systemctl', JSON.stringify(rows), COLUMNS), rows);
});

void test('gives no row for an empty list', () => {
  assert.deepEqual(tableRows('systemctl', '[]\n', COLUMNS), []);
});

void test.each(
  [
    {
      table: 'a text that is not JSON',
      stdout: 'hunter2',
      message: 'systemd-analyze gave text that is not JSON',
    },
    {
      table: 'an object in place of a list',
      stdout: '{"name":"hunter2"}',
      message: 'systemd-analyze gave JSON that is not a list of rows',
    },
    {
      table: 'a row that is a text',
      stdout: JSON.stringify([GOOD, 'hunter2']),
      message: 'systemd-analyze gave row 1, which is not an object',
    },
    {
      table: 'a row that is null',
      stdout: '[null]',
      message: 'systemd-analyze gave row 0, which is not an object',
    },
    {
      table: 'a row that is a list',
      stdout: '[["hunter2"]]',
      message: 'systemd-analyze gave row 0, which is not an object',
    },
    {
      table: 'a row with a column missing',
      stdout: JSON.stringify([GOOD, { name: 'hunter2', state: 'on' }]),
      message:
        'systemd-analyze gave row 1, which this package does not know: no column jobs',
    },
    {
      table: 'a value of a wrong type',
      stdout: JSON.stringify([{ ...GOOD, jobs: 'hunter2' }]),
      message:
        'systemd-analyze gave row 0, which this package does not know: an unknown value in the column jobs',
    },
    {
      table: 'a word that is not in the list, and a column missing',
      stdout: JSON.stringify([{ jobs: 1, state: 'hunter2' }]),
      message:
        'systemd-analyze gave row 0, which this package does not know: no column name, an unknown value in the column state',
    },
  ],
  ({ table, stdout, message }) =>
    test(`rejects ${table}, and the error holds nothing of the output`, () => {
      assert.throws(
        () => tableRows('systemd-analyze', stdout, COLUMNS),
        (error) => {
          assert.ok(Error.isError(error));
          assert.equal(error.message, message);
          assert.doesNotMatch(inspect(error, { showHidden: true }), /hunter2/);
          return true;
        },
      );
    }),
);
