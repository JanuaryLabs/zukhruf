import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';

import { MockEmbeddingModelV4 } from 'ai/test';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { Collection } from '@zukhruf/embeddings';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { open } from '@zukhruf/sqlite-open';

import {
  type Event,
  EventDetector,
  type Report,
  type Vectors,
  design3152b,
} from './index.ts';

// A real embedding model cannot run in CI. The AI SDK's own mock model stands
// in for it. It gives the vector that the test names for the title in each
// text, and fails on a title the test did not name.
function model(
  vectors: Record<string, readonly number[]>,
): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    maxEmbeddingsPerCall: Infinity,
    doEmbed: async ({ values }) => ({
      embeddings: values.map((text) => {
        const title = /^title: (.*?) \| text: /su.exec(text)?.[1] ?? '';
        const vector = vectors[title];
        if (vector === undefined)
          throw new Error(`The test names no vector for ${text}`);
        return [...vector];
      }),
      warnings: [],
    }),
  });
}

function detector(
  database: DatabaseSync,
  fake: MockEmbeddingModelV4,
): EventDetector {
  const sqlite = new SqliteDatabase(database);
  const vectors = new Collection(sqlite, { model: fake }) satisfies Vectors;
  return new EventDetector(sqlite, { vectors, design: design3152b });
}

// A unit vector at an angle, in degrees. Without numbers and publishers, two
// reports join when their angle is at most 35 degrees (cosine 0.819, pair
// score 0.53), and not at 36 degrees (cosine 0.809, pair score 0.45).
function at(degrees: number): number[] {
  const radians = (degrees * Math.PI) / 180;
  return [Math.cos(radians), Math.sin(radians)];
}

function day(n: number, hours = 0, minutes = 0): Date {
  return new Date(Date.UTC(2026, 9, n, hours, minutes));
}

// Two real sentences with no numbers.
const BODY =
  'Officials said the event happened in the city this morning. Witnesses described the scene to local reporters.';

function report(
  id: string,
  title: string,
  publishedAt: Date,
  body = BODY,
  publisher?: string,
): Report {
  return {
    id,
    title,
    body,
    publishedAt,
    ...(publisher !== undefined && { publisher }),
  };
}

// The members of each event, as sorted lists, in a sorted list.
function partition(events: readonly Event[]): string[][] {
  return events
    .map((event) => event.members.toSorted())
    .toSorted((a, b) => (a.join() < b.join() ? -1 : 1));
}

// A call to these vectors fails the test.
const neverCalled: Vectors = {
  upsert: () => assert.fail('upsert'),
  nearest: () => assert.fail('nearest'),
  neighbourGraph: () => assert.fail('neighbourGraph'),
  similarity: () => assert.fail('similarity'),
};

function everything(detector: EventDetector): Event[] {
  return detector.events({ since: new Date(0) });
}

