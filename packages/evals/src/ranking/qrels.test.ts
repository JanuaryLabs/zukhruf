import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  BeirQrels,
  JsonQrels,
  Qrels,
  RefusedDataError,
  TrecQrels,
} from './index.ts';

const judged = (
  entries: Readonly<Record<string, Readonly<Record<string, number>>>>,
) =>
  new Map(
    Object.entries(entries).map(([query, documents]) => [
      query,
      new Map(Object.entries(documents)),
    ]),
  );

test('trecQrels.parse splits on any white space and CRLF, skips blank and # lines, drops the iteration and keeps a negative grade', () => {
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

  const qrels = new TrecQrels().parse(text);

  assert.deepEqual(JSON.parse(new JsonQrels().stringify(qrels)), {
    q1: { d1: 2, d2: 0, d3: -1 },
    q2: { d1: 3 },
  });
  assert.deepEqual([...qrels.queries], ['q1', 'q2']);
});

test('beirQrels.parse skips the first line whatever it holds, strips a CR and ignores the fields after the third', () => {
  const tsv =
    'any header at all\r\nq1\td1\t2\textra\r\nq1\td 2\t-1\r\nq2\td1\t0\r\n';

  const qrels = new BeirQrels().parse(tsv);

  assert.deepEqual(JSON.parse(new JsonQrels().stringify(qrels)), {
    q1: { d1: 2, 'd 2': -1 },
    q2: { d1: 0 },
  });
});

