import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';

import type { RerankingModelV4 } from '@ai-sdk/provider';

import { test } from '@zukhruf/parameterized-test';

import {
  AbsTaskRetrieval,
  type RetrievalSplitData,
} from '../abstasks/retrieval.ts';
import { TaskMetadata } from '../abstasks/task-metadata.ts';
import { pythonRound } from '../dependencies/python.ts';
import { RetrievalProvider } from '../promptfoo/retrieval-provider.ts';
import {
  crossEncoders,
  fakeRerankingModel,
} from '../testing/cross-encoder-models.ts';
import { mtebScoresByProvider } from '../testing/mteb-scores-by-provider.ts';
import { AiSdkReranker } from './ai-sdk-reranker.ts';
import { noRerankingBaseline } from './model-implementations/random-baseline.ts';
import { SearchCrossEncoderWrapper } from './search-wrappers.ts';

// fixtures/cross-encoder/expected.json holds what Python MTEB 2.26.28 gave
// for NoRerankingBaseline, OpenAIAPIRerankWrapper over a fake reranking
// server and a HybridSearch of the two, on the reranking task in
// fixtures/cross-encoder/dataset. fixtures/cross-encoder/generate.py makes
// both.
type Pairs = [string, number][];

type Request = [query: string, documents: string[]];

type ModelName = keyof typeof crossEncoders;

type Expected = {
  readonly batch_size: number;
  readonly top_k: number;
  readonly searches: readonly {
    readonly model: 'baseline' | 'reranker';
    readonly requests: Request[];
    readonly results: [string, Pairs][];
  }[];
  readonly evaluations: readonly {
    readonly model: ModelName;
    readonly name: string;
    readonly main_score: number;
    // The predictions file of mteb.evaluate: the reranked candidates of each
    // query, in the order of MTEB's dict.
    readonly predictions: readonly [
      readonly ['mteb_model_meta', unknown],
      readonly ['default', readonly [readonly ['test', [string, Pairs][]]]],
    ];
  }[];
};

const FIXTURE = join(import.meta.dirname, 'fixtures/cross-encoder');

const expected: Expected = JSON.parse(
  readFileSync(join(FIXTURE, 'expected.json'), 'utf8'),
);

class CrossEncoderFixture extends AbsTaskRetrieval {
  constructor() {
    super({
      metadata: new TaskMetadata({
        name: 'CrossEncoderFixture',
        description: 'The cross-encoder fixture of @zukhruf/mteb.',
        dataset: { path: join(FIXTURE, 'dataset'), revision: '1' },
        type: 'Reranking',
        category: 't2t',
        modalities: ['text'],
        evalSplits: ['test'],
        evalLangs: ['eng-Latn'],
        mainScore: 'ndcg_at_10',
      }),
    });
  }
}

// The fake server of generate.py with a log of the calls. It fails when a
// call starts before the last one ends.
function fakeReranker(): {
  readonly model: RerankingModelV4;
  readonly requests: Request[];
} {
  const requests: Request[] = [];
  const server = fakeRerankingModel();
  let calls = 0;
  return {
    requests,
    model: {
      ...server,
      async doRerank(options) {
        const { documents, query } = options;
        assert.equal(documents.type, 'text');
        assert.equal(calls, 0, 'two calls at the same time');
        calls += 1;
        try {
          await setImmediate();
          requests.push([query, documents.values]);
          return await server.doRerank(options);
        } finally {
          calls -= 1;
        }
      },
    },
  };
}

function reranker(model: RerankingModelV4): AiSdkReranker {
  return new AiSdkReranker({ model });
}

void test.each(expected.searches, (search) =>
  test(`SearchCrossEncoderWrapper over the ${search.model} scores each candidate in the order of MTEB, sends the requests of MTEB and gives its scores, to the last bit`, async () => {
    const task = new CrossEncoderFixture();
    await task.loadData();
    const split = task.dataset?.get('default')?.get('test');
    assert.ok(split);
    const location = {
      taskMetadata: task.metadata,
      hfSplit: 'test',
      hfSubset: 'default',
      encodeKwargs: { batchSize: expected.batch_size },
    };
    const { model, requests } = fakeReranker();
    const wrapper = new SearchCrossEncoderWrapper(
      search.model === 'baseline'
        ? noRerankingBaseline.loadModel()
        : reranker(model),
    );
    await wrapper.index(split.corpus, location);

    const results = await wrapper.search(split.queries, {
      ...location,
      topK: expected.top_k,
      topRanked: split.topRanked,
    });

    assert.deepEqual(
      {
        requests,
        results: [...results].map(([query, docs]) => [query, [...docs]]),
      },
      { requests: search.requests, results: search.results },
    );
  }),
);

