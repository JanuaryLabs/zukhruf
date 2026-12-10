import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { Qrels } from './index.ts';

const judged = (
  entries: Readonly<Record<string, Readonly<Record<string, number>>>>,
) =>
  new Map(
    Object.entries(entries).map(([query, documents]) => [
      query,
      new Map(Object.entries(documents)),
    ]),
  );

test('Qrels.fromTrec splits on any white space and CRLF, skips blank and # lines, drops the iteration and keeps a negative grade', () => {
  const text = [
    String.fromCodePoint(0xfeff) + '# judged by hand',
    'q1 0 d1 2',
    'q1\t0\td2\t0\r',
    '',
    '   ',
    '  # an indented comment',
    'q1  Q0  d3  -1',
    'q2 7 d1 +3',
  ].join('\n');

  const qrels = Qrels.fromTrec(text);

  assert.deepEqual(JSON.parse(qrels.toJson()), {
    q1: { d1: 2, d2: 0, d3: -1 },
    q2: { d1: 3 },
  });
  assert.deepEqual([...qrels.queries], ['q1', 'q2']);
});

test('Qrels.fromBeir skips the first line whatever it holds, strips a CR and ignores the fields after the third', () => {
  const tsv =
    'any header at all\r\nq1\td1\t2\textra\r\nq1\td 2\t-1\r\nq2\td1\t0\r\n';

  const qrels = Qrels.fromBeir(tsv);

  assert.deepEqual(JSON.parse(qrels.toJson()), {
    q1: { d1: 2, 'd 2': -1 },
    q2: { d1: 0 },
  });
});

test('Qrels.fromJson reads ranx qrels JSON', () => {
  const qrels = Qrels.fromJson('{"q1": {"d1": 2, "d2": 0}, "q2": {"d1": -1}}');

  assert.deepEqual(JSON.parse(qrels.toJson()), {
    q1: { d1: 2, d2: 0 },
    q2: { d1: -1 },
  });
});

test('qrels.case gives the grades of the query with the weight 1', () => {
  const qrels = new Qrels(judged({ q1: { d1: 2 }, q2: { d2: 1 } }));

  const testCase = qrels.case('q2');

  assert.deepEqual(testCase.expected, new Map([['d2', 1]]));
  assert.equal(testCase.weight, 1);
});

test('qrels.toTrec, toBeir and toJson write each grade in the order of the qrels, and each ends with a newline', () => {
  const qrels = new Qrels(judged({ q1: { d1: 2, d2: -1 }, q2: { d3: 0 } }));

  assert.equal(qrels.toTrec(), 'q1 0 d1 2\nq1 0 d2 -1\nq2 0 d3 0\n');
  assert.equal(
    qrels.toBeir(),
    'query-id\tcorpus-id\tscore\nq1\td1\t2\nq1\td2\t-1\nq2\td3\t0\n',
  );
  assert.equal(
    qrels.toJson(),
    '{\n  "q1": {\n    "d1": 2,\n    "d2": -1\n  },\n  "q2": {\n    "d3": 0\n  }\n}\n',
  );
});

void test.each(
  [
    { format: 'TREC', read: (qrels: Qrels) => Qrels.fromTrec(qrels.toTrec()) },
    { format: 'BEIR', read: (qrels: Qrels) => Qrels.fromBeir(qrels.toBeir()) },
    { format: 'JSON', read: (qrels: Qrels) => Qrels.fromJson(qrels.toJson()) },
  ],
  ({ format, read }) =>
    test(`Qrels written as ${format} read back to the same grades`, () => {
      const written = { q1: { d1: 2, café: 0, d3: -4 }, '10': { d1: 1 } };

      const qrels = read(new Qrels(judged(written)));

      assert.deepEqual(JSON.parse(qrels.toJson()), written);
    }),
);

