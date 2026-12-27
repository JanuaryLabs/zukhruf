import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parquetMetadata, parquetReadObjects } from 'hyparquet';
import { parquetWriteBuffer } from 'hyparquet-writer';

import { DirFileSystem, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { lines } from '../testing/lines.ts';
import {
  BeirLayout,
  HfDatasetLayout,
  JsonQrelsLayout,
  type Layout,
  MemoryCorpus,
  Qrels,
  type QueryFormat,
  RefusedDataError,
  TestCollection,
  TextQuery,
} from './index.ts';

// A host's query: its information need and the keywords a lexical system
// matches, as Meddit's evidence search reads them.
type Topic = { readonly query: string; readonly keywords: readonly string[] };

const topicFormat: QueryFormat<Topic> = {
  fields: [
    [
      {
        name: 'text',
        type: 'BYTE_ARRAY',
        converted_type: 'UTF8',
        repetition_type: 'REQUIRED',
      },
    ],
    [
      {
        name: 'keywords',
        repetition_type: 'REQUIRED',
        converted_type: 'LIST',
        num_children: 1,
      },
      { name: 'list', repetition_type: 'REPEATED', num_children: 1 },
      {
        name: 'element',
        type: 'BYTE_ARRAY',
        converted_type: 'UTF8',
        repetition_type: 'REQUIRED',
      },
    ],
  ],
  parse({ text, keywords }) {
    if (typeof text !== 'string')
      throw new TypeError(`text is a string, not ${JSON.stringify(text)}`);
    if (
      !Array.isArray(keywords) ||
      !keywords.every(
        (keyword): keyword is string => typeof keyword === 'string',
      )
    )
      throw new TypeError(
        `keywords is a list of strings, not ${JSON.stringify(keywords)}`,
      );
    return { query: text, keywords };
  },
  stringify: ({ query, keywords }) => ({ text: query, keywords }),
};

// A host's query that is every field that its layout gives to parse.
type Fields = Readonly<Record<string, unknown>>;

const fieldsFormat: QueryFormat<Fields> = {
  fields: topicFormat.fields,
  parse: (fields) => fields,
  stringify: (query) => query,
};

const topics = () =>
  new TestCollection<Topic>({
    corpus: new MemoryCorpus(
      new Map([
        ['d1', { title: 'Apixaban', text: 'Reduce the dose at 80 years.' }],
        ['d2', { title: undefined, text: 'Warfarin interactions.' }],
      ]),
    ),
    queries: new Map([
      ['q1', { query: 'What dose of apixaban?', keywords: ['apixaban'] }],
      [
        'q2',
        { query: 'Warfarin and aspirin', keywords: ['warfarin', 'aspirin'] },
      ],
    ]),
    qrels: new Qrels(
      new Map([
        ['q1', new Map([['d1', 2]])],
        ['q2', new Map([['d2', 1]])],
      ]),
    ),
    ignoreIdenticalIds: false,
  });

const QUERIES = [
  { _id: 'q1', text: 'What dose of apixaban?', keywords: ['apixaban'] },
  {
    _id: 'q2',
    text: 'Warfarin and aspirin',
    keywords: ['warfarin', 'aspirin'],
  },
];

// The queries file of a JSON Lines layout: its rows, and the file of rows.
const jsonLinesQueries = {
  file: 'queries.jsonl',
  place: 'queries.jsonl: line 2',
  rows: async (path: string): Promise<unknown> =>
    (await readFile(path, 'utf8'))
      .split('\n')
      .filter((line) => line !== '')
      .map((line): unknown => JSON.parse(line)),
  write: (path: string, rows: readonly Record<string, unknown>[]) =>
    writeFile(path, lines(...rows)),
};

// The queries file of a Hugging Face layout, which hyparquet reads; a file
// of rows writes keywords as JSON, so a row may hold a string there.
const QUERIES_FILE = 'queries.parquet';
const parquetQueries = {
  file: QUERIES_FILE,
  place: `${QUERIES_FILE}: row 2`,
  rows: async (path: string): Promise<unknown> =>
    parquetReadObjects({ file: (await readFile(path)).buffer }),
  write: (path: string, rows: readonly Record<string, unknown>[]) =>
    writeFile(
      path,
      new Uint8Array(
        parquetWriteBuffer({
          columnData: [
            { name: '_id', data: rows.map(({ _id }) => _id), type: 'STRING' },
            {
              name: 'text',
              data: rows.map(({ text }) => text),
              type: 'STRING',
            },
            {
              name: 'keywords',
              data: rows.map(({ keywords }) => keywords),
              type: 'JSON',
            },
          ],
        }),
      ),
    ),
};

const layouts = [
  {
    name: 'beirLayout',
    topic: (): Layout<Topic> =>
      new BeirLayout({ split: 'test', queries: topicFormat }),
    fields: (): Layout<Fields> =>
      new BeirLayout({ split: 'test', queries: fieldsFormat }),
    text: (): Layout => new BeirLayout({ split: 'test' }),
    queries: jsonLinesQueries,
  },
  {
    name: 'jsonQrelsLayout',
    topic: (): Layout<Topic> => new JsonQrelsLayout({ queries: topicFormat }),
    fields: (): Layout<Fields> =>
      new JsonQrelsLayout({ queries: fieldsFormat }),
    text: (): Layout => new JsonQrelsLayout(),
    queries: jsonLinesQueries,
  },
  {
    name: 'hfDatasetLayout',
    topic: (): Layout<Topic> =>
      new HfDatasetLayout({ split: 'test', queries: topicFormat }),
    fields: (): Layout<Fields> =>
      new HfDatasetLayout({ split: 'test', queries: fieldsFormat }),
    text: (): Layout => new HfDatasetLayout({ split: 'test' }),
    queries: parquetQueries,
  },
];

void test.each(layouts, ({ name, topic, queries }) =>
  test(`${name} with a QueryFormat writes each query's fields beside its _id, and read and readTopics give the same records back`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('records-');
    const collection = topics();
    const layout = topic();

    // Act
    await layout.write(collection, folder.path);
    const read = await layout.read(new DirFileSystem(folder.path));
    const all = await layout.readTopics(new DirFileSystem(folder.path));

    // Assert
    assert.deepEqual(
      await queries.rows(join(folder.path, queries.file)),
      QUERIES,
    );
    assert.deepEqual(read.queries, collection.queries);
    assert.deepEqual(all.queries, collection.queries);
    assert.deepEqual(structuredClone(read.queries), collection.queries);
  }),
);