// The run builds each model from cross-encoder-models.ts, as the name check
// does.
const CROSS_ENCODERS_MODULE = new URL(
  '../testing/cross-encoder-models.ts',
  import.meta.url,
).href;

test('MtebScores gives each cross-encoder the main score of MTEB, and each has the name of MTEB', async (t) => {
  const scores = await mtebScoresByProvider(
    {
      metadata: {
        name: 'CrossEncoderFixture',
        description: 'The cross-encoder fixture of @zukhruf/mteb.',
        dataset: { path: join(FIXTURE, 'dataset'), revision: '1' },
        type: 'Reranking',
        category: 't2t',
        modalities: ['text'],
        evalSplits: ['test'],
        evalLangs: ['eng-Latn'],
        mainScore: 'ndcg_at_10',
      },
      models: Object.fromEntries(
        Object.keys(crossEncoders).map((model) => [
          model,
          `models.crossEncoders.${model}()`,
        ]),
      ),
      modelsModule: `export * from '${CROSS_ENCODERS_MODULE}';\n`,
    },
    { signal: t.signal },
  );

  // MTEB rounds the mean of ndcg_at_10 to 5 digits.
  assert.deepEqual(
    expected.evaluations.map(({ model }) => [
      crossEncoders[model]().mtebModelMeta.name,
      pythonRound(scores.get(model)?.['main_score'] ?? Number.NaN, 5),
    ]),
    expected.evaluations.map(({ name, main_score }) => [name, main_score]),
  );
});

void test.each(expected.evaluations, (evaluation) =>
  test(`a provider over the ${evaluation.model} answers each query of a reranking task with the scores of its candidates that mteb.evaluate predicts, in its order`, async () => {
    const [, [, [[, predictions]]]] = evaluation.predictions;
    const provider = new RetrievalProvider({
      task: new CrossEncoderFixture(),
      model: () => crossEncoders[evaluation.model](),
    });

    const answers = new Map<string, unknown>();
    for (const [queryId] of predictions)
      answers.set(
        queryId,
        JSON.parse((await provider.callApi('', { vars: { queryId } })).output),
      );

    assert.deepEqual(
      answers,
      new Map(
        predictions.map(([queryId, pairs]) => [
          queryId,
          pairs.map(([id, score]) => ({ id, score })),
        ]),
      ),
    );
  }),
);

test('a model without a score for its document throws, where MTEB scores the pair 0', async () => {
  const model: RerankingModelV4 = {
    specificationVersion: 'v4',
    provider: 'test',
    modelId: 'test/empty',
    async doRerank() {
      return { ranking: [] };
    },
  };
  const provider = new RetrievalProvider({
    task: new CrossEncoderFixture(),
    model: () => new AiSdkReranker({ model }),
  });

  await assert.rejects(
    provider.callApi('Which animals sleep?', { vars: { queryId: 'q1' } }),
    new Error('Incomplete ranking from server: expected 1 score, got 0.'),
  );
});

// The cross-encoder fixture without the candidates of its queries.
class UnrankedCrossEncoderFixture extends CrossEncoderFixture {
  protected override async loadSplits(): Promise<
    Map<string, Map<string, RetrievalSplitData>>
  > {
    const subsets = await super.loadSplits();
    return new Map(
      [...subsets].map(([subset, splits]) => [
        subset,
        new Map(
          [...splits].map(([split, data]) => [
            split,
            { ...data, topRanked: null },
          ]),
        ),
      ]),
    );
  }
}

test('a cross-encoder throws on a task without candidates, as MTEB raises', async () => {
  const provider = new RetrievalProvider({
    task: new UnrankedCrossEncoderFixture(),
    model: () => reranker(fakeReranker().model),
  });

  await assert.rejects(
    provider.callApi('Which animals sleep?', { vars: { queryId: 'q1' } }),
    new Error(
      'CrossEncoder search requires top_ranked documents for reranking.',
    ),
  );
});
