import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { DirFileSystem, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import {
  BeirLayout,
  JsonQrels,
  JsonQrelsLayout,
  type SplitData,
  TestCollection,
} from './index.ts';

// ../fixtures/test-collections/expected.json holds what BEIR 2.2.0's
// GenericDataLoader read from the BEIR folders of the fixture folder, and,
// for the folder with qrels.json, its corpus and queries readers and ranx
// 0.3.21's Qrels.from_file; generate.py makes it. A mapping is a list of
// [key, value] pairs, so its order and the JSON type of each key survive.
const id = z.union([z.string(), z.number()]);
const loadedCollection = z.strictObject({
  corpus: z.array(
    z.tuple([
      id,
      z.strictObject({ title: z.string().nullable(), text: z.string() }),
    ]),
  ),
  queries: z.array(z.tuple([id, z.string()])),
  qrels: z.array(z.tuple([id, z.array(z.tuple([id, z.number()]))])),
});
type Loaded = z.infer<typeof loadedCollection>;

const folder = join(import.meta.dirname, '../fixtures/test-collections');
const expected = z
  .object({
    'inputs/beir': loadedCollection,
    'written/beir': loadedCollection,
    'written/json': loadedCollection,
  })
  .parse(JSON.parse(readFileSync(join(folder, 'expected.json'), 'utf8')));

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

const asRead = async (parts: SplitData) => {
  const qrels: unknown = JSON.parse(new JsonQrels().stringify(parts.qrels));
  return {
    corpus: new Map(await Array.fromAsync(parts.corpus)),
    queries: parts.queries,
    qrels,
  };
};

test("beirLayout.read gives the corpus, the queries and the qrels that BEIR's GenericDataLoader loads from a BEIR folder, with a number _id as its string", async () => {
  const collection = await new BeirLayout({ split: 'test' }).read(
    new DirFileSystem(join(folder, 'inputs/beir')),
  );

  const loaded = expected['inputs/beir'];
  assert.deepEqual(await asRead(collection), asBeirGives(loaded));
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

void test.each(
  [
    {
      name: 'beirLayout',
      layout: new BeirLayout({ split: 'test' }),
      path: 'written/beir',
      files: ['corpus.jsonl', 'queries.jsonl', 'qrels/test.tsv'],
    },
    {
      name: 'jsonQrelsLayout',
      layout: new JsonQrelsLayout(),
      path: 'written/json',
      files: ['corpus.jsonl', 'queries.jsonl', 'qrels.json'],
    },
  ] as const,
  ({ name, layout, path, files }) =>
    test(`${name}.write writes files that the leaders load back to the same collection`, async () => {
      await using written = await new TemporaryFiles().directory('golden-');
      const collection = new TestCollection({
        ...(await new BeirLayout({ split: 'test' }).read(
          new DirFileSystem(join(folder, 'inputs/beir')),
        )),
        ignoreIdenticalIds: false,
      });

      await layout.write(collection, written.path);

      for (const name of files)
        assert.equal(
          await readFile(join(written.path, name), 'utf8'),
          await readFile(join(folder, path, name), 'utf8'),
          name,
        );
      assert.deepEqual(asBeirGives(expected[path]), await asRead(collection));
    }),
);