void test.each(layouts, ({ name, topic, queries }) =>
  test(`${name}.read refuses a row that its QueryFormat does not parse with a RefusedDataError that names the line and keeps the format's error as its cause`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('unparsed-');
    const layout = topic();
    await layout.write(topics(), folder.path);
    await queries.write(join(folder.path, queries.file), [
      { _id: 'q1', text: 'What dose of apixaban?', keywords: ['apixaban'] },
      { _id: 'q2', text: 'Warfarin and aspirin', keywords: 'warfarin' },
    ]);

    // Act
    const read = layout.read(new DirFileSystem(folder.path));

    // Assert
    await assert.rejects(read, (error: unknown) => {
      assert.ok(error instanceof RefusedDataError);
      assert.equal(
        error.message,
        `${queries.place}: keywords is a list of strings, not "warfarin"`,
      );
      assert.ok(error.cause instanceof TypeError);
      return true;
    });
  }),
);

void test.each(layouts, ({ name, topic, text }) =>
  test(`${name} with no QueryFormat reads each query as its text and ignores the other fields of the row`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('text-');
    await topic().write(topics(), folder.path);

    // Act
    const read = await text().read(new DirFileSystem(folder.path));

    // Assert
    assert.deepEqual(
      read.queries,
      new Map([
        ['q1', 'What dose of apixaban?'],
        ['q2', 'Warfarin and aspirin'],
      ]),
    );
  }),
);

void test.each(layouts, ({ name, topic, fields }) =>
  test(`${name}.read gives its QueryFormat the fields of the row without its _id`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fields-');
    await topic().write(topics(), folder.path);

    // Act
    const read = await fields().read(new DirFileSystem(folder.path));

    // Assert
    assert.deepEqual(
      read.queries,
      new Map(QUERIES.map(({ _id, ...others }) => [_id, others])),
    );
  }),
);

void test('hfDatasetLayout.read gives its QueryFormat the fields of the row without its id, the other name of an id', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('id-');
  await new HfDatasetLayout({ split: 'test', queries: topicFormat }).write(
    topics(),
    folder.path,
  );
  await writeFile(
    join(folder.path, QUERIES_FILE),
    new Uint8Array(
      parquetWriteBuffer({
        columnData: [
          { name: 'id', data: ['q1', 'q2'], type: 'STRING' },
          { name: 'text', data: ['one', 'two'], type: 'STRING' },
        ],
      }),
    ),
  );

  // Act
  const read = await new HfDatasetLayout({
    split: 'test',
    queries: fieldsFormat,
  }).read(new DirFileSystem(folder.path));

  // Assert
  assert.deepEqual(
    read.queries,
    new Map([
      ['q1', { text: 'one' }],
      ['q2', { text: 'two' }],
    ]),
  );
});

void test('hfDatasetLayout.read refuses a query text that is a parquet INT64 with a RefusedDataError that names the row and shows the number', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('int64-');
  await new HfDatasetLayout({ split: 'test', queries: topicFormat }).write(
    topics(),
    folder.path,
  );
  await writeFile(
    join(folder.path, QUERIES_FILE),
    new Uint8Array(
      parquetWriteBuffer({
        columnData: [
          { name: '_id', data: ['q1', 'q2'], type: 'STRING' },
          { name: 'text', data: [7n, 8n], type: 'INT64' },
        ],
      }),
    ),
  );

  // Act
  const read = new HfDatasetLayout({ split: 'test' }).read(
    new DirFileSystem(folder.path),
  );

  // Assert
  await assert.rejects(read, (error: unknown) => {
    assert.ok(error instanceof RefusedDataError);
    assert.equal(
      error.message,
      'queries.parquet: row 1: text is a string, not 7',
    );
    return true;
  });
});

