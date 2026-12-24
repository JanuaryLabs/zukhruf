import { hash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { cosineSimilarity, embed } from 'ai';
import { z } from 'zod';

import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { Collection, type CollectionOptions } from '@zukhruf/embeddings';
import { open } from '@zukhruf/sqlite-open';

import type { Design } from '../src/index.ts';
import { CACHE_FOLDER } from './texts/text-source.ts';

// The vector that the model of a design gives for a text.
const probeFile = z.object({ text: z.string(), vector: z.array(z.number()) });

// The environment variable with the OpenAI-compatible base URL of the
// llama.cpp server of a model: EVAL_EMBEDDING_URL_ and the model name in
// capitals, with _ for each other character. For example
// EVAL_EMBEDDING_URL_EMBEDDINGGEMMA_2.
function endpointVariable(model: string): string {
  return `EVAL_EMBEDDING_URL_${model.toUpperCase().replaceAll(/[^A-Z0-9]/gu, '_')}`;
}

// The embedding model of a design, on the server that its variable in the
// environment names.
// The server must serve the model that the design was fitted for: its vector
// of the probe text must be the vector in probes/<model>.json.
async function embeddingModel(
  design: Pick<Design, 'embeddingModel'>,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<CollectionOptions['model']> {
  const variable = endpointVariable(design.embeddingModel);
  const baseURL = environment[variable];
  if (baseURL === undefined)
    throw new Error(
      `${variable} is not set. Give it the base URL of the llama.cpp server of ${design.embeddingModel} (eval/README.md, "Run it").`,
    );
  const model = createOpenAICompatible({
    name: 'llama.cpp',
    baseURL,
  }).embeddingModel(design.embeddingModel);
  const probe = probeFile.parse(
    JSON.parse(
      readFileSync(
        join(import.meta.dirname, 'probes', `${design.embeddingModel}.json`),
        'utf8',
      ),
    ),
  );
  const { embedding } = await embed({ model, value: probe.text });
  const agreement = cosineSimilarity(embedding, probe.vector);
  if (agreement < 0.99999)
    throw new Error(
      `${baseURL} does not serve the ${design.embeddingModel} model of probes/${design.embeddingModel}.json (probe cosine ${agreement}).`,
    );
  return model;
}

// The embedding models of the designs of a run, each on the server that its
// variable in the environment names. Each model is checked once.
export class EmbeddingModels {
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #models = new Map<string, CollectionOptions['model']>();

  constructor(environment: Readonly<Record<string, string | undefined>>) {
    this.#environment = environment;
  }

  async model(
    design: Pick<Design, 'embeddingModel'>,
  ): Promise<CollectionOptions['model']> {
    let model = this.#models.get(design.embeddingModel);
    if (model === undefined) {
      model = await embeddingModel(design, this.#environment);
      this.#models.set(design.embeddingModel, model);
    }
    return model;
  }

  // The vectors of a design for a set: a collection over the vector cache of
  // the design for the set, with the model of the design. The stack closes
  // the cache.
  async vectors(
    design: Pick<Design, 'embeddingModel' | 'lead' | 'vectorText'>,
    set: string,
    stack: DisposableStack,
  ): Promise<Collection> {
    return new Collection(
      new SqliteDatabase(stack.use(open(vectorCache(design, set)))),
      { model: await this.model(design) },
    );
  }
}

// The vector cache of a design for a set. A collection keeps one vector for
// each report, so each model has its own folder, and in it each way to make
// the vector text (the lead rule and the vector text) has its own folder.
export function vectorCache(
  design: Pick<Design, 'embeddingModel' | 'lead' | 'vectorText'>,
  set: string,
): string {
  const folder = join(
    CACHE_FOLDER,
    'vectors',
    design.embeddingModel,
    hash('sha256', JSON.stringify([design.lead, design.vectorText])).slice(
      0,
      12,
    ),
  );
  mkdirSync(folder, { recursive: true });
  return join(folder, `${set}.sqlite`);
}
