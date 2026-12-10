import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { Qrels, TestCollection } from './index.ts';

// ../fixtures/test-collections/expected.json holds what BEIR 2.2.0's
// GenericDataLoader read from the BEIR folders of the fixture folder, and,
// for the folder with qrels.json, its corpus and queries readers and ranx
// 0.3.21's Qrels.from_file; generate.py makes it. A mapping is a list of
// [key, value] pairs, so its order and the JSON type of each key survive.
type Pairs<Value> = readonly (readonly [string | number, Value])[];
type Loaded = {
  readonly corpus: Pairs<{
    readonly title: string | null;
    readonly text: string;
  }>;
  readonly queries: Pairs<string>;
  readonly qrels: Pairs<Pairs<number>>;
};

const folder = join(import.meta.dirname, '../fixtures/test-collections');
const expected: {
  readonly 'inputs/beir': Loaded;
  readonly 'written/beir': Loaded;
  readonly 'written/json': Loaded;
} = JSON.parse(readFileSync(join(folder, 'expected.json'), 'utf8'));

// The collection as BEIR gives it: an id as its string, and a missing title,
// which BEIR's .get gives as None, as undefined.
const asBeirGives = (loaded: Loaded) => ({
  corpus: new Map(
    loaded.corpus.map(([id, { title, text }]) => [
      String(id),
      { title: title ?? undefined, text },
    ]),
  ),
  queries: new Map(loaded.queries.map(([id, text]) => [String(id), text])),
  qrels: Object.fromEntries(
    loaded.qrels.map(([query, documents]) => [
      query,
      Object.fromEntries(documents),
    ]),
  ),
});

const asRead = (collection: TestCollection) => ({
  corpus: collection.corpus,
  queries: collection.queries,
  qrels: JSON.parse(collection.qrels.toJson()),
});

test("TestCollection.read gives the corpus, the queries and the qrels that BEIR's GenericDataLoader loads from a BEIR folder, with a number _id as its string", async () => {
  const collection = await TestCollection.read(join(folder, 'inputs/beir'), {
    format: 'beir',
    split: 'test',
  });

  const loaded = expected['inputs/beir'];
  assert.deepEqual(asRead(collection), asBeirGives(loaded));
  assert.deepEqual(
    [...collection.queries.keys()],
    loaded.queries.map(([id]) => id),
  );
  assert.deepEqual(
    loaded.corpus.map(([id]) => typeof id),
    ['string', 'string', 'number', 'string'],
    "BEIR's generic loader keeps the number _id 7 as a number; TestCollection casts it",
  );
});

test("TestCollection.fromBeir gives the corpus, the queries and the qrels that BEIR's GenericDataLoader loads from the texts of a BEIR folder", async () => {
  const [corpus, queries, qrels] = await Promise.all([
    readFile(join(folder, 'inputs/beir/corpus.jsonl'), 'utf8'),
    readFile(join(folder, 'inputs/beir/queries.jsonl'), 'utf8'),
    readFile(join(folder, 'inputs/beir/qrels/test.tsv'), 'utf8'),
  ]);

  const collection = TestCollection.fromBeir({
    corpus,
    queries,
    qrels: Qrels.fromBeir(qrels),
  });

  const loaded = expected['inputs/beir'];
  assert.deepEqual(asRead(collection), asBeirGives(loaded));
  assert.deepEqual(
    [...collection.queries.keys()],
    loaded.queries.map(([id]) => id),
  );
});

void test.each(
  [
    {
      layout: { format: 'beir', split: 'test' } as const,
      path: 'written/beir',
      files: ['corpus.jsonl', 'queries.jsonl', 'qrels/test.tsv'],
    },
    {
      layout: { format: 'json' } as const,
      path: 'written/json',
      files: ['corpus.jsonl', 'queries.jsonl', 'qrels.json'],
    },
  ] as const,
  ({ layout, path, files }) =>
    test(`testCollection.write with the ${layout.format} layout writes files that the leaders load back to the same collection`, async () => {
      await using written = await new TemporaryFiles().directory('golden-');
      const collection = await TestCollection.read(
        join(folder, 'inputs/beir'),
        { format: 'beir', split: 'test' },
      );

      await collection.write(written.path, layout);

      for (const name of files)
        assert.equal(
          await readFile(join(written.path, name), 'utf8'),
          await readFile(join(folder, path, name), 'utf8'),
          name,
        );
      assert.deepEqual(asBeirGives(expected[path]), asRead(collection));
    }),
);
