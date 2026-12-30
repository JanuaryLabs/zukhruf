import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Heatmap, Line, Table } from '../index.ts';

test('a line refuses a series with another number of values than its steps', () => {
  assert.throws(
    () =>
      new Line({
        steps: ['eval-1', 'eval-2'],
        series: [
          { label: 'recall', values: [{ value: 0.9, ends: undefined }] },
        ],
        table: new Table(['run'], []),
      }),
    { name: 'RangeError', message: 'Series recall has 1 values for 2 steps' },
  );
});

test('a heatmap refuses values of another shape than its rows and columns', () => {
  assert.throws(
    () =>
      new Heatmap({
        rows: ['a', 'b'],
        columns: ['eval-1'],
        values: [[0.5]],
        table: new Table(['test'], []),
      }),
    {
      name: 'RangeError',
      message: 'A heatmap of 2 rows and 1 columns has values of another shape',
    },
  );
});
