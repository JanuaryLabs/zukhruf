import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { EmbeddingModelV4 } from '@ai-sdk/provider';

import { test } from '@zukhruf/parameterized-test';

import { pythonFloat, pythonRound } from '../dependencies/python.ts';
import { AiSdkEncoder } from '../models/ai-sdk-encoder.ts';
import { ModelMeta } from '../models/model-meta.ts';
import { SearchEncoderWrapper } from '../models/search-wrappers.ts';
import { mtebScoresByProvider } from '../testing/mteb-scores-by-provider.ts';
import type { CorpusRow, QueryRow } from '../types/encoder-io.ts';
import { AbsTaskRetrieval, type RetrievalSplitData } from './retrieval.ts';
import { TaskMetadata } from './task-metadata.ts';

// A tiny retrieval task and the scores that MTEB 2.26.28 gave it, once as a
// full corpus search and once as a reranking of candidates. Each vector has
// the values 0, 0.5, -0.5 or 1, so its norm and each dot product are exact in
// float32, and the scores do not depend on the order of a BLAS sum.
type Fixture = {
  readonly corpus: readonly CorpusRow[];
  readonly queries: readonly QueryRow[];
  readonly qrels: [string, [string, number][]][];
  readonly top_ranked: [string, string[]][];
  readonly table: [string, number[]][];
  readonly k_values: readonly number[];
  readonly full: [string, number | string][];
  readonly rerank: [string, number | string][];
};

const fixture: Fixture = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/retrieval-task.json'),
    'utf8',
  ),
);

// A real embedding model cannot run in CI. This one implements the AI SDK
// interface and gives the vector of each text from the table of the fixture.
function tableModel(): EmbeddingModelV4 {
  const table = new Map(fixture.table);
  return {
    specificationVersion: 'v4',
    provider: 'test',
    modelId: 'table',
    maxEmbeddingsPerCall: undefined,
    supportsParallelCalls: true,
    async doEmbed({ values }) {
      return {
        embeddings: values.map((value) => {
          const vector = table.get(value);
          if (vector === undefined) throw new Error(`No vector for ${value}`);
          return vector;
        }),
        usage: { tokens: values.length },
        warnings: [],
      };
    },
  };
}

class TableTask extends AbsTaskRetrieval {
  override kValues = fixture.k_values;
  readonly #rerank: boolean;

  constructor(rerank: boolean) {
    super({
      metadata: new TaskMetadata({
        name: rerank ? 'Table-rerank' : 'Table-full',
        description: 'x',
        dataset: { path: 'local/x', revision: '1' },
        type: 'Retrieval',
        category: 't2t',
        modalities: ['text'],
        evalSplits: ['test'],
        evalLangs: ['eng-Latn'],
        mainScore: 'ndcg_at_10',
      }),
    });
    this.#rerank = rerank;
  }

  protected override async loadSplits(): Promise<
    Map<string, Map<string, RetrievalSplitData>>
  > {
    return new Map([
      [
        'default',
        new Map([
          [
            'test',
            {
              corpus: fixture.corpus,
              queries: fixture.queries,
              relevantDocs: new Map(
                fixture.qrels.map(([query, documents]) => [
                  query,
                  new Map(documents),
                ]),
              ),
              topRanked: this.#rerank ? new Map(fixture.top_ranked) : null,
            },
          ],
        ]),
      ],
    ]);
  }
}

const FIXTURE = join(import.meta.dirname, 'fixtures/retrieval-task.json');

// tableModel as the source of a promptfoo provider.
const MODELS_MODULE = `import { readFileSync } from 'node:fs';
import * as mteb from '${new URL('../index.ts', import.meta.url).href}';

const vectors = new Map(JSON.parse(readFileSync(${JSON.stringify(FIXTURE)}, 'utf8')).table);

export function table() {
  return new mteb.AiSdkEncoder({
    model: {
      specificationVersion: 'v4',
      provider: 'test',
      modelId: 'table',
      maxEmbeddingsPerCall: undefined,
      supportsParallelCalls: true,
      async doEmbed({ values }) {
        return {
          embeddings: values.map((value) => {
            const vector = vectors.get(value);
            if (vector === undefined) throw new Error('No vector for ' + value);
            return vector;
          }),
          usage: { tokens: values.length },
          warnings: [],
        };
      },
    },
    modelMeta: mteb.ModelMeta.createEmpty({ name: 'test/table', revision: '1' }),
  });
}
`;

// TableTask's loadSplits as the body of a method of a promptfoo task.
const loadSplits = (rerank: boolean) => `
const { readFileSync } = await import('node:fs');
const fixture = JSON.parse(readFileSync(${JSON.stringify(FIXTURE)}, 'utf8'));
return new Map([['default', new Map([['test', {
  corpus: fixture.corpus,
  queries: fixture.queries,
  relevantDocs: new Map(fixture.qrels.map(([query, documents]) => [query, new Map(documents)])),
  topRanked: ${rerank ? 'new Map(fixture.top_ranked)' : 'null'},
}]])]]);
`;

void test.each(
  [
    ['a full corpus search', false],
    ['a reranking of candidates', true],
  ] as const,
  ([mode, rerank]) =>
    test(`MtebScores of a promptfoo run of ${mode} equal the scores of MTEB`, async (t) => {
      const golden = new Map(rerank ? fixture.rerank : fixture.full);

      const scores = await mtebScoresByProvider(
        {
          metadata: {
            name: rerank ? 'Table-rerank' : 'Table-full',
            description: 'x',
            dataset: { path: 'local/x', revision: '1' },
            type: 'Retrieval',
            category: 't2t',
            modalities: ['text'],
            evalSplits: ['test'],
            evalLangs: ['eng-Latn'],
            mainScore: 'ndcg_at_10',
          },
          loadSplits: loadSplits(rerank),
          models: { table: 'models.table()' },
          modelsModule: MODELS_MODULE,
          kValues: fixture.k_values,
        },
        { signal: t.signal },
      );

      // MTEB rounds the means of ndcg, map, recall and precision, accuracy
      // and the main score to 5 digits; it keeps MRR and the nAUCs exact.
      const dict = scores.get('table') ?? {};
      assert.deepEqual(
        Object.fromEntries(
          Object.entries(dict).map(([key, value]) => [
            key,
            /^(?:ndcg|map|recall|precision)_at_\d+$|^accuracy$|^main_score$/u.test(
              key,
            )
              ? pythonRound(value, 5)
              : value,
          ]),
        ),
        Object.fromEntries(
          [...golden].map(([key, value]) => [
            key,
            // Python writes a float that JSON cannot hold as nan, inf or -inf.
            typeof value === 'number' ? value : pythonFloat(value),
          ]),
        ),
      );
    }),
);

test('the encoder adds up the tokens that the model reports', async () => {
  const encoder = new AiSdkEncoder({ model: tableModel() });
  const search = new SearchEncoderWrapper(encoder);
  const task = new TableTask(true);
  await task.loadData();
  const split = task.dataset?.get('default')?.get('test');
  assert.ok(split);
  const location = {
    taskMetadata: task.metadata,
    hfSplit: 'test',
    hfSubset: 'default',
    encodeKwargs: { batchSize: 3 },
  };
  await search.index(split.corpus, location);

  await search.search(
    split.queries.filter(
      (query) => (split.relevantDocs.get(query.id)?.size ?? 0) > 0,
    ),
    { ...location, topK: 10, topRanked: split.topRanked },
  );

  // The model reports one token per text: 9 documents and the 5 queries
  // that have a relevant document.
  assert.equal(encoder.tokens, 14);
});
