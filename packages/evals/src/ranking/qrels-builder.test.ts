import assert from 'node:assert/strict';

import { test } from '@testrig/parameterized';

import { QrelsBuilder, RefusedDataError, Row } from './index.ts';

void test.each(
  [
    { type: 'a number', score: 2, grade: 2 },
    { type: 'a number below 0', score: -1, grade: -1 },
    { type: 'the string of a number', score: '1', grade: 1 },
    { type: 'a bigint', score: 3n, grade: 3 },
    {
      type: 'the bigint 2^53 - 1',
      score: 2n ** 53n - 1n,
      grade: 9007199254740991,
    },
  ],
  ({ type, score, grade }) =>
    test(`qrelsBuilder.add reads a grade that is ${type}`, () => {
      const builder = new QrelsBuilder();

      builder.add(
        new Row('qrels.parquet: row 1', {
          'query-id': 'q1',
          'corpus-id': 'd1',
          score,
        }),
      );

      assert.deepEqual(
        builder.build().case('q1').expected,
        new Map([['d1', grade]]),
      );
    }),
);

test('qrelsBuilder.build gives the grades of every row, a number id as its string, and ignores the other fields', () => {
  const builder = new QrelsBuilder();

  builder.add(
    new Row('qrels.parquet: row 1', {
      'query-id': 'q1',
      'corpus-id': 'd1',
      score: 2,
    }),
  );
  builder.add(
    new Row('qrels.parquet: row 2', {
      'query-id': 7,
      'corpus-id': 31n,
      score: 1,
      by: 'ada',
    }),
  );
  builder.add(
    new Row('qrels.parquet: row 3', {
      'query-id': 'q1',
      'corpus-id': 'd2',
      score: 0,
    }),
  );

  const qrels = builder.build();
  assert.deepEqual(
    [...qrels.queries].map((query) => [query, qrels.case(query).expected]),
    [
      [
        'q1',
        new Map([
          ['d1', 2],
          ['d2', 0],
        ]),
      ],
      ['7', new Map([['31', 1]])],
    ],
  );
});

test('qrelsBuilder.add reads the columns that the caller names, and keeps the default of each one it leaves out', () => {
  const builder = new QrelsBuilder({ document: 'ref', grade: 'grade' });

  builder.add(
    new Row('qrels.parquet: row 1', { 'query-id': 'q1', ref: 'd1', grade: 2 }),
  );

  assert.deepEqual(builder.build().case('q1').expected, new Map([['d1', 2]]));
});

void test.each(
  [
    {
      keys: { document: 'query-id' },
      key: 'query-id',
      roles: 'query and document',
    },
    {
      keys: { grade: 'corpus-id' },
      key: 'corpus-id',
      roles: 'document and grade',
    },
    { keys: { query: 'id', grade: 'id' }, key: 'id', roles: 'query and grade' },
  ],
  ({ keys, key, roles }) =>
    test(`new QrelsBuilder refuses one key for ${roles} with a RangeError`, () => {
      assert.throws(
        () => new QrelsBuilder(keys),
        new RangeError(
          `The rows of qrels take one key for each role, and "${key}" is the key of both ${roles}`,
        ),
      );
    }),
);

void test.each(
  [
    { keys: { query: '' }, role: 'query' },
    { keys: { document: '' }, role: 'document' },
    { keys: { grade: '' }, role: 'grade' },
  ],
  ({ keys, role }) =>
    test(`new QrelsBuilder refuses an empty ${role} key with a RangeError`, () => {
      assert.throws(
        () => new QrelsBuilder(keys),
        new RangeError(
          `The ${role} key of the rows of qrels is a non-empty string, not ""`,
        ),
      );
    }),
);

// The types refuse an undefined key under exactOptionalPropertyTypes, so
// Reflect.construct passes it, as a host without that option does.
void test.each(['query', 'document', 'grade'], (role) =>
  test(`new QrelsBuilder refuses an undefined ${role} key with a RangeError, not its default`, () => {
    assert.throws(
      (): unknown => Reflect.construct(QrelsBuilder, [{ [role]: undefined }]),
      new RangeError(
        `The ${role} key of the rows of qrels is a non-empty string, not undefined`,
      ),
    );
  }),
);

test('new QrelsBuilder takes only the query, the document and the grade of its argument as keys, not an empty title', () => {
  const columns = { query: 'q', document: 'd', grade: 'g', title: '' };

  const builder = new QrelsBuilder(columns);

  builder.add(new Row('qrels.parquet: row 1', { q: 'q1', d: 'd1', g: 2 }));
  assert.deepEqual(builder.build().case('q1').expected, new Map([['d1', 2]]));
});

