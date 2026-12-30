import assert from 'node:assert/strict';

import { test } from '@testrig/parameterized';

import {
  BeirQrels,
  JsonLinesQrels,
  JsonQrels,
  Qrels,
  QrelsCase,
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
    { name: '0', grade: 0, answer: 0 },
    { name: '-0', grade: -0, answer: 0 },
    { name: '1', grade: 1, answer: 1 },
    { name: '-1', grade: -1, answer: -1 },
    { name: '2^31', grade: 2 ** 31, answer: 2147483648 },
    { name: '2^53 - 1', grade: 2 ** 53 - 1, answer: 9007199254740991 },
    { name: '-(2^53 - 1)', grade: -(2 ** 53 - 1), answer: -9007199254740991 },
    {
      name: '2^53',
      grade: 2 ** 53,
      answer:
        'the grade of "d1" for the query "q1" is a whole number from -9007199254740991 to 9007199254740991, not 9007199254740992',
    },
    {
      name: '2^53 + 2',
      grade: 2 ** 53 + 2,
      answer:
        'the grade of "d1" for the query "q1" is a whole number from -9007199254740991 to 9007199254740991, not 9007199254740994',
    },
    {
      name: '1e21',
      grade: 1e21,
      answer:
        'the grade of "d1" for the query "q1" is a whole number from -9007199254740991 to 9007199254740991, not 1e+21',
    },
    {
      name: '1e308',
      grade: 1e308,
      answer:
        'the grade of "d1" for the query "q1" is a whole number from -9007199254740991 to 9007199254740991, not 1e+308',
    },
  ],
  ({ name, grade, answer }) =>
    test(`Qrels with the grade ${name} get one answer from the round trip of each of the four formats`, () => {
      const formats = [
        new JsonQrels(),
        new JsonLinesQrels(),
        new BeirQrels(),
        new TrecQrels(),
      ];

      const answers = formats.map((format) => {
        try {
          const text = format.stringify(
            new Qrels(judged({ q1: { d1: grade } })),
          );
          return format.parse(text).case('q1').expected.get('d1');
        } catch (error) {
          if (error instanceof RefusedDataError) return error.message;
          throw error;
        }
      });

      assert.deepEqual(answers, [answer, answer, answer, answer]);
    }),
);

void test.each(
  [
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 1.5\n'),
      message:
        'line 1: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not "1.5"',
    },
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 1e2\n'),
      message:
        'line 1: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not "1e2"',
    },
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 0x10\n'),
      message:
        'line 1: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not "0x10"',
    },
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 1e+21\n'),
      message:
        'line 1: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not "1e+21"',
    },
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 9007199254740993\n'),
      message:
        'line 1: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not "9007199254740993"',
    },
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 -9007199254740993\n'),
      message:
        'line 1: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not "-9007199254740993"',
    },
    {
      reader: 'trecQrels.parse',
      read: () => new TrecQrels().parse('q1 0 d1 two\n'),
      message:
        'line 1: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not "two"',
    },
    {
      reader: 'beirQrels.parse',
      read: () => new BeirQrels().parse('h\nq1\td1\t1.5\n'),
      message:
        'line 2: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not "1.5"',
    },
    {
      reader: 'beirQrels.parse',
      read: () => new BeirQrels().parse('h\nq1\td1\t\n'),
      message:
        'line 2: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not ""',
    },
    {
      reader: 'beirQrels.parse',
      read: () => new BeirQrels().parse('h\nq1\td1\t9007199254740993\n'),
      message:
        'line 2: the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not "9007199254740993"',
    },
    {
      reader: 'jsonQrels.parse',
      read: () => new JsonQrels().parse('{"q1": {"d1": 1e21}}'),
      message:
        'the grade of "d1" for the query "q1" is a whole number from -9007199254740991 to 9007199254740991, not 1e+21',
    },
    {
      reader: 'jsonQrels.parse',
      read: () => new JsonQrels().parse('{"q1": {"d1": 1.5}}'),
      message:
        'the grade of "d1" for the query "q1" is a whole number from -9007199254740991 to 9007199254740991, not 1.5',
    },
    {
      reader: 'jsonQrels.parse',
      read: () => new JsonQrels().parse('{"q1": {"d1": "1"}}'),
      message:
        'the grade of "d1" for the query "q1" is a whole number from -9007199254740991 to 9007199254740991, not "1"',
    },
    {
      reader: 'jsonQrels.parse',
      read: () => new JsonQrels().parse('{"q1": {"d1": null}}'),
      message:
        'the grade of "d1" for the query "q1" is a whole number from -9007199254740991 to 9007199254740991, not null',
    },
    {
      reader: 'jsonQrels.parse',
      read: () =>
        new JsonQrels().parse('{"q1": {"d1": 1}, "q2": {"d1": 1e400}}'),
      message:
        'the grade of "d1" for the query "q2" is a whole number from -9007199254740991 to 9007199254740991, not Infinity',
    },
    {
      reader: 'new Qrels',
      read: () => new Qrels(judged({ q1: { d1: 1 }, q2: { d1: 1.5 } })),
      message:
        'the grade of "d1" for the query "q2" is a whole number from -9007199254740991 to 9007199254740991, not 1.5',
    },
  ],
  ({ reader, read, message }, index) =>
    test(`${reader} refuses a value that is no grade with a RefusedValueError (${index})`, () => {
      assert.throws(read, { name: 'RefusedValueError', message });
    }),
);