void test.each(
  [
    { reader: 'fromTrec', read: () => Qrels.fromTrec('q1 0 d1 1.5\n') },
    { reader: 'fromTrec', read: () => Qrels.fromTrec('q1 0 d1 1e2\n') },
    { reader: 'fromTrec', read: () => Qrels.fromTrec('q1 0 d1 two\n') },
    { reader: 'fromBeir', read: () => Qrels.fromBeir('h\nq1\td1\t1.5\n') },
    { reader: 'fromBeir', read: () => Qrels.fromBeir('h\nq1\td1\t\n') },
    { reader: 'fromJson', read: () => Qrels.fromJson('{"q1": {"d1": 1.5}}') },
    { reader: 'fromJson', read: () => Qrels.fromJson('{"q1": {"d1": "1"}}') },
    {
      reader: 'the constructor',
      read: () => new Qrels(judged({ q1: { d1: 1.5 } })),
    },
  ],
  ({ reader, read }, index) =>
    test(`Qrels ${reader} refuses a grade that is not a whole number with a TypeError (${index})`, () => {
      assert.throws(
        read,
        (error: unknown) =>
          error instanceof TypeError &&
          /the grade of "d1" is a whole number/i.test(error.message),
      );
    }),
);

void test.each(
  [
    { name: 'an array', text: '[]' },
    { name: 'null', text: 'null' },
    { name: 'a string', text: '"q1"' },
    { name: 'a query whose value is an array', text: '{"q1": ["d1"]}' },
    { name: 'a query whose value is null', text: '{"q1": null}' },
  ],
  ({ name, text }) =>
    test(`Qrels.fromJson refuses ${name} with a TypeError`, () => {
      assert.throws(() => Qrels.fromJson(text), TypeError);
    }),
);

test('Qrels.fromJson refuses text that is not JSON with the SyntaxError of JSON.parse', () => {
  assert.throws(() => Qrels.fromJson('{"q1": {"d1": 1}'), SyntaxError);
});

void test.each(
  [
    { name: '3 fields', text: 'q1 0 d1 2\nq1 0 d2\n', line: 2 },
    { name: '5 fields', text: 'q1 0 d1 2 # a note\n', line: 1 },
  ],
  ({ name, text, line }) =>
    test(`Qrels.fromTrec refuses a line of ${name} with a RangeError that names it`, () => {
      assert.throws(
        () => Qrels.fromTrec(text),
        (error: unknown) =>
          error instanceof RangeError &&
          error.message.startsWith(
            `Line ${line} of the TREC qrels has 4 fields`,
          ),
      );
    }),
);

void test.each(
  [
    { name: 'a blank line', tsv: 'h\nq1\td1\t1\n\nq2\td1\t1\n', line: 3 },
    { name: 'a row of 2 fields', tsv: 'h\nq1\td1\n', line: 2 },
  ],
  ({ name, tsv, line }) =>
    test(`Qrels.fromBeir refuses ${name} with a RangeError that names it, as BEIR's row[2] fails`, () => {
      assert.throws(
        () => Qrels.fromBeir(tsv),
        (error: unknown) =>
          error instanceof RangeError &&
          error.message.startsWith(
            `Line ${line} of BEIR's qrels TSV has 3 fields`,
          ),
      );
    }),
);

test("Qrels.fromBeir refuses a field that starts with a double quote, which BEIR's csv.reader unquotes, with a RangeError", () => {
  assert.throws(() => Qrels.fromBeir('h\nq1\t"d 1"\t1\n'), RangeError);
});

void test.each(
  [
    {
      reader: 'fromTrec',
      read: () => Qrels.fromTrec('q1 0 d1 1\nq1 0 d1 2\n'),
      line: 2,
    },
    {
      reader: 'fromBeir',
      read: () => Qrels.fromBeir('h\nq1\td1\t1\nq1\td1\t1\n'),
      line: 3,
    },
  ],
  ({ reader, read, line }) =>
    test(`Qrels.${reader} refuses a pair listed twice with a RangeError that names its line`, () => {
      assert.throws(
        read,
        (error: unknown) =>
          error instanceof RangeError &&
          error.message.startsWith(`Line ${line} `) &&
          error.message.endsWith(
            'grades the document "d1" of the query "q1" a second time',
          ),
      );
    }),
);