void test.each(
  [
    {
      refusal: 'a grade of 1.5',
      fields: { 'query-id': 'q1', 'corpus-id': 'd2', score: 1.5 },
      message:
        'qrels.parquet: row 2: the grade of "d2" is a whole number from -9007199254740991 to 9007199254740991, not 1.5',
    },
    {
      refusal: 'a grade that is the string of no whole number',
      fields: { 'query-id': 'q1', 'corpus-id': 'd2', score: 'high' },
      message:
        'qrels.parquet: row 2: the grade of "d2" is a whole number from -9007199254740991 to 9007199254740991, not "high"',
    },
    {
      refusal: 'the grade 2^53',
      fields: { 'query-id': 'q1', 'corpus-id': 'd2', score: 2 ** 53 },
      message:
        'qrels.parquet: row 2: the grade of "d2" is a whole number from -9007199254740991 to 9007199254740991, not 9007199254740992',
    },
    {
      refusal: 'the grade bigint 2^53 + 1, which no double holds',
      fields: { 'query-id': 'q1', 'corpus-id': 'd2', score: 2n ** 53n + 1n },
      message:
        'qrels.parquet: row 2: the grade of "d2" is a whole number from -9007199254740991 to 9007199254740991, not 9007199254740993',
    },
    {
      refusal: 'a grade string of 309 digits, which no double holds',
      fields: { 'query-id': 'q1', 'corpus-id': 'd2', score: '9'.repeat(309) },
      message: `qrels.parquet: row 2: the grade of "d2" is a whole number from -9007199254740991 to 9007199254740991, not "${'9'.repeat(309)}"`,
    },
    {
      refusal: 'a grade bigint of 309 digits, which no double holds',
      fields: {
        'query-id': 'q1',
        'corpus-id': 'd2',
        score: BigInt('9'.repeat(309)),
      },
      message: `qrels.parquet: row 2: the grade of "d2" is a whole number from -9007199254740991 to 9007199254740991, not ${'9'.repeat(309)}`,
    },
    {
      refusal: 'a grade that is a boolean',
      fields: { 'query-id': 'q1', 'corpus-id': 'd2', score: true },
      message:
        'qrels.parquet: row 2: score is a whole number from -9007199254740991 to 9007199254740991 or its string, not true',
    },
    {
      refusal: 'a row with no grade',
      fields: { 'query-id': 'q1', 'corpus-id': 'd2' },
      message:
        'qrels.parquet: row 2: score is a whole number from -9007199254740991 to 9007199254740991 or its string, not undefined',
    },
    {
      refusal: 'a row with no query id',
      fields: { 'corpus-id': 'd2', score: 1 },
      message:
        'qrels.parquet: row 2: query-id is a string or a number, not undefined',
    },
    {
      refusal: 'a row with no document id',
      fields: { 'query-id': 'q1', score: 1 },
      message:
        'qrels.parquet: row 2: corpus-id is a string or a number, not undefined',
    },
    {
      refusal: 'an empty query id',
      fields: { 'query-id': '', 'corpus-id': 'd2', score: 1 },
      message:
        'qrels.parquet: row 2: query-id is a non-empty string or a number, not ""',
    },
    {
      refusal: 'an empty document id',
      fields: { 'query-id': 'q1', 'corpus-id': '', score: 1 },
      message:
        'qrels.parquet: row 2: corpus-id is a non-empty string or a number, not ""',
    },
    {
      refusal: 'a grade that is null',
      fields: { 'query-id': 'q1', 'corpus-id': 'd2', score: null },
      message:
        'qrels.parquet: row 2: score is a whole number from -9007199254740991 to 9007199254740991 or its string, not null',
    },
    {
      refusal: 'a grade that is a list of one number',
      fields: { 'query-id': 'q1', 'corpus-id': 'd2', score: [1] },
      message:
        'qrels.parquet: row 2: score is a whole number from -9007199254740991 to 9007199254740991 or its string, not [1]',
    },
    {
      refusal: 'a grade that only the prototype has',
      fields: { __proto__: { score: 1 }, 'query-id': 'q1', 'corpus-id': 'd2' },
      message:
        'qrels.parquet: row 2: score is a whole number from -9007199254740991 to 9007199254740991 or its string, not undefined',
    },
    {
      refusal: 'a query id that only the prototype has',
      fields: { __proto__: { 'query-id': 'q1' }, 'corpus-id': 'd2', score: 1 },
      message:
        'qrels.parquet: row 2: query-id is a string or a number, not undefined',
    },
    {
      refusal: 'a document id that only the prototype has',
      fields: { __proto__: { 'corpus-id': 'd2' }, 'query-id': 'q1', score: 1 },
      message:
        'qrels.parquet: row 2: corpus-id is a string or a number, not undefined',
    },
    {
      refusal: 'a pair graded twice',
      fields: { 'query-id': 'q1', 'corpus-id': 'd1', score: 0 },
      message:
        'qrels.parquet: row 2: the document "d1" of the query "q1" is graded a second time',
    },
  ],
  ({ refusal, fields, message }) =>
    test(`qrelsBuilder.add refuses ${refusal} with a RefusedDataError that names the row`, () => {
      const builder = new QrelsBuilder();
      builder.add(
        new Row('qrels.parquet: row 1', {
          'query-id': 'q1',
          'corpus-id': 'd1',
          score: 1,
        }),
      );

      assert.throws(
        () => builder.add(new Row('qrels.parquet: row 2', fields)),
        (error) =>
          error instanceof RefusedDataError && error.message === message,
      );
    }),
);

test('qrelsBuilder.build with no row at all is an EmptyQrelsError that names no file', () => {
  assert.throws(() => new QrelsBuilder().build(), {
    name: 'EmptyQrelsError',
    message: 'the qrels hold one query or more, not none',
  });
});
