import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { MockEmbeddingModelV4 } from 'ai/test';
import { z } from 'zod';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { Collection } from '@zukhruf/embeddings';
import { open } from '@zukhruf/sqlite-open';

import { EVAL_FOLDER } from './answer-key.ts';
import type { EvalProfile } from './profiles.ts';

// The texts, the vectors and the description vectors of the eval. The
// repository holds no publisher text; `node eval/seed.ts` writes the cache
// from the research bundle (README.md, "Cache").
export const CACHE_FOLDER = join(EVAL_FOLDER, 'cache');

const text = z.object({ title: z.string(), lead: z.string() });
export type Text = z.infer<typeof text>;

// The frozen vectors of the research stand in for the model: no model runs
// in the eval. The text of each document is its article id, and the stand-in
// gives the frozen vector of that id. EmbeddingGemma 2 Q8_0 on llama.cpp
// b11836 made every vector (README.md, "Cache").
export function frozenModel(
  vectors: ReadonlyMap<string, readonly number[]> = new Map(),
): MockEmbeddingModelV4 {
  return new MockEmbeddingModelV4({
    provider: 'research',
    modelId: 'embeddinggemma-2-q8_0',
    maxEmbeddingsPerCall: Infinity,
    doEmbed: async ({ values }) => ({
      embeddings: values.map((id) => {
        const vector = vectors.get(id);
        if (vector === undefined)
          throw new Error(
            `The cache has no vector of ${id}. Seed the cache: node eval/seed.ts <research folder>.`,
          );
        return [...vector];
      }),
      warnings: [],
    }),
  });
}

// The cache of one set: the texts of its articles and the database of their
// vectors.
export class SetCache {
  readonly #name: string;

  constructor(name: string) {
    this.#name = name;
  }

  texts(): ReadonlyMap<string, Text> {
    const texts = z
      .record(z.string(), text)
      .parse(
        JSON.parse(
          readFileSync(
            join(CACHE_FOLDER, 'texts', `${this.#name}.json`),
            'utf8',
          ),
        ),
      );
    return new Map(Object.entries(texts));
  }

  writeTexts(texts: Readonly<Record<string, Text>>): void {
    mkdirSync(join(CACHE_FOLDER, 'texts'), { recursive: true });
    writeFileSync(
      join(CACHE_FOLDER, 'texts', `${this.#name}.json`),
      JSON.stringify(texts),
    );
  }

  // The collection of the vectors of the set. The caller disposes the
  // database.
  open(vectors?: ReadonlyMap<string, readonly number[]>): {
    readonly database: DatabaseSync;
    readonly collection: Collection;
  } {
    mkdirSync(join(CACHE_FOLDER, 'vectors'), { recursive: true });
    const database = open(
      join(CACHE_FOLDER, 'vectors', `${this.#name}.sqlite`),
    );
    return {
      database,
      collection: new Collection(new SqliteDatabase(database), {
        model: frozenModel(vectors),
      }),
    };
  }
}

// The vector of the description of each profile, embedded with the query
// prompt of EmbeddingGemma: `task: search result | query: <description>`.
export class DescriptionVectors {
  readonly #vectors: ReadonlyMap<string, readonly number[]>;

  constructor() {
    const vectors = z
      .record(z.string(), z.array(z.number()))
      .parse(
        JSON.parse(
          readFileSync(join(CACHE_FOLDER, 'descriptions.json'), 'utf8'),
        ),
      );
    this.#vectors = new Map(Object.entries(vectors));
  }

  vectorFor(profile: EvalProfile): readonly number[] {
    const vector = this.#vectors.get(profile.id);
    if (vector === undefined)
      throw new Error(`The cache has no description vector of ${profile.id}.`);
    return vector;
  }
}

// The text that the keywords are matched in: the title and the lead, as in
// the research.
export function keywordText(text: Text): string {
  return `${text.title} ${text.lead}`;
}