void test.each(
  [
    { name: 'fromTrec of an empty file', read: () => Qrels.fromTrec('') },
    {
      name: 'fromTrec of blank and # lines only',
      read: () => Qrels.fromTrec('# none\n\n  \n'),
    },
    { name: 'fromBeir of an empty file', read: () => Qrels.fromBeir('') },
    {
      name: 'fromBeir of a header only',
      read: () => Qrels.fromBeir('query-id\tcorpus-id\tscore\n'),
    },
    { name: 'fromJson of an empty object', read: () => Qrels.fromJson('{}') },
    { name: 'the constructor of no query', read: () => new Qrels(new Map()) },
  ],
  ({ name, read }) =>
    test(`Qrels ${name} refuses qrels with no query with a RangeError`, () => {
      assert.throws(read, RangeError);
    }),
);

void test.each(
  [
    {
      name: 'fromJson',
      read: () => Qrels.fromJson('{"q1": {"d1": 1}, "q2": {}}'),
    },
    {
      name: 'the constructor',
      read: () => new Qrels(judged({ q1: { d1: 1 }, q2: {} })),
    },
  ],
  ({ name, read }) =>
    test(`Qrels ${name} refuses a query with no documents with a RangeError that names it`, () => {
      assert.throws(
        read,
        (error: unknown) =>
          error instanceof RangeError && error.message.includes('"q2"'),
      );
    }),
);

test('qrels.case refuses a query that the qrels lack with a RangeError', () => {
  const qrels = new Qrels(judged({ q1: { d1: 1 } }));

  assert.throws(() => qrels.case('q2'), RangeError);
});

void test.each(
  [
    { name: 'a space', id: 'd 1' },
    { name: 'a tab', id: 'd\t1' },
    {
      name: 'a no-break space, which Python splits on',
      id: `d${String.fromCodePoint(0xa0)}1`,
    },
    {
      name: 'U+001F, which Python splits on',
      id: `d${String.fromCodePoint(0x1f)}1`,
    },
    {
      name: 'U+0085, which Python splits on',
      id: `d${String.fromCodePoint(0x85)}1`,
    },
    { name: 'no character', id: '' },
  ],
  ({ name, id }) =>
    test(`qrels.toTrec refuses an id with ${name} with a RangeError`, () => {
      const asDocument = new Qrels(judged({ q1: { [id]: 1 } }));
      const asQuery = new Qrels(judged({ [id]: { d1: 1 } }));

      assert.throws(() => asDocument.toTrec(), RangeError);
      assert.throws(() => asQuery.toTrec(), RangeError);
    }),
);

void test.each(
  [
    { name: 'a tab', id: 'd\t1' },
    { name: 'a line feed', id: 'd\n1' },
    { name: 'a carriage return', id: 'd\r1' },
    { name: 'a double quote at its start', id: '"d1' },
  ],
  ({ name, id }) =>
    test(`qrels.toBeir refuses an id with ${name} with a RangeError`, () => {
      const asDocument = new Qrels(judged({ q1: { [id]: 1 } }));
      const asQuery = new Qrels(judged({ [id]: { d1: 1 } }));

      assert.throws(() => asDocument.toBeir(), RangeError);
      assert.throws(() => asQuery.toBeir(), RangeError);
    }),
);

test('qrels.toBeir keeps an id with a space or a double quote inside, which BEIR reads as text', () => {
  const qrels = new Qrels(judged({ q1: { 'd 1': 1, 'd"2': 0 } }));

  assert.deepEqual(JSON.parse(Qrels.fromBeir(qrels.toBeir()).toJson()), {
    q1: { 'd 1': 1, 'd"2': 0 },
  });
});
