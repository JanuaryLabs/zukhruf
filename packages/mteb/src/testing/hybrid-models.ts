import { readFileSync } from 'node:fs';

import type { EmbeddingModelV4 } from '@ai-sdk/provider';

import {
  AiSdkEncoder,
  type FusionFunction,
  HybridSearch,
  ModelMeta,
  bm25S,
} from '../index.ts';

const { one_hot_dim: oneHotDim }: { readonly one_hot_dim: number } = JSON.parse(
  readFileSync(
    new URL('../models/fixtures/hybrid/expected.json', import.meta.url),
    'utf8',
  ),
);

// The one-hot embedding of models/fixtures/hybrid/generate.py: a 1 at (the
// sum of the code points of the text) % one_hot_dim.
function oneHotModel(): EmbeddingModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'test',
    modelId: 'one-hot',
    maxEmbeddingsPerCall: undefined,
    supportsParallelCalls: true,
    async doEmbed({ values }) {
      return {
        embeddings: values.map((value) => {
          let sum = 0;
          for (const character of value) sum += character.codePointAt(0) ?? 0;
          return Array.from({ length: oneHotDim }, (_, index) =>
            index === sum % oneHotDim ? 1 : 0,
          );
        }),
        usage: { tokens: values.length },
        warnings: [],
      };
    },
  };
}

// The custom fusion of generate.py: the greatest weighted score of each
// document.
const maximum: FusionFunction = (queryScoresList, weights) => {
  const fused = new Map<string, number>();
  for (const [index, scores] of queryScoresList.entries())
    for (const [doc, score] of scores)
      fused.set(
        doc,
        Math.max(fused.get(doc) ?? -Infinity, (weights[index] ?? 0) * score),
      );
  return fused;
};

function bm25Models() {
  return [bm25S.loadModel(), bm25S.loadModel({ k1: 1.2, b: 0.5 })];
}

// The hybrids of generate.py's searches and evaluations, by the model name of
// its expected.json. The golden test searches with them and reads their
// names, and the promptfoo provider of its run loads this module and builds
// each model from here.
export const hybrids = {
  rrf: () => new HybridSearch({ models: bm25Models() }),
  dbsf: () =>
    new HybridSearch({
      models: bm25Models(),
      fusionStrategy: 'dbsf',
    }),
  rsf: () =>
    new HybridSearch({
      models: bm25Models(),
      fusionStrategy: 'rsf',
    }),
  custom: () =>
    new HybridSearch({
      models: bm25Models(),
      fusionStrategy: maximum,
    }),
  encoder: () =>
    new HybridSearch({
      models: [
        bm25S.loadModel(),
        new AiSdkEncoder({
          model: oneHotModel(),
          modelMeta: ModelMeta.createEmpty({
            name: 'test/one-hot',
            revision: '1',
          }),
        }),
      ],
      weights: [0.6, 0.4],
    }),
};