describe('EventDetector', () => {
  test('the first call over a fresh database makes the tables, with no host step, and finds no events', () => {
    using database = open(':memory:');
    const events = new EventDetector(new SqliteDatabase(database), {
      vectors: neverCalled,
      design: design3152b,
    });

    const found = everything(events);

    assert.deepEqual(found, []);
    assert.deepEqual(
      database
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name LIKE 'event_%' ORDER BY name",
        )
        .all()
        .map(({ name }) => name),
      [
        'event_clock',
        'event_report',
        'event_report_day',
        'event_report_event',
        'event_segment',
      ],
    );
  });

  test('with migrate false, the first add over a database with no tables rejects with SchemaDriftError that names each missing object of the detector, and makes none', async () => {
    using database = open(':memory:');
    const events = new EventDetector(
      new SqliteDatabase(database, { migrate: false }),
      { vectors: neverCalled, design: design3152b },
    );

    await assert.rejects(
      events.add([report('storm', 'Storm closes port', day(1))]),
      (error) => {
        assert.ok(error instanceof SchemaDriftError);
        assert.deepEqual(error.objects, [
          { name: 'event_report', kind: 'table', drift: 'missing' },
          { name: 'event_report_event', kind: 'index', drift: 'missing' },
          { name: 'event_report_day', kind: 'index', drift: 'missing' },
          { name: 'event_clock', kind: 'table', drift: 'missing' },
        ]);
        return true;
      },
    );
    assert.deepEqual(
      database.prepare('SELECT name FROM sqlite_schema').all(),
      [],
    );
  });

  test('with migrate false, an add over a database with the tables of the detector and no table of the template segments rejects with SchemaDriftError that names it', async () => {
    using database = open(':memory:');
    everything(
      new EventDetector(new SqliteDatabase(database), {
        vectors: neverCalled,
        design: design3152b,
      }),
    );
    database.exec('DROP TABLE event_segment');
    const events = new EventDetector(
      new SqliteDatabase(database, { migrate: false }),
      { vectors: neverCalled, design: design3152b },
    );

    await assert.rejects(
      events.add([report('storm', 'Storm closes port', day(1))]),
      (error) => {
        assert.ok(error instanceof SchemaDriftError);
        assert.deepEqual(error.objects, [
          { name: 'event_segment', kind: 'table', drift: 'missing' },
        ]);
        return true;
      },
    );
  });

  test('a table of an older shape is made again with no rows at the first call', () => {
    using database = open(':memory:');
    // Before round #3152 (75edd13b), the package made event_report with no
    // publisher column.
    database.exec(`CREATE TABLE event_report (id TEXT PRIMARY KEY, event INTEGER NOT NULL, published_at INTEGER NOT NULL, day INTEGER NOT NULL, has_lead INTEGER NOT NULL, numbers TEXT NOT NULL) STRICT;
      INSERT INTO event_report VALUES ('old', 1, 0, 0, 1, '');`);
    const events = new EventDetector(new SqliteDatabase(database), {
      vectors: neverCalled,
      design: design3152b,
    });

    const found = everything(events);

    assert.deepEqual(found, []);
    assert.ok(
      database
        .prepare('SELECT name FROM pragma_table_info(?)')
        .all('event_report')
        .some(({ name }) => name === 'publisher'),
    );
  });

  test('a headline-only report never joins another report, and no report joins it', async () => {
    using database = open(':memory:');
    const fake = model({
      'Storm closes port': at(0),
      'Storm shuts harbour': at(5),
    });
    const events = detector(database, fake);

    await events.add([
      report(
        'headline',
        'Storm closes port',
        day(1),
        'https://news.example/storm-closes-port\nPhoto: Reuters',
      ),
      report('first', 'Storm closes port', day(1)),
      report('second', 'Storm shuts harbour', day(1)),
    ]);
    await events.add([report('next-day', 'Storm shuts harbour', day(2))]);

    assert.deepEqual(partition(everything(events)), [
      ['first', 'next-day', 'second'],
      ['headline'],
    ]);
  });

  test('the vector text is the title and the first two real sentences, without URL lines, URLs and bylines', async () => {
    using database = open(':memory:');
    const fake = model({ 'Storm closes port': at(0) });

    await detector(database, fake).add([
      report(
        'storm',
        'Storm closes port',
        day(1),
        [
          'Read the whole story at https://news.example/2026/10/01/storm-closes-the-port-on-monday-morning-and-ships-wait',
          'By Jane Doe',
          'The storm closed the port early on Monday morning.',
          'Officials said the notice for all ships is at https://port.example/notice.',
          'Ships waited outside the harbour for many hours.',
        ].join('\n'),
      ),
    ]);

    assert.deepEqual(
      fake.doEmbedCalls.flatMap(({ values }) => values),
      [
        'title: Storm closes port | text: Storm closes port\nThe storm closed the port early on Monday morning. Officials said the notice for all ships is at',
      ],
    );
  });

  test('numbers that agree join a pair that is too far apart alone, and numbers that disagree split a pair that is near enough alone', async () => {
    const angle = (cosine: number) => Math.acos(cosine) * (180 / Math.PI);
    const group = async (cosine: number, first: string, second: string) => {
      using database = open(':memory:');
      const events = detector(
        database,
        model({ North: at(0), South: at(angle(cosine)) }),
      );
      await events.add([
        report('first', 'North', day(1), `${BODY} ${first}`),
        report('second', 'South', day(1), `${BODY} ${second}`),
      ]);
      return partition(everything(events));
    };

    // At a cosine of 0.78, the pair score with no numbers is 0.25.
    const far = await group(0.78, '', '');
    // "143,000" is "143000", and "v14" is "14".
    const farAgree = await group(
      0.78,
      'They counted 143,000 votes in v14 of the count.',
      'They counted 143000 votes in 14 of the count.',
    );
    // At a cosine of 0.85, the pair score with no numbers is 0.76.
    const near = await group(0.85, '', '');
    const nearDisagree = await group(
      0.85,
      'They found 12 shells, 3 cars, 7 guns and 2016 rifles.',
      'They found 40 shells, 5 cars, 9 guns and 2019 rifles.',
    );

    assert.deepEqual(far, [['first'], ['second']]);
    assert.deepEqual(farAgree, [['first', 'second']]);
    assert.deepEqual(near, [['first', 'second']]);
    assert.deepEqual(nearDisagree, [['first'], ['second']]);
  });

  test('one publisher splits a pair that two publishers join, and a report without a publisher is never of the same publisher', async () => {
    const angle = (Math.acos(0.85) * 180) / Math.PI;
    const group = async (first?: string, second?: string) => {
      using database = open(':memory:');
      const events = detector(
        database,
        model({ North: at(0), South: at(angle) }),
      );
      await events.add([
        report('first', 'North', day(1), BODY, first),
        report('second', 'South', day(1), BODY, second),
      ]);
      return partition(everything(events));
    };

    // At a cosine of 0.85, the pair score is 0.28 for one publisher, and
    // 0.76 for two publishers or a report without a publisher.
    const onePublisher = await group('port.example', 'port.example');
    const twoPublishers = await group('port.example', 'harbour.example');
    const firstWithout = await group(undefined, 'port.example');
    const secondWithout = await group('port.example');
    const bothWithout = await group();

    assert.deepEqual(onePublisher, [['first'], ['second']]);
    assert.deepEqual(twoPublishers, [['first', 'second']]);
    assert.deepEqual(firstWithout, [['first', 'second']]);
    assert.deepEqual(secondWithout, [['first', 'second']]);
    assert.deepEqual(bothWithout, [['first', 'second']]);
  });

  test('the detector keeps the publisher of a report for the reports of later adds', async () => {
    const angle = (Math.acos(0.85) * 180) / Math.PI;
    const group = async (later: string) => {
      using database = open(':memory:');
      const events = detector(
        database,
        model({ North: at(0), South: at(angle) }),
      );
      await events.add([
        report('first', 'North', day(1), BODY, 'port.example'),
      ]);
      await events.add([report('second', 'South', day(1, 12), BODY, later)]);
      return partition(everything(events));
    };

    const samePublisher = await group('port.example');
    const otherPublisher = await group('harbour.example');

    assert.deepEqual(samePublisher, [['first'], ['second']]);
    assert.deepEqual(otherPublisher, [['first', 'second']]);
  });

  test('a report joins a report of up to 7 publish days before it, and not of 8 days before it', async () => {
    const group = async (later: Date) => {
      using database = open(':memory:');
      const events = detector(
        database,
        model({ 'Storm closes port': at(0), 'Storm shuts harbour': at(0) }),
      );
      await events.add([report('first', 'Storm closes port', day(1))]);
      await events.add([report('later', 'Storm shuts harbour', later)]);
      return partition(everything(events));
    };

    const seventhDay = await group(day(8, 23, 59));
    const eighthDay = await group(day(9));

    assert.deepEqual(seventhDay, [['first', 'later']]);
    assert.deepEqual(eighthDay, [['first'], ['later']]);
  });

  test('the first report of a new publish day makes the detector cluster the window again', async () => {
    using database = open(':memory:');
    const events = detector(
      database,
      model({ A: at(0), B: at(35), C: at(65), D: at(180) }),
    );

    // Online, B joins A (0.53), and C cannot join A and B (mean 0.42).
    await events.add([
      report('a', 'A', day(1)),
      report('b', 'B', day(1)),
      report('c', 'C', day(1)),
    ]);
    // A later report of the same day does not start a clustering.
    await events.add([report('e', 'D', day(1, 12))]);
    const online = partition(everything(events));
    await events.add([report('d', 'D', day(2))]);

    assert.deepEqual(online, [['a', 'b'], ['c'], ['e']]);
    // Group average joins B and C first (0.84), and A cannot join them (0.27).
    assert.deepEqual(partition(everything(events)), [
      ['a'],
      ['b', 'c'],
      ['d', 'e'],
    ]);
  });

  test('the clustering takes the reports of the 7 publish days before the new day', async () => {
    using database = open(':memory:');
    const events = detector(
      database,
      model({ A: at(0), B: at(35), C: at(65), D: at(180) }),
    );
    await events.add([report('a', 'A', day(1))]);
    // Online, B joins A of day 1, and C cannot join them (mean 0.42).
    await events.add([report('b', 'B', day(2)), report('c', 'C', day(2))]);

    await events.add([report('d', 'D', day(3))]);

    assert.deepEqual(partition(everything(events)), [['a'], ['b', 'c'], ['d']]);
  });

  test('every arrival order of the reports of one day gives the same events once the day closes', async () => {
    const ids = ['a', 'b', 'c'];
    const orders = ids.flatMap((first) =>
      ids
        .filter((id) => id !== first)
        .flatMap((second) => [
          [first, second, ...ids.filter((id) => id !== first && id !== second)],
        ]),
    );
    const results: string[][][] = [];

    for (const order of orders) {
      using database = open(':memory:');
      const events = detector(
        database,
        model({ A: at(0), B: at(35), C: at(60), D: at(180) }),
      );
      await events.add(order.map((id) => report(id, id.toUpperCase(), day(1))));
      await events.add([report('d', 'D', day(2))]);
      results.push(partition(everything(events)));
    }

    assert.equal(orders.length, 6);
    for (const result of results)
      assert.deepEqual(result, [['a'], ['b', 'c'], ['d']]);
  });

  test('an event keeps its id through the clustering of a new day, by its largest overlap', async () => {
    using database = open(':memory:');
    const events = detector(
      database,
      model({ Port: at(0), Harbour: at(90), Other: at(225) }),
    );
    // The ids of the second event sort first, so the clustering meets it
    // first.
    await events.add([
      report('z-port-1', 'Port', day(1)),
      report('z-port-2', 'Port', day(1)),
      report('a-harbour-1', 'Harbour', day(1)),
      report('a-harbour-2', 'Harbour', day(1)),
    ]);
    const before = new Map(
      everything(events).map((event) => [
        event.members.toSorted().join(),
        event.id,
      ]),
    );

    await events.add([
      report('z-port-3', 'Port', day(2)),
      report('other', 'Other', day(2)),
    ]);
    const after = new Map(
      everything(events).map((event) => [
        event.members.toSorted().join(),
        event.id,
      ]),
    );

    assert.equal(
      after.get('z-port-1,z-port-2,z-port-3'),
      before.get('z-port-1,z-port-2'),
    );
    assert.equal(
      after.get('a-harbour-1,a-harbour-2'),
      before.get('a-harbour-1,a-harbour-2'),
    );
    assert.notEqual(
      before.get('z-port-1,z-port-2'),
      before.get('a-harbour-1,a-harbour-2'),
    );
  });

  test('a cluster that takes reports of two old events keeps the id of the old event with more of its reports', async () => {
    using database = open(':memory:');
    const events = detector(
      database,
      model({ Q: at(0), Pa: at(38), Pb: at(21), Far: at(200) }),
    );
    // Online, P1 cannot join Q (0.30), and P2 joins P1 (0.99) over Q (0.98).
    // So the old event of Q has the lower id.
    await events.add([
      report('q', 'Q', day(1)),
      report('p1', 'Pa', day(1)),
      report('p2', 'Pb', day(1)),
    ]);
    const before = everything(events);

    // Group average joins P1 and P2, and then Q (mean 0.64).
    await events.add([report('far', 'Far', day(2))]);
    const after = everything(events);

    const eventIds = (list: readonly Event[]) =>
      new Map(
        list.flatMap((event) =>
          event.members.map((member) => [member, event.id] as const),
        ),
      );
    const idsBefore = eventIds(before);
    const idsAfter = eventIds(after);
    assert.deepEqual(partition(before), [['p1', 'p2'], ['q']]);
    assert.ok((idsBefore.get('q') ?? 0) < (idsBefore.get('p1') ?? 0));
    assert.deepEqual(partition(after), [['far'], ['p1', 'p2', 'q']]);
    assert.equal(idsAfter.get('q'), idsBefore.get('p1'));
  });

  test('one add gives its reports their events in the order of their publish dates, with the same ids every time', async () => {
    const run = async () => {
      using database = open(':memory:');
      const events = detector(
        database,
        model({ A: at(0), B: at(35), C: at(60), D: at(180) }),
      );
      await events.add([
        report('d', 'D', day(2)),
        report('c', 'C', day(1, 9)),
        report('a', 'A', day(1, 8)),
        report('b', 'B', day(1, 10)),
      ]);
      return everything(events);
    };

    const first = await run();
    const second = await run();

    assert.deepEqual(first, second);
    // A starts event 0 and C event 1. B joins C. D closes day 1, and the
    // clustering keeps both ids. D starts event 2.
    assert.deepEqual(first, [
      { id: 0, members: ['a'], firstSeen: day(1, 8), lastSeen: day(1, 8) },
      {
        id: 1,
        members: ['c', 'b'],
        firstSeen: day(1, 9),
        lastSeen: day(1, 10),
      },
      { id: 2, members: ['d'], firstSeen: day(2), lastSeen: day(2) },
    ]);
  });

  test('an add that fails gives none of its reports an event, and the same reports can be added again', async () => {
    using database = open(':memory:');
    const events = detector(database, model({ A: at(0), B: at(5) }));

    // Two reports with one id fail on the second one.
    await assert.rejects(
      events.add([
        report('a', 'A', day(1)),
        report('b', 'B', day(1)),
        report('b', 'B', day(1)),
      ]),
      { code: 'ERR_SQLITE_ERROR', errcode: 1555 }, // SQLITE_CONSTRAINT_PRIMARYKEY
    );
    const afterFailure = everything(events);
    await events.add([report('a', 'A', day(1)), report('b', 'B', day(1))]);

    assert.deepEqual(afterFailure, []);
    assert.deepEqual(partition(everything(events)), [['a', 'b']]);
  });

  test('vectors that a failed add left behind take no place in the shortlist of 80 reports', async () => {
    // Dimension 0 is the report, 1 to 79 are 79 decoys, 80 is the target, and
    // 81 and 82 are the two vectors that a failed add leaves behind.
    const axis = (index: number, cosine: number) =>
      Array.from({ length: 83 }, (_, at) =>
        at === 0 ? cosine : at === index ? Math.sqrt(1 - cosine * cosine) : 0,
      );
    const name = (index: number) =>
      `Decoy ${String.fromCodePoint(97 + Math.floor(index / 26), 97 + (index % 26))}`;
    const decoys = Array.from({ length: 79 }, (_, index) => index + 1);
    using database = open(':memory:');
    const events = detector(
      database,
      model({
        Report: axis(0, 1),
        Target: axis(80, 0.7),
        'Left one': axis(81, 0.95),
        'Left two': axis(82, 0.95),
        ...Object.fromEntries(
          decoys.map((index) => [name(index), axis(index, 0.72)]),
        ),
      }),
    );
    await assert.rejects(
      events.add([
        report('left-1', 'Left one', day(1)),
        report('left-2', 'Left two', day(1)),
        report('left-2', 'Left two', day(1)),
      ]),
      { code: 'ERR_SQLITE_ERROR', errcode: 1555 }, // SQLITE_CONSTRAINT_PRIMARYKEY
    );
    // Ten shared numbers join the report and the target at a cosine of 0.7
    // (0.60). The decoys are nearer, but no decoy can join (0.05).
    const numbers = 'The count was 11, 12, 13, 14, 15, 16, 17, 18, 19 and 20.';
    await events.add([
      ...decoys.map((index) => report(`decoy-${index}`, name(index), day(1))),
      report('target', 'Target', day(1), `${BODY} ${numbers}`),
    ]);

    await events.add([
      report('report', 'Report', day(1), `${BODY} ${numbers}`),
    ]);

    assert.deepEqual(
      everything(events).find((event) => event.members.includes('report'))
        ?.members,
      ['report', 'target'],
    );
  });

  test('vectors that a failed add left behind take no place in the shortlists of the clustering', async () => {
    // Dimension 0 is the report, 1 to 79 are 79 decoys, 80 is the target, 81
    // and 82 are the two vectors that a failed add leaves behind, and 83 is
    // the report of the next day. For the report and for the target, the
    // decoys and the two left vectors are nearer than the other one.
    const vector = (parts: Record<number, number>) =>
      Array.from({ length: 84 }, (_, at) => parts[at] ?? 0);
    const name = (index: number) =>
      `Decoy ${String.fromCodePoint(97 + Math.floor(index / 26), 97 + (index % 26))}`;
    const decoys = Array.from({ length: 79 }, (_, index) => index + 1);
    using database = open(':memory:');
    const events = detector(
      database,
      model({
        Report: vector({ 0: 1 }),
        Target: vector({ 0: 0.7, 80: Math.sqrt(1 - 0.7 ** 2) }),
        'Left one': vector({ 0: 0.8, 80: 0.4, 81: Math.sqrt(0.2) }),
        'Left two': vector({ 0: 0.8, 80: 0.4, 82: Math.sqrt(0.2) }),
        'Next day': vector({ 83: 1 }),
        ...Object.fromEntries(
          decoys.map((index) => [
            name(index),
            vector({
              0: 0.72,
              80: 0.3,
              [index]: Math.sqrt(1 - 0.72 ** 2 - 0.09),
            }),
          ]),
        ),
      }),
    );
    await assert.rejects(
      events.add([
        report('left-1', 'Left one', day(1)),
        report('left-2', 'Left two', day(1)),
        report('left-2', 'Left two', day(1)),
      ]),
      { code: 'ERR_SQLITE_ERROR', errcode: 1555 }, // SQLITE_CONSTRAINT_PRIMARYKEY
    );
    const numbers = 'The count was 11, 12, 13, 14, 15, 16, 17, 18, 19 and 20.';
    await events.add([
      ...decoys.map((index) => report(`decoy-${index}`, name(index), day(1))),
      report('target', 'Target', day(1), `${BODY} ${numbers}`),
      report('report', 'Report', day(1), `${BODY} ${numbers}`),
    ]);

    await events.add([report('next', 'Next day', day(2))]);

    assert.deepEqual(
      everything(events).find((event) => event.members.includes('report'))
        ?.members,
      ['report', 'target'],
    );
  });

  test('events gives only the events with a report published at or after since', async () => {
    using database = open(':memory:');
    const events = detector(
      database,
      model({ Old: at(0), Running: at(90), New: at(91) }),
    );
    await events.add([
      report('old', 'Old', day(1)),
      report('running-1', 'Running', day(1)),
      report('running-2', 'New', day(5)),
    ]);

    assert.deepEqual(partition(events.events({ since: day(5) })), [
      ['running-1', 'running-2'],
    ]);
  });

  test('a report that the detector has already is skipped and keeps its event', async () => {
    using database = open(':memory:');
    const fake = model({ 'Storm closes port': at(0), 'Fire downtown': at(90) });
    const events = detector(database, fake);
    await events.add([report('storm', 'Storm closes port', day(1))]);
    const [before] = everything(events);

    await events.add([report('storm', 'Fire downtown', day(1))]);

    assert.deepEqual(everything(events), [before]);
    assert.equal(fake.doEmbedCalls.flatMap(({ values }) => values).length, 1);
  });

  test('with a clean lead rule, a segment that two reports of one publisher hold is in no lead, also in later adds, and a URL does not split a sentence', async () => {
    using database = open(':memory:');
    const fake = model({
      Office: at(0),
      Speech: at(90),
      Guide: at(180),
      Coverage: at(270),
    });
    const design = {
      ...design3152b,
      lead: { ...design3152b.lead, clean: { templateReports: 2 } },
    };
    const sqlite = new SqliteDatabase(database);
    const vectors = new Collection(sqlite, { model: fake });
    const events = new EventDetector(sqlite, { vectors, design });
    const banner =
      '[https://lab.example/_next/image?url=https%3A%2F%2Fcdn.lab.example%2Fbanner-v4.png&w=384&q=80]\nIntroducing Model v4, our most emotive model yet.';

    await events.add([
      report(
        'office',
        'Office',
        day(1),
        `${banner}\nThe company opened a new office in Paris this week.`,
        'lab.example',
      ),
      report(
        'speech',
        'Speech',
        day(1),
        `${banner}\nEngineers shipped a faster speech model to all users.`,
        'lab.example',
      ),
    ]);
    await events.add([
      report(
        'guide',
        'Guide',
        day(2),
        `${banner}\nThe team published a guide to voice agents for banks.`,
        'lab.example',
      ),
      report(
        'coverage',
        'Coverage',
        day(2),
        'Introducing Model v4, our most emotive model yet. A reporter wrote about the new model today.',
        'news.example',
      ),
    ]);

    assert.deepEqual(
      fake.doEmbedCalls.flatMap(({ values }) => values),
      [
        'title: Office | text: Office\nThe company opened a new office in Paris this week.',
        'title: Speech | text: Speech\nEngineers shipped a faster speech model to all users.',
        'title: Guide | text: Guide\nThe team published a guide to voice agents for banks.',
        'title: Coverage | text: Coverage\nIntroducing Model v4, our most emotive model yet. A reporter wrote about the new model today.',
      ],
    );
  });

  test('a same-publisher similarity term gives pairs of one publisher their own slope, and leaves pairs of two publishers as they are', async () => {
    const angle = (Math.acos(0.95) * 180) / Math.PI;
    const design = {
      ...design3152b,
      pairScore: {
        ...design3152b.pairScore,
        samePublisherSimilarity: { weight: -3, mean: 0, sd: 1 },
      },
    };
    const group = async (chosen: typeof design3152b, second: string) => {
      using database = open(':memory:');
      const sqlite = new SqliteDatabase(database);
      const vectors = new Collection(sqlite, {
        model: model({ North: at(0), South: at(angle) }),
      });
      const events = new EventDetector(sqlite, { vectors, design: chosen });
      await events.add([
        report('first', 'North', day(1), BODY, 'port.example'),
        report('second', 'South', day(1), BODY, second),
      ]);
      return partition(everything(events));
    };

    // At a cosine of 0.95, the pair score of one publisher is 0.91 without
    // the term and 0.36 with it. Two publishers have the value 0.
    const without = await group(design3152b, 'port.example');
    const onePublisher = await group(design, 'port.example');
    const twoPublishers = await group(design, 'harbour.example');

    assert.deepEqual(without, [['first', 'second']]);
    assert.deepEqual(onePublisher, [['first'], ['second']]);
    assert.deepEqual(twoPublishers, [['first', 'second']]);
  });

  test('with a clean lead rule, the URLs go away before the sentence split, so a question mark in a URL splits no sentence and the sentence keeps its words', async () => {
    const text = async (design: typeof design3152b) => {
      using database = open(':memory:');
      const fake = model({ 'Storm closes port': at(0) });
      const sqlite = new SqliteDatabase(database);
      const vectors = new Collection(sqlite, { model: fake });
      await new EventDetector(sqlite, { vectors, design }).add([
        report(
          'storm',
          'Storm closes port',
          day(1),
          'Officials posted the notice at https://port.example/notice?id=7 for all ships in the harbour. Ships waited outside the harbour for many hours.',
        ),
      ]);
      return fake.doEmbedCalls.flatMap(({ values }) => values);
    };

    const split = await text(design3152b);
    const whole = await text({
      ...design3152b,
      lead: { ...design3152b.lead, clean: { templateReports: null } },
    });

    assert.deepEqual(split, [
      'title: Storm closes port | text: Storm closes port\nid=7 for all ships in the harbour. Ships waited outside the harbour for many hours.',
    ]);
    assert.deepEqual(whole, [
      'title: Storm closes port | text: Storm closes port\nOfficials posted the notice at for all ships in the harbour. Ships waited outside the harbour for many hours.',
    ]);
  });
});

// `nx run event-detection:typecheck` proves the line under `@ts-expect-error`:
// it fails when that line compiles. The function never runs.
function aDetectorTakesNoTransaction(
  database: SqliteDatabase,
  options: ConstructorParameters<typeof EventDetector>[1],
): void {
  database.transaction((transaction) => {
    // @ts-expect-error -- its statements would commit or roll back with the host's transaction
    void new EventDetector(transaction, options);
  });
}

test('a detector does not take the database of a transaction', () => {
  // Assert: the claim is the @ts-expect-error line above, which the typecheck target proves.
  assert.equal(typeof aDetectorTakesNoTransaction, 'function');
});