void test.each(
  [
    {
      name: 'an array',
      text: '[]',
      message: 'the qrels are an object of queries, not []',
    },
    {
      name: 'null',
      text: 'null',
      message: 'the qrels are an object of queries, not null',
    },
    {
      name: 'a string',
      text: '"q1"',
      message: 'the qrels are an object of queries, not "q1"',
    },
    {
      name: 'a query whose value is an array',
      text: '{"q1": ["d1"]}',
      message:
        'the judgments of the query "q1" are an object of documents, not ["d1"]',
    },
    {
      name: 'a query whose value is an array of a whole number',
      text: '{"q1": [1]}',
      message:
        'the judgments of the query "q1" are an object of documents, not [1]',
    },
    {
      name: 'a query whose value is null',
      text: '{"q1": null}',
      message:
        'the judgments of the query "q1" are an object of documents, not null',
    },
  ],
  ({ name, text, message }) =>
    test(`jsonQrels.parse refuses ${name} with a RefusedValueError`, () => {
      assert.throws(() => new JsonQrels().parse(text), {
        name: 'RefusedValueError',
        message,
      });
    }),
);

// JSON.parse gives `any`, so a host can pass its grades of another type.
const parsed: (text: string, reviver?: () => bigint) => number = JSON.parse;

void test.each(
  [
    { name: 'a string', grade: parsed('"1"'), shown: '"1"' },
    { name: 'an empty array', grade: parsed('[]'), shown: '[]' },
    {
      name: 'an object with a toString that is no function',
      grade: parsed('{"toString":1}'),
      shown: '{"toString":1}',
    },
    {
      name: 'arrays nested deeper than the stack',
      grade: parsed('['.repeat(100_000) + ']'.repeat(100_000)),
      shown: '[ [ [ [Array] ] ] ]',
    },
    { name: 'null', grade: parsed('null'), shown: 'null' },
    { name: 'a fraction', grade: 1.5, shown: '1.5' },
    { name: 'NaN', grade: Number.NaN, shown: 'NaN' },
    { name: 'Infinity', grade: Infinity, shown: 'Infinity' },
    { name: 'a bigint', grade: parsed('7', () => 7n), shown: '7' },
    { name: '2^53', grade: 2 ** 53, shown: '9007199254740992' },
    { name: '-(2^53)', grade: -(2 ** 53), shown: '-9007199254740992' },
    { name: '1e21', grade: 1e21, shown: '1e+21' },
  ],
  ({ name, grade, shown }) =>
    test(`new Qrels and new QrelsCase refuse the grade ${name} with a RefusedValueError that shows it`, () => {
      const expected = new Map([['d1', grade]]);

      assert.throws(() => new Qrels(new Map([['q1', expected]])), {
        name: 'RefusedValueError',
        message: `the grade of "d1" for the query "q1" is a whole number from -9007199254740991 to 9007199254740991, not ${shown}`,
      });
      assert.throws(() => new QrelsCase({ expected, weight: 1 }), {
        name: 'RefusedValueError',
        message: `the grade of "d1" is a whole number from -9007199254740991 to 9007199254740991, not ${shown}`,
      });
    }),
);

test("jsonQrels.parse refuses text that is not JSON with a RefusedDataError that has JSON.parse's error as its cause", () => {
  assert.throws(
    () => new JsonQrels().parse('{"q1": {"d1": 1}'),
    (error: unknown) =>
      error instanceof RefusedDataError &&
      error.message.startsWith('not JSON: ') &&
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
            `line ${line}: a line of TREC qrels has 4 fields`,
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
            `line ${line}: a line of BEIR's qrels TSV has 3 fields`,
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
          error.message ===
            `line ${line}: the document "d1" of the query "q1" is graded a second time`,
      );
    }),
);

void test.each(
  [
    {
      name: 'trecQrels.parse of an empty file',
      read: () => new TrecQrels().parse(''),
      message: 'the qrels hold one query or more, not none',
    },
    {
      name: 'trecQrels.parse of blank and # lines only',
      read: () => new TrecQrels().parse('# none\n\n  \n'),
      message: 'the qrels hold one query or more, not none',
    },
    {
      name: 'beirQrels.parse of an empty file',
      read: () => new BeirQrels().parse(''),
      message: 'the qrels hold one query or more, not none',
    },
    {
      name: 'beirQrels.parse of a header only',
      read: () => new BeirQrels().parse('query-id\tcorpus-id\tscore\n'),
      message: 'the qrels hold one query or more, not none',
    },
    {
      name: 'jsonQrels.parse of an empty object',
      read: () => new JsonQrels().parse('{}'),
      message: 'the qrels hold one query or more, not none',
    },
    {
      name: 'new Qrels of no query',
      read: () => new Qrels(new Map()),
      message: 'the qrels hold one query or more, not none',
    },
  ],
  ({ name, read, message }) =>
    test(`${name} refuses qrels with no query with an EmptyQrelsError`, () => {
      assert.throws(read, { name: 'EmptyQrelsError', message });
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
