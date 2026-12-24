import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { Collection } from '@zukhruf/embeddings';
import { open } from '@zukhruf/sqlite-open';

import { readArticles } from './answer-key.ts';
import { CACHE_FOLDER, SetCache, type Text, frozenModel } from './cache.ts';

// Writes the cache of the eval from the research bundle of #3195: the title
// and the lead of each article, its frozen vector, and the vector of each
// description. The exam vectors come from the vector cache of the
// event-detection eval, which embedded deepmind-outlets with the same model
// and the same vector text.
// Usage: node eval/seed.ts <relevance-profiles folder>
const {
  positionals: [research],
} = parseArgs({ args: process.argv.slice(2), allowPositionals: true });
if (research === undefined)
  throw new Error('Usage: node eval/seed.ts <relevance-profiles folder>');
const biology = join(research, '..', 'relevance-biology');
const eventDetection = join(
  import.meta.dirname,
  '../../event-detection/eval/cache/vectors/embeddinggemma-2/f61725d2f34c/deepmind-outlets.sqlite',
);

const itemsFile = z.array(
  z.object({ id: z.string(), title: z.string(), lead: z.string() }),
);
const vectorsFile = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      set: z.string().optional(),
      vector: z.array(z.number()),
    }),
  ),
});

const read = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const rows = (path: string) => vectorsFile.parse(read(path)).rows;

const collectionVectors = new Map(
  rows(join(biology, 'pooled/vectors.json')).map((row) => [row.id, row.vector]),
);
for (const row of rows(join(biology, 'round-1/vectors.json')))
  if (row.set === 'realistic' && !collectionVectors.has(row.id))
    collectionVectors.set(row.id, row.vector);

const sources: Record<
  string,
  { items: string; vectors: () => ReadonlyMap<string, readonly number[]> }
> = {
  collection: {
    items: 'collection/items.json',
    vectors: () => collectionVectors,
  },
  fresh: {
    items: 'fresh/items.json',
    vectors: () =>
      new Map(
        rows(join(research, 'fresh/vectors.json')).map((r) => [r.id, r.vector]),
      ),
  },
  'fresh-2': {
    items: 'fresh-2/items.json',
    vectors: () =>
      new Map(
        rows(join(research, 'fresh-2/vectors.json')).map((r) => [
          r.id,
          r.vector,
        ]),
      ),
  },
  'fresh-3': {
    items: 'fresh-3/items.json',
    vectors: () =>
      new Map(
        rows(join(research, 'fresh-3/vectors.json')).map((r) => [
          r.id,
          r.vector,
        ]),
      ),
  },
  'fresh-4': {
    items: 'fresh-4/items.json',
    vectors: () =>
      new Map(
        rows(join(research, 'fresh-4/vectors.json')).map((r) => [
          r.id,
          r.vector,
        ]),
      ),
  },
  exam: {
    items: 'exam/items.json',
    vectors: () => {
      using database = open(eventDetection, { readOnly: true });
      const ids = readArticles('exam').map(({ id }) => id);
      const stored = new Collection(new SqliteDatabase(database), {
        model: frozenModel(),
      }).fetch(ids);
      return new Map([...stored].map(([id, vector]) => [id, [...vector]]));
    },
  },
};

for (const [set, source] of Object.entries(sources)) {
  const items = itemsFile.parse(read(join(research, source.items)));
  const texts: Record<string, Text> = Object.fromEntries(
    items.map(({ id, title, lead }) => [id, { title, lead }]),
  );
  const cache = new SetCache(set);
  cache.writeTexts(texts);
  const vectors = source.vectors();
  const { database, collection } = cache.open(vectors);
  using _ = database;
  await collection.upsert(
    readArticles(set).map(({ id, publishedAt }) => ({
      id,
      text: id,
      publishedAt,
    })),
  );
  console.log(`${set}: ${items.length} texts, ${collection.count()} vectors`);
}

const descriptions = rows(join(research, 'round-2/descriptions.json'));
writeFileSync(
  join(CACHE_FOLDER, 'descriptions.json'),
  JSON.stringify(Object.fromEntries(descriptions.map((r) => [r.id, r.vector]))),
);
console.log(`descriptions: ${descriptions.length}`);