// JSON.parse reads arrays of any depth; JSON.stringify with a replacer recurses.
const nested: unknown = JSON.parse('['.repeat(5000) + ']'.repeat(5000));

// The text of the nested arrays depends on the size of the stack, so its
// pattern has no end.
const refusedTexts: { name: string; text: unknown; message: RegExp }[] = [
  {
    name: 'arrays nested 5,000 deep',
    text: nested,
    message: /^text is a string, not \[/,
  },
  { name: 'a bigint', text: 7n, message: /^text is a string, not 7$/ },
  { name: 'a number', text: 1.5, message: /^text is a string, not 1\.5$/ },
  { name: 'null', text: null, message: /^text is a string, not null$/ },
  {
    name: 'an object that holds a string',
    text: { en: 'one' },
    message: /^text is a string, not \{"en":"one"\}$/,
  },
];

void test.each(refusedTexts, ({ name, text, message }) =>
  test(`textQuery.parse refuses a text that is ${name} with a RefusedDataError that shows it`, () => {
    // Arrange
    const format = new TextQuery();

    // Act
    const parse = () => format.parse({ text });

    // Assert
    assert.throws(parse, (error: unknown) => {
      assert.ok(error instanceof RefusedDataError);
      assert.match(error.message, message);
      return true;
    });
  }),
);

void test('textQuery.parse reads text and ignores the other fields, and stringify writes text alone', () => {
  // Arrange
  const format = new TextQuery();

  // Act
  const query = format.parse({ text: 'one', keywords: ['two'] });
  const fields = format.stringify('one');

  // Assert
  assert.equal(query, 'one');
  assert.deepEqual(fields, { text: 'one' });
});

void test('hfDatasetLayout.write of a second split adds nothing for a record query the shared queries file holds with the same fields, and refuses one it holds with other fields', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('merge-');
  await new HfDatasetLayout({ split: 'dev', queries: topicFormat }).write(
    topics(),
    folder.path,
  );
  const test = new HfDatasetLayout({ split: 'test', queries: topicFormat });
  const changed = new TestCollection<Topic>({
    corpus: topics().corpus,
    queries: new Map([
      ['q1', { query: 'What dose of apixaban?', keywords: ['dose'] }],
    ]),
    qrels: new Qrels(new Map([['q1', new Map([['d1', 2]])]])),
    ignoreIdenticalIds: false,
  });

  // Act
  await test.write(topics(), folder.path);
  const refused = test.write(changed, folder.path);

  // Assert
  assert.deepEqual(
    await parquetQueries.rows(join(folder.path, QUERIES_FILE)),
    QUERIES,
  );
  await assert.rejects(
    refused,
    /queries\.parquet holds the row "q1" with other fields/,
  );
});

void test('hfDatasetLayout.write writes the parquet schema of a QueryFormat, after _id, in the queries file', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('schema-');
  const layout = new HfDatasetLayout({ split: 'test', queries: topicFormat });

  // Act
  await layout.write(topics(), folder.path);

  // Assert
  const { schema } = parquetMetadata(
    (await readFile(join(folder.path, QUERIES_FILE))).buffer,
  );
  assert.deepEqual(
    schema.map((element) =>
      Object.fromEntries(
        Object.entries(element).filter(([, value]) => value !== undefined),
      ),
    ),
    [
      { name: 'root', num_children: 3 },
      {
        name: '_id',
        type: 'BYTE_ARRAY',
        converted_type: 'UTF8',
        repetition_type: 'REQUIRED',
      },
      ...topicFormat.fields.flat(),
    ],
  );
});

void test('a layout does not compile without queries for a query that is no string, nor with a queries that is no QueryFormat', () => {
  // typecheck proves this test: an @ts-expect-error that has no error fails it.
  const shared = { split: 'test', queries: { parse: () => 'a query' } };
  const illegal = [
    // @ts-expect-error A Topic needs its QueryFormat.
    () => new BeirLayout<Topic>({ split: 'test' }),
    // @ts-expect-error A Topic needs its QueryFormat.
    () => new HfDatasetLayout<Topic>({ split: 'test' }),
    // @ts-expect-error A queries that may be undefined is not left out.
    () => new BeirLayout({ split: 'test', queries: undefined }),
    // @ts-expect-error A queries with no fields and no stringify is no format.
    () => new BeirLayout(shared),
    // @ts-expect-error A queries with no fields and no stringify is no format.
    () => new HfDatasetLayout(shared),
  ];

  assert.equal(illegal.length, 5);
});
