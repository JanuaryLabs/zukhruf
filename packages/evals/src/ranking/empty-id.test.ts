import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import {
  BeirQrels,
  JsonLinesQrels,
  JsonLinesRun,
  JsonQrels,
  Qrels,
  QrelsCase,
  type QrelsFormat,
  QrelsVarsCase,
  RankingComparer,
  RefusedDataError,
  Run,
  type RunFormat,
  RunScorecards,
  type RunScores,
  TrecQrels,
  TrecRun,
  compareRuns,
  decideRuns,
} from './index.ts';

type Ids = { readonly query: string; readonly document: string };

// The parts of ./ranking that a host builds from one query and one document.
class Parts {
  readonly ids: Ids;

  constructor(query: string, document: string) {
    this.ids = { query, document };
  }

  judged(): Map<string, Map<string, number>> {
    return new Map([[this.ids.query, new Map([[this.ids.document, 1]])]]);
  }

  qrels(): Qrels {
    return new Qrels(this.judged());
  }

  case(): QrelsCase {
    return new QrelsCase({
      expected: new Map([[this.ids.document, 1]]),
      weight: 1,
    });
  }

  run(): Run {
    return new Run(
      new Map([[this.ids.query, [{ id: this.ids.document, score: 1 }]]]),
      { name: 'r' },
    );
  }

  scores(): RunScores {
    return {
      run: 'r',
      scores: new Map([['MRR', new Map([[this.ids.query, 1]])]]),
    };
  }
}

const GOOD = new Parts('q1', 'd1');
const EMPTY_QUERY = new Parts('', 'd1');
const EMPTY_DOCUMENT = new Parts('q1', '');
const SPACES = new Parts(' ', ' ');
const ZEROS = new Parts('0', '0');

const KEPT = [
  { id: 'an id that is one space', parts: SPACES },
  { id: "the id '0'", parts: ZEROS },
];

const EMPTY_IN_QRELS = {
  query: 'a query id of the qrels is a non-empty string, not ""',
  document:
    'a document id of the query "q1" of the qrels is a non-empty string, not ""',
};
const EMPTY_IN_RUN = {
  query: 'A query id of the run is a non-empty string, not ""',
  document:
    'A document id of the query "q1" of the run is a non-empty string, not ""',
};

void test.each(
  [
    {
      name: 'new Qrels, a query id',
      build: () => EMPTY_QUERY.qrels(),
      refusal: new RefusedDataError(EMPTY_IN_QRELS.query),
    },
    {
      name: 'new Qrels, a document id',
      build: () => EMPTY_DOCUMENT.qrels(),
      refusal: new RefusedDataError(EMPTY_IN_QRELS.document),
    },
    {
      name: 'new QrelsCase, a document id',
      build: () => EMPTY_DOCUMENT.case(),
      refusal: new RefusedDataError(
        'a document id of the qrels is a non-empty string, not ""',
      ),
    },
    {
      name: 'qrelsVarsCase.from, a document id',
      build: () => new QrelsVarsCase().from({ expected: { '': 1 } }),
      refusal: new RefusedDataError(
        'a document id of the qrels is a non-empty string, not ""',
      ),
    },
    {
      name: 'new Run, a query id',
      build: () => EMPTY_QUERY.run(),
      refusal: new RangeError(EMPTY_IN_RUN.query),
    },
    {
      name: 'new Run, a document id',
      build: () => EMPTY_DOCUMENT.run(),
      refusal: new RangeError(EMPTY_IN_RUN.document),
    },
    {
      name: 'rankingComparer.compare, an id',
      build: () => new RankingComparer().compare(['d1', ''], GOOD.case()),
      refusal: new RangeError(
        'A document id of a ranked list is a non-empty string, not ""',
      ),
    },
    {
      name: 'new RunScorecards, a query id',
      build: () => new RunScorecards(EMPTY_QUERY.scores()),
      refusal: new RangeError(
        'A query id of the scores of r is a non-empty string, not ""',
      ),
    },
    {
      name: 'new RunScorecards, a query id of the second measure only',
      build: () =>
        new RunScorecards({
          run: 'r',
          scores: new Map([
            ['MRR', new Map([['q1', 1]])],
            ['MAP', new Map([['', 1]])],
          ]),
        }),
      refusal: new RangeError(
        'A query id of the scores of r is a non-empty string, not ""',
      ),
    },
    {
      name: 'new QrelsCase, a second document id',
      build: () =>
        new QrelsCase({
          expected: new Map([
            ['d1', 1],
            ['', 1],
          ]),
          weight: 1,
        }),
      refusal: new RefusedDataError(
        'a document id of the qrels is a non-empty string, not ""',
      ),
    },
  ],
  ({ name, build, refusal }) =>
    test(`${name} that is the empty string is refused`, () => {
      assert.throws(build, refusal);
    }),
);

