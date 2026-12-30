import assert from 'node:assert/strict';

import { test } from '@testrig/parameterized';

import {
  BeirQrels,
  JsonLinesQrels,
  JsonLinesRun,
  JsonQrels,
  Qrels,
  QrelsCase,
  type QrelsFormat,
  RankingComparer,
  Run,
  type RunFormat,
  RunScorecards,
  type RunScores,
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
const SPACES = new Parts(' ', ' ');

const KEPT = [{ id: 'an id that is one space', parts: SPACES }];

void test.each(
  [
    {
      name: 'rankingComparer.compare, an id',
      build: () => new RankingComparer().compare(['d1', ''], GOOD.case()),
      refusal: new RangeError(
        'A document id of a ranked list is a non-empty string, not ""',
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
      refusal: {
        name: 'RefusedValueError',
        message: 'a document id of the qrels is a non-empty string, not ""',
      },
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
        refusal: {
          name: 'RefusedValueError',
          message: `a ${which} of the qrels is a non-empty string, not ""`,
        },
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
  ],
  ({ name, parse, message }) =>
    test(`${name} is a RefusedValueError that names the id`, () => {
      assert.throws(parse, { name: 'RefusedValueError', message });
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

void test.each(
  writers.flatMap((writer) => KEPT.map((kept) => ({ ...writer, ...kept }))),
  ({ name, writeAndRead, id, parts }) =>
    test(`${name} writes ${id}, and its reader reads it back`, async () => {
      assert.deepEqual(await writeAndRead(parts), [parts.ids]);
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
