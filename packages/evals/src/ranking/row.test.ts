import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { RefusedDataError, Row, isJudged, parseRow } from './index.ts';

void test.each(
  [
    {
      refusal: 'a line that is not JSON',
      line: '{"_id": ',
      message: String.raw`Line 3 of corpus.jsonl is not JSON: "{\"_id\": "`,
    },
    {
      refusal: 'a blank line',
      line: '',
      message: 'Line 3 of corpus.jsonl is not JSON: ""',
    },
    {
      refusal: 'an array',
      line: '["d1"]',
      message: 'Line 3 of corpus.jsonl is a JSON object, not ["d1"]',
    },
    {
      refusal: 'null',
      line: 'null',
      message: 'Line 3 of corpus.jsonl is a JSON object, not null',
    },
    {
      refusal: 'the number 5',
      line: '5',
      message: 'Line 3 of corpus.jsonl is a JSON object, not 5',
    },
    {
      refusal: 'the number 7',
      line: '7',
      message: 'Line 3 of corpus.jsonl is a JSON object, not 7',
    },
    {
      refusal: 'a string',
      line: '"d1"',
      message: 'Line 3 of corpus.jsonl is a JSON object, not "d1"',
    },
  ],
  ({ refusal, line, message }) =>
    test(`parseRow refuses ${refusal} with a RefusedDataError that names the line`, () => {
      assert.throws(
        () => parseRow('Line 3 of corpus.jsonl', line),
        (error) =>
          error instanceof RefusedDataError && error.message === message,
      );
    }),
);

test('parseRow gives the row of a line, with its place and its fields', () => {
  const row = parseRow('Line 1 of corpus.jsonl', '{"_id": "d1", "year": 1999}');

  assert.equal(row.where, 'Line 1 of corpus.jsonl');
  assert.deepEqual(row.fields, { _id: 'd1', year: 1999 });
});

void test.each(
  [
    { type: 'a string', value: 'd7', id: 'd7' },
    { type: 'a number', value: 7, id: '7' },
    { type: 'a bigint', value: 9007199254740993n, id: '9007199254740993' },
  ],
  ({ type, value, id }) =>
    test(`row.id gives ${type} as its string`, () => {
      assert.equal(new Row('Row 1', { _id: value }).id(['_id']), id);
    }),
);

test('row.id takes the first of the names that the row has', () => {
  const names = ['_id', 'id'];

  assert.equal(new Row('Row 1', { id: 'b', _id: 'a' }).id(names), 'a');
  assert.equal(new Row('Row 1', { id: 'b' }).id(names), 'b');
});

test('row.id refuses a value of another type and a row with none of the names, and names the row', () => {
  assert.throws(
    () => new Row('Row 1', { _id: true }).id(['_id', 'id']),
    new RefusedDataError('Row 1: _id or id is a string or a number, not true'),
  );
  assert.throws(
    () => new Row('Row 1', {}).id(['_id']),
    new RefusedDataError('Row 1: _id is a string or a number, not undefined'),
  );
});

test('row.id refuses an object with a RefusedDataError that shows it', () => {
  assert.throws(
    () => new Row('Row 1', { _id: { a: 1 } }).id(['_id']),
    new RefusedDataError('Row 1: _id is a string or a number, not {"a":1}'),
  );
});

test('row.field reads an own field, and not one that the prototype of an object has', () => {
  const inherited = parseRow('Line 1', '{}');
  const own = parseRow('Line 1', '{"constructor": "c", "__proto__": "p"}');

  assert.equal(inherited.field('constructor'), undefined);
  assert.equal(inherited.field('__proto__'), undefined);
  assert.equal(own.field('constructor'), 'c');
  assert.equal(own.field('__proto__'), 'p');
});

test('row.fieldError gives a RefusedDataError that names the row and the field, also for a bigint', () => {
  const error = new Row('Row 2', {}).fieldError('score', 'a string', 5n);

  assert.ok(error instanceof RefusedDataError);
  assert.equal(error.message, 'Row 2: score is a string, not "5"');
});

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