test('jsonQrels.parse reads ranx qrels JSON', () => {
  const qrels = new JsonQrels().parse(
    '{"q1": {"d1": 2, "d2": 0}, "q2": {"d1": -1}}',
  );

  assert.deepEqual(JSON.parse(new JsonQrels().stringify(qrels)), {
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

test('trecQrels.stringify, beirQrels.stringify and jsonQrels.stringify write each grade in the order of the qrels, and each ends with a newline', () => {
  const qrels = new Qrels(judged({ q1: { d1: 2, d2: -1 }, q2: { d3: 0 } }));

  assert.equal(
    new TrecQrels().stringify(qrels),
    'q1 0 d1 2\nq1 0 d2 -1\nq2 0 d3 0\n',
  );
  assert.equal(
    new BeirQrels().stringify(qrels),
    'query-id\tcorpus-id\tscore\nq1\td1\t2\nq1\td2\t-1\nq2\td3\t0\n',
  );
  assert.equal(
    new JsonQrels().stringify(qrels),
    '{\n  "q1": {\n    "d1": 2,\n    "d2": -1\n  },\n  "q2": {\n    "d3": 0\n  }\n}\n',
  );
});

void test.each(
  [
    {
      format: 'TREC',
      read: (qrels: Qrels) =>
        new TrecQrels().parse(new TrecQrels().stringify(qrels)),
    },
    {
      format: 'BEIR',
      read: (qrels: Qrels) =>
        new BeirQrels().parse(new BeirQrels().stringify(qrels)),
    },
    {
      format: 'JSON',
      read: (qrels: Qrels) =>
        new JsonQrels().parse(new JsonQrels().stringify(qrels)),
    },
  ],
  ({ format, read }) =>
    test(`Qrels written as ${format} read back to the same grades`, () => {
      const written = { q1: { d1: 2, café: 0, d3: -4 }, '10': { d1: 1 } };

      const qrels = read(new Qrels(judged(written)));

      assert.deepEqual(JSON.parse(new JsonQrels().stringify(qrels)), written);
    }),
);

void test.each(
  [
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 1.5\n'),
    },
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 1e2\n'),
    },
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 two\n'),
    },
    {
      reader: 'beirQrels.parse',
      read: () => new BeirQrels().parse('h\nq1\td1\t1.5\n'),
    },
    {
      reader: 'beirQrels.parse',
      read: () => new BeirQrels().parse('h\nq1\td1\t\n'),
    },
    {
      reader: 'jsonQrels.parse',
      read: () => new JsonQrels().parse('{"q1": {"d1": 1.5}}'),
    },
    {
      reader: 'jsonQrels.parse',
      read: () => new JsonQrels().parse('{"q1": {"d1": "1"}}'),
    },
    {
      reader: 'new Qrels',
      read: () => new Qrels(judged({ q1: { d1: 1.5 } })),
    },
  ],
  ({ reader, read }, index) =>
    test(`${reader} refuses a grade that is not a whole number with a RefusedDataError (${index})`, () => {
      assert.throws(
        read,
        (error: unknown) =>
          error instanceof RefusedDataError &&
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
    test(`jsonQrels.parse refuses ${name} with a RefusedDataError`, () => {
      assert.throws(() => new JsonQrels().parse(text), RefusedDataError);
    }),
);

test("jsonQrels.parse refuses text that is not JSON with a RefusedDataError that names the format and has JSON.parse's error as its cause", () => {
  assert.throws(
    () => new JsonQrels().parse('{"q1": {"d1": 1}'),
    (error: unknown) =>
      error instanceof RefusedDataError &&
      error.message.startsWith("ranx's qrels JSON is not JSON: ") &&
      error.cause instanceof SyntaxError,
  );
});

void test.each(
  [
    { name: '3 fields', text: 'q1 0 d1 2\nq1 0 d2\n', line: 2 },
    { name: '5 fields', text: 'q1 0 d1 2 # a note\n', line: 1 },
  ],
  ({ name, text, line }) =>
    test(`trecQrels.parse refuses a line of ${name} with a RefusedDataError that names it`, () => {
      assert.throws(
        () => new TrecQrels().parse(text),
        (error: unknown) =>
          error instanceof RefusedDataError &&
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
    test(`beirQrels.parse refuses ${name} with a RefusedDataError that names it, as BEIR's row[2] fails`, () => {
      assert.throws(
        () => new BeirQrels().parse(tsv),
        (error: unknown) =>
          error instanceof RefusedDataError &&
          error.message.startsWith(
            `Line ${line} of BEIR's qrels TSV has 3 fields`,
          ),
      );
    }),
);

test("beirQrels.parse refuses a field that starts with a double quote, which BEIR's csv.reader unquotes, with a RefusedDataError", () => {
  assert.throws(
    () => new BeirQrels().parse('h\nq1\t"d 1"\t1\n'),
    RefusedDataError,
  );
});

void test.each(
  [
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 1\nq1 0 d1 2\n'),
      line: 2,
    },
    {
      reader: 'beirQrels.parse',
      read: () => new BeirQrels().parse('h\nq1\td1\t1\nq1\td1\t1\n'),
      line: 3,
    },
  ],
  ({ reader, read, line }) =>
    test(`${reader} refuses a pair listed twice with a RefusedDataError that names its line`, () => {
      assert.throws(
        read,
        (error: unknown) =>
          error instanceof RefusedDataError &&
          error.message.startsWith(`Line ${line} `) &&
          error.message.endsWith(
            'grades the document "d1" of the query "q1" a second time',
          ),
      );
    }),
);

void test.each(
  [
    {
      name: 'trecQrels.parse of an empty file',
      read: () => new TrecQrels().parse(''),
    },
    {
      name: 'trecQrels.parse of blank and # lines only',
      read: () => new TrecQrels().parse('# none\n\n  \n'),
    },
    {
      name: 'beirQrels.parse of an empty file',
      read: () => new BeirQrels().parse(''),
    },
    {
      name: 'beirQrels.parse of a header only',
      read: () => new BeirQrels().parse('query-id\tcorpus-id\tscore\n'),
    },
    {
      name: 'jsonQrels.parse of an empty object',
      read: () => new JsonQrels().parse('{}'),
    },
    { name: 'new Qrels of no query', read: () => new Qrels(new Map()) },
  ],
  ({ name, read }) =>
    test(`${name} refuses qrels with no query with a RefusedDataError`, () => {
      assert.throws(read, RefusedDataError);
    }),
);

void test.each(
  [
    {
      name: 'jsonQrels.parse',
      read: () => new JsonQrels().parse('{"q1": {"d1": 1}, "q2": {}}'),
    },
    {
      name: 'new Qrels',
      read: () => new Qrels(judged({ q1: { d1: 1 }, q2: {} })),
    },
  ],
  ({ name, read }) =>
    test(`${name} refuses a query with no documents with a RefusedDataError that names it`, () => {
      assert.throws(
        read,
        (error: unknown) =>
          error instanceof RefusedDataError && error.message.includes('"q2"'),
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
    test(`trecQrels.stringify refuses an id with ${name} with a RangeError`, () => {
      const asDocument = new Qrels(judged({ q1: { [id]: 1 } }));
      const asQuery = new Qrels(judged({ [id]: { d1: 1 } }));

      assert.throws(() => new TrecQrels().stringify(asDocument), RangeError);
      assert.throws(() => new TrecQrels().stringify(asQuery), RangeError);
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
    test(`beirQrels.stringify refuses an id with ${name} with a RangeError`, () => {
      const asDocument = new Qrels(judged({ q1: { [id]: 1 } }));
      const asQuery = new Qrels(judged({ [id]: { d1: 1 } }));

      assert.throws(() => new BeirQrels().stringify(asDocument), RangeError);
      assert.throws(() => new BeirQrels().stringify(asQuery), RangeError);
    }),
);

test('beirQrels.stringify keeps an id with a space or a double quote inside, which BEIR reads as text', () => {
  const qrels = new Qrels(judged({ q1: { 'd 1': 1, 'd"2': 0 } }));

  assert.deepEqual(
    JSON.parse(
      new JsonQrels().stringify(
        new BeirQrels().parse(new BeirQrels().stringify(qrels)),
      ),
    ),
    {
      q1: { 'd 1': 1, 'd"2': 0 },
    },
  );
});
