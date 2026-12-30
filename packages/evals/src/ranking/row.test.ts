import assert from 'node:assert/strict';

import { test } from '@testrig/parameterized';

import {
  RefusedDataError,
  RefusedValueError,
  Row,
  isJudged,
  parseRow,
} from './index.ts';

void test.each(
  [
    {
      refusal: 'a line that is not JSON',
      line: '{"_id": ',
      message: String.raw`corpus.jsonl: line 3: not JSON: "{\"_id\": "`,
    },
    {
      refusal: 'a blank line',
      line: '',
      message: 'corpus.jsonl: line 3: not JSON: ""',
    },
    {
      refusal: 'an array',
      line: '["d1"]',
      message: 'corpus.jsonl: line 3: a line is a JSON object, not ["d1"]',
    },
    {
      refusal: 'null',
      line: 'null',
      message: 'corpus.jsonl: line 3: a line is a JSON object, not null',
    },
    {
      refusal: 'the number 5',
      line: '5',
      message: 'corpus.jsonl: line 3: a line is a JSON object, not 5',
    },
    {
      refusal: 'the number 7',
      line: '7',
      message: 'corpus.jsonl: line 3: a line is a JSON object, not 7',
    },
    {
      refusal: 'a string',
      line: '"d1"',
      message: 'corpus.jsonl: line 3: a line is a JSON object, not "d1"',
    },
  ],
  ({ refusal, line, message }) =>
    test(`parseRow refuses ${refusal} with a RefusedDataError that names the line`, () => {
      assert.throws(
        () => parseRow('corpus.jsonl: line 3', line),
        (error) =>
          error instanceof RefusedDataError && error.message === message,
      );
    }),
);

test('parseRow gives the row of a line, with its place and its fields', () => {
  const row = parseRow('corpus.jsonl: line 1', '{"_id": "d1", "year": 1999}');

  assert.equal(row.where, 'corpus.jsonl: line 1');
  assert.deepEqual(row.fields, { _id: 'd1', year: 1999 });
});

void test.each(
  [
    { type: 'a string', value: 'd7', id: 'd7' },
    { type: 'a number', value: 7, id: '7' },
    { type: 'a bigint', value: 9007199254740993n, id: '9007199254740993' },
    { type: 'the number 0', value: 0, id: '0' },
    { type: 'the bigint 0', value: 0n, id: '0' },
    { type: 'a string of one space', value: ' ', id: ' ' },
  ],
  ({ type, value, id }) =>
    test(`row.id gives ${type} as its string`, () => {
      assert.equal(
        new Row('corpus.parquet: row 1', { _id: value }).id(['_id']),
        id,
      );
    }),
);

test('row.id takes the first of the names that the row has', () => {
  const names = ['_id', 'id'];

  assert.equal(
    new Row('corpus.parquet: row 1', { id: 'b', _id: 'a' }).id(names),
    'a',
  );
  assert.equal(new Row('corpus.parquet: row 1', { id: 'b' }).id(names), 'b');
});

test('row.id refuses a value of another type and a row with none of the names, and names the row', () => {
  assert.throws(
    () => new Row('corpus.parquet: row 1', { _id: true }).id(['_id', 'id']),
    {
      name: 'RefusedValueError',
      message:
        'corpus.parquet: row 1: _id or id is a string or a number, not true',
    },
  );
  assert.throws(() => new Row('corpus.parquet: row 1', {}).id(['_id']), {
    name: 'RefusedValueError',
    message:
      'corpus.parquet: row 1: _id is a string or a number, not undefined',
  });
});

void test.each(
  [
    { fields: { _id: '' }, name: '_id' },
    { fields: { id: '' }, name: 'id' },
    { fields: { _id: '', id: 'd1' }, name: '_id' },
  ],
  ({ fields, name }) =>
    test(`row.id refuses the empty string of ${JSON.stringify(fields)} with a RefusedValueError that names the row and the field`, () => {
      assert.throws(
        () => new Row('corpus.parquet: row 1', fields).id(['_id', 'id']),
        {
          name: 'RefusedValueError',
          message: `corpus.parquet: row 1: ${name} is a non-empty string or a number, not ""`,
        },
      );
    }),
);

test('row.id refuses an object with a RefusedValueError that shows it', () => {
  assert.throws(
    () => new Row('corpus.parquet: row 1', { _id: { a: 1 } }).id(['_id']),
    {
      name: 'RefusedValueError',
      message:
        'corpus.parquet: row 1: _id is a string or a number, not {"a":1}',
    },
  );
});

test('row.field reads an own field, and not one that the prototype of an object has', () => {
  const inherited = parseRow('line 1', '{}');
  const own = parseRow('line 1', '{"constructor": "c", "__proto__": "p"}');

  assert.equal(inherited.field('constructor'), undefined);
  assert.equal(inherited.field('__proto__'), undefined);
  assert.equal(own.field('constructor'), 'c');
  assert.equal(own.field('__proto__'), 'p');
});

void test.each(
  [
    { type: 'a bigint as its digits', value: 7n, shown: '7' },
    {
      type: 'a bigint beyond the safe integers as all its digits',
      value: 9007199254740993n,
      shown: '9007199254740993',
    },
    { type: 'a string of digits in quotes', value: '7', shown: '"7"' },
    { type: 'NaN, which JSON has not', value: Number.NaN, shown: 'NaN' },
    {
      type: 'an array of a bigint and a string',
      value: [7n, '7'],
      shown: '[7,"7"]',
    },
    {
      type: 'an object with a nested bigint and a string',
      value: { a: { b: -7n }, c: '7' },
      shown: '{"a":{"b":-7},"c":"7"}',
    },
  ],
  ({ type, value, shown }) =>
    test(`row.fieldError gives a RefusedValueError that names the row and the field, and shows ${type}`, () => {
      const row = new Row('corpus.parquet: row 2', {});

      const error = row.fieldError('score', 'true or false', value);

      assert.ok(error instanceof RefusedValueError);
      assert.equal(
        error.message,
        `corpus.parquet: row 2: score is true or false, not ${shown}`,
      );
    }),
);

void test.each(
  [
    { grade: -1, judged: false },
    { grade: 0, judged: true },
    { grade: 1, judged: true },
    { grade: undefined, judged: false },
  ],
  ({ grade, judged }) =>
    test(`isJudged is ${String(judged)} for the grade ${String(grade)}`, () => {
      assert.equal(isJudged(grade), judged);
    }),
);
