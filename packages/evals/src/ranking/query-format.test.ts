import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { DirFileSystem, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { DatasetCard } from '../hugging-face/index.ts';
import {
  BeirLayout,
  HfDatasetLayout,
  JsonQrelsLayout,
  type Layout,
  MemoryCorpus,
  Qrels,
  type QueryFormat,
  TestCollection,
  TextQuery,
} from './index.ts';

// A host's query: its information need and the keywords a lexical system
// matches, as Meddit's evidence search reads them.
type Topic = { readonly query: string; readonly keywords: readonly string[] };

const topicFormat: QueryFormat<Topic> = {
  features: new Map([
    ['text', { dtype: 'string' }],
    ['keywords', { list: { dtype: 'string' } }],
  ]),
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

const QUERIES =
  '{"_id":"q1","text":"What dose of apixaban?","keywords":["apixaban"]}\n' +
  '{"_id":"q2","text":"Warfarin and aspirin","keywords":["warfarin","aspirin"]}\n';

const layouts = [
  {
    name: 'beirLayout',
    topic: (): Layout<Topic> =>
      new BeirLayout({ split: 'test', queries: topicFormat }),
    text: (): Layout => new BeirLayout({ split: 'test' }),
  },
  {
    name: 'jsonQrelsLayout',
    topic: (): Layout<Topic> => new JsonQrelsLayout({ queries: topicFormat }),
    text: (): Layout => new JsonQrelsLayout(),
  },
  {
    name: 'hfDatasetLayout',
    topic: (): Layout<Topic> =>
      new HfDatasetLayout({ split: 'test', queries: topicFormat }),
    text: (): Layout => new HfDatasetLayout({ split: 'test' }),
  },
];

void test.each(layouts, ({ name, topic }) =>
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
    assert.equal(
      await readFile(join(folder.path, 'queries.jsonl'), 'utf8'),
      QUERIES,
    );
    assert.deepEqual(read.queries, collection.queries);
    assert.deepEqual(all.queries, collection.queries);
    assert.deepEqual(structuredClone(read.queries), collection.queries);
  }),
);

void test.each(layouts, ({ name, topic }) =>
  test(`${name}.read refuses a row that its QueryFormat does not parse with a TypeError that names the line and keeps the format's error as its cause`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('unparsed-');
    const layout = topic();
    await layout.write(topics(), folder.path);
    await writeFile(
      join(folder.path, 'queries.jsonl'),
      '{"_id":"q1","text":"What dose of apixaban?","keywords":["apixaban"]}\n' +
        '{"_id":"q2","text":"Warfarin and aspirin","keywords":"warfarin"}\n',
    );

    // Act
    const read = layout.read(new DirFileSystem(folder.path));

    // Assert
    await assert.rejects(read, (error: unknown) => {
      assert.ok(error instanceof TypeError);
      assert.equal(
        error.message,
        'Line 2 of queries.jsonl: keywords is a list of strings, not "warfarin"',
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

void test('hfDatasetLayout.write of a second split adds nothing for a record query the shared queries.jsonl holds with the same fields, and refuses one it holds with other fields', async () => {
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
  assert.equal(
    await readFile(join(folder.path, 'queries.jsonl'), 'utf8'),
    QUERIES,
  );
  await assert.rejects(
    refused,
    /queries\.jsonl holds the row "q1" with other fields/,
  );
});

void test('hfDatasetLayout.write declares the features of a QueryFormat, after _id, in the queries config of the card', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('features-');
  const layout = new HfDatasetLayout({ split: 'test', queries: topicFormat });

  // Act
  await layout.write(topics(), folder.path);

  // Assert
  const card = DatasetCard.parse(
    'README.md',
    await readFile(join(folder.path, 'README.md'), 'utf8'),
  );
  assert.deepEqual(
    card.features('queries'),
    new Map([
      ['_id', { dtype: 'string' }],
      ['text', { dtype: 'string' }],
      ['keywords', { list: { dtype: 'string' } }],
    ]),
  );
});