// The documents of each query, with an empty id that is not the first entry.
const LATER: readonly {
  readonly place: string;
  readonly ids: Readonly<Record<string, readonly string[]>>;
  readonly which: string;
}[] = [
  {
    place: 'the second query id',
    ids: { q1: ['d1'], '': ['d1'] },
    which: 'query id',
  },
  {
    place: 'the second document id of a query',
    ids: { q1: ['d1', ''] },
    which: 'document id of the query "q1"',
  },
  {
    place: 'a document id of the second query',
    ids: { q1: ['d1'], q2: [''] },
    which: 'document id of the query "q2"',
  },
];

void test.each(
  LATER.flatMap(({ place, ids, which }) => {
    const judged = new Map(
      Object.entries(ids).map(([query, documents]) => [
        query,
        new Map(documents.map((document) => [document, 1])),
      ]),
    );
    const ranked = new Map(
      Object.entries(ids).map(([query, documents]) => [
        query,
        documents.map((id, at) => ({ id, score: 1 - at })),
      ]),
    );
    return [
      {
        name: 'new Qrels',
        place,
        build: () => new Qrels(judged),
        refusal: new RefusedDataError(
          `a ${which} of the qrels is a non-empty string, not ""`,
        ),
      },
      {
        name: 'new Run',
        place,
        build: () => new Run(ranked, { name: 'r' }),
        refusal: new RangeError(
          `A ${which} of the run is a non-empty string, not ""`,
        ),
      },
    ];
  }),
  ({ name, place, build, refusal }) =>
    test(`${name} refuses the empty string as ${place}`, () => {
      assert.throws(build, refusal);
    }),
);

const scoresWithEmptyQuery = (run: string): RunScores => ({
  run,
  scores: new Map([
    [
      'MRR',
      new Map([
        ['q1', 0.5],
        ['', 1],
      ]),
    ],
  ]),
});

void test.each(
  [
    {
      name: 'compareRuns',
      compare: () =>
        compareRuns(
          {
            comparison: 'c',
            evaluation: 'toy',
            design: {
              kind: 'many-to-one',
              baseline: 'a',
              changes: ['b'],
              primary: 'MRR',
              secondaries: [],
            },
            test: { resamples: 10, seed: 1 },
          },
          [scoresWithEmptyQuery('a'), scoresWithEmptyQuery('b')],
          [{ name: 'MRR', higherIsBetter: true }],
          { k: 10, unjudged: { a: 0, b: 0 } },
        ),
    },
    {
      name: 'decideRuns',
      compare: () =>
        decideRuns(
          {
            name: 'd',
            evaluation: 'toy',
            baseline: 'a',
            change: 'b',
            rule: { success: ['MRR'], guardrails: [], secondaries: [] },
            test: { resamples: 10, seed: 1 },
          },
          [scoresWithEmptyQuery('a'), scoresWithEmptyQuery('b')],
          [{ name: 'MRR', higherIsBetter: true }],
        ),
    },
  ],
  ({ name, compare }) =>
    test(`${name} refuses two runs whose compared measure holds an empty query id`, () => {
      assert.throws(
        compare,
        new RangeError(
          'A query id of the scores of a is a non-empty string, not ""',
        ),
      );
    }),
);

void test.each(
  [
    {
      name: 'beirQrels.parse of an empty query id',
      parse: () => new BeirQrels().parse('h\nq1\td1\t1\n\td1\t1\n'),
      message: 'line 3: a query id is a non-empty string, not ""',
    },
    {
      name: 'beirQrels.parse of an empty document id',
      parse: () => new BeirQrels().parse('h\nq1\t\t1\n'),
      message:
        'line 2: a document id of the query "q1" is a non-empty string, not ""',
    },
    {
      name: 'jsonQrels.parse of an empty query id',
      parse: () => new JsonQrels().parse('{"": {"d1": 1}}'),
      message: EMPTY_IN_QRELS.query,
    },
    {
      name: 'jsonQrels.parse of an empty document id',
      parse: () => new JsonQrels().parse('{"q1": {"": 1}}'),
      message: EMPTY_IN_QRELS.document,
    },
  ],
  ({ name, parse, message }) =>
    test(`${name} is a RefusedDataError that names the id`, () => {
      assert.throws(parse, new RefusedDataError(message));
    }),
);

// The one query and its one document in the qrels, for a comparison of ids.
const idsIn = (qrels: Qrels): Ids[] =>
  [...qrels.queries].flatMap((query) =>
    [...qrels.case(query).expected.keys()].map((document) => ({
      query,
      document,
    })),
  );

test('a Qrels keeps its ids when the host then sets an empty id in the map that it was built from', () => {
  // Arrange
  const documents = new Map([['d1', 1]]);
  const grades = new Map([['q1', documents]]);
  const qrels = new Qrels(grades);

  // Act
  documents.set('', 1);
  grades.set('', documents);

  // Assert
  assert.deepEqual(idsIn(qrels), [GOOD.ids]);
});

// The types that the writers take. Only the scores of TrecRes are plain data,
// so TrecRes checks them itself (trec-res.test.ts).
void test.each(
  [
    {
      name: 'the stringify of a QrelsFormat, a Qrels,',
      build: (parts: Parts) => parts.qrels(),
      refusals: {
        query: new RefusedDataError(EMPTY_IN_QRELS.query),
        document: new RefusedDataError(EMPTY_IN_QRELS.document),
      },
    },
    {
      name: 'the stringify of a RunFormat, a Run,',
      build: (parts: Parts) => parts.run(),
      refusals: {
        query: new RangeError(EMPTY_IN_RUN.query),
        document: new RangeError(EMPTY_IN_RUN.document),
      },
    },
  ].flatMap(({ name, build, refusals }) => [
    {
      name,
      id: 'query id',
      build: () => build(EMPTY_QUERY),
      refusal: refusals.query,
    },
    {
      name,
      id: 'document id',
      build: () => build(EMPTY_DOCUMENT),
      refusal: refusals.document,
    },
  ]),
  ({ name, id, build, refusal }) =>
    test(`the input of ${name} is refused with an empty ${id}`, () => {
      assert.throws(build, refusal);
    }),
);

// Each row builds the input of its writer, writes it and gives the ids that its
// reader reads back.
const qrelsWriter = (format: QrelsFormat) => ({
  writeAndRead: (parts: Parts) =>
    Promise.try(() => idsIn(format.parse(format.stringify(parts.qrels())))),
});

const runWriter = (format: RunFormat) => ({
  writeAndRead: (parts: Parts) =>
    Promise.try(() => {
      const read = format.parse(format.stringify(parts.run()), { name: 'r' });
      return [...read.queries].flatMap((query) =>
        read.ranked(query).map(({ id }) => ({ query, document: id })),
      );
    }),
});

const writers = [
  { name: 'jsonLinesQrels.stringify', ...qrelsWriter(new JsonLinesQrels()) },
  { name: 'jsonQrels.stringify', ...qrelsWriter(new JsonQrels()) },
  { name: 'beirQrels.stringify', ...qrelsWriter(new BeirQrels()) },
  {
    name: 'jsonLinesRun.stringify',
    ...runWriter(
      new JsonLinesRun({
        query: 'query',
        documents: 'top',
        document: 'ref',
        score: 'score',
      }),
    ),
  },
];

// A reader of a TREC file splits a line on white space, so these write no id
// that is one space.
const trecWriters = [
  { name: 'trecQrels.stringify', ...qrelsWriter(new TrecQrels()) },
  { name: 'trecRun.stringify', ...runWriter(new TrecRun()) },
];

void test.each(
  [
    ...writers.flatMap((writer) =>
      KEPT.map((kept) => ({ ...writer, ...kept })),
    ),
    ...trecWriters.map((writer) => ({
      ...writer,
      id: "the id '0'",
      parts: ZEROS,
    })),
  ],
  ({ name, writeAndRead, id, parts }) =>
    test(`${name} writes ${id}, and its reader reads it back`, async () => {
      assert.deepEqual(await writeAndRead(parts), [parts.ids]);
    }),
);

void test.each(trecWriters, ({ name, writeAndRead }) =>
  test(`${name} refuses an id that is one space with a RangeError`, async () => {
    await assert.rejects(
      writeAndRead(SPACES),
      new RangeError(
        'A TREC file cannot hold the id " ": a reader splits a line on white space',
      ),
    );
  }),
);

void test.each(
  [
    {
      name: 'rankingComparer.compare',
      takenIds: (parts: Parts) =>
        new RankingComparer().compare([parts.ids.document], parts.case()).ids,
    },
    {
      name: 'new RunScorecards',
      takenIds: (parts: Parts) =>
        new RunScorecards(parts.scores())
          .samples(parts.run())
          .map(({ test: id }) => id),
    },
  ].flatMap((part) => KEPT.map((kept) => ({ ...part, ...kept }))),
  ({ name, takenIds, id, parts }) =>
    test(`${name} takes ${id}`, () => {
      assert.deepEqual(takenIds(parts), [parts.ids.query]);
    }),
);
