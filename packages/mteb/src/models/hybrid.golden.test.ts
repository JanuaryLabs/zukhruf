import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import { AbsTaskRetrieval } from '../abstasks/retrieval.ts';
import { TaskMetadata } from '../abstasks/task-metadata.ts';
import { pythonRound } from '../dependencies/python.ts';
import { hybrids } from '../testing/hybrid-models.ts';
import { mtebScoresByProvider } from '../testing/mteb-scores-by-provider.ts';
import {
  HybridSearch,
  fuseDbsf,
  fuseRelativeScoreFusion,
  fuseRrf,
} from './hybrid-wrappers.ts';
import { bm25S } from './model-implementations/bm25.ts';

// fixtures/hybrid/expected.json holds what Python MTEB 2.26.28 gave for
// fuse_rrf, fuse_dbsf and fuse_relative_score_fusion on score maps, and for
// five HybridSearch models on the folder task of the BM25 fixture, and the
// experiment names that MTEB gives the experiment arguments of a hybrid.
// fixtures/hybrid/generate.py makes it.
type Pairs = [string, number][];

type Expected = {
  readonly one_hot_dim: number;
  readonly top_ranked: Readonly<Record<string, readonly string[]>>;
  readonly fusions: readonly {
    readonly case: string;
    readonly query_scores_list: Pairs[];
    readonly weights: number[];
    readonly rrf_60: Pairs;
    readonly rrf_0: Pairs;
    readonly dbsf: Pairs;
    readonly rsf: Pairs;
  }[];
  readonly searches: readonly {
    readonly model: ModelName;
    readonly top_k: number;
    readonly rerank: boolean;
    readonly results: [string, Pairs][];
  }[];
  readonly evaluations: readonly {
    readonly model: ModelName;
    readonly name: string;
    readonly main_score: number;
  }[];
  readonly experiment_names: readonly {
    readonly case: string;
    readonly experiment_name: string;
  }[];
};

type ModelName = keyof typeof hybrids;

const expected: Expected = JSON.parse(
  readFileSync(
    join(import.meta.dirname, 'fixtures/hybrid/expected.json'),
    'utf8',
  ),
);

const BM25_FOLDER = join(
  import.meta.dirname,
  'model-implementations/fixtures/bm25',
);

// The BM25 fixture without the instruction of its query q10: the dataloader
// of an encoder rejects a column that is missing in some rows.
class FolderTask extends AbsTaskRetrieval {
  constructor() {
    super({
      metadata: new TaskMetadata({
        name: 'HybridFixture',
        description: 'The hybrid search fixture of @zukhruf/mteb.',
        dataset: { path: BM25_FOLDER, revision: '1' },
        type: 'Retrieval',
        category: 't2t',
        modalities: ['text'],
        evalSplits: ['test'],
        evalLangs: ['eng-Latn'],
        mainScore: 'ndcg_at_10',
      }),
    });
  }

  override datasetTransform(): void {
    const split = this.dataset?.get('default')?.get('test');
    assert.ok(split);
    split.queries = split.queries.map(({ id, text }) => ({ id, text }));
  }
}

void test.each(expected.fusions, (fusion) =>
  test(`the fusions of "${fusion.case}" give the scores of MTEB in the order of MTEB, to the last bit`, () => {
    const queryScoresList = fusion.query_scores_list.map(
      (pairs) => new Map(pairs),
    );

    const fused = {
      rrf_60: fuseRrf(queryScoresList, fusion.weights),
      rrf_0: fuseRrf(queryScoresList, fusion.weights, 0),
      dbsf: fuseDbsf(queryScoresList, fusion.weights),
      rsf: fuseRelativeScoreFusion(queryScoresList, fusion.weights),
    };

    assert.deepEqual(
      Object.fromEntries(
        Object.entries(fused).map(([name, scores]) => [name, [...scores]]),
      ),
      {
        rrf_60: fusion.rrf_60,
        rrf_0: fusion.rrf_0,
        dbsf: fusion.dbsf,
        rsf: fusion.rsf,
      },
    );
  }),
);

void test.each(expected.searches, (search) =>
  test(`the ${search.model} hybrid ${search.rerank ? 'reranks' : 'searches'} with topK ${search.top_k} and gives the results of MTEB, to the last bit`, async () => {
    const task = new FolderTask();
    await task.loadData();
    const split = task.dataset?.get('default')?.get('test');
    assert.ok(split);
    const location = {
      taskMetadata: task.metadata,
      hfSplit: 'test',
      hfSubset: 'default',
      encodeKwargs: {},
    };
    const model = hybrids[search.model]();
    await model.index(split.corpus, location);

    const results = await model.search(split.queries, {
      ...location,
      topK: search.top_k,
      topRanked: search.rerank
        ? new Map(Object.entries(expected.top_ranked))
        : null,
    });

    assert.deepEqual(
      [...results].map(([query, docs]) => [query, [...docs]]),
      search.results,
    );
  }),
);

// The run builds each hybrid from hybrid-models.ts, as the name check does.
const HYBRIDS_MODULE = new URL('../testing/hybrid-models.ts', import.meta.url)
  .href;

test('MtebScores gives each hybrid the main score of MTEB, and each hybrid has the name of MTEB', async (t) => {
  const scores = await mtebScoresByProvider(
    {
      metadata: {
        name: 'HybridFixture',
        description: 'The hybrid search fixture of @zukhruf/mteb.',
        dataset: { path: BM25_FOLDER, revision: '1' },
        type: 'Retrieval',
        category: 't2t',
        modalities: ['text'],
        evalSplits: ['test'],
        evalLangs: ['eng-Latn'],
        mainScore: 'ndcg_at_10',
      },
      datasetTransform:
        "const split = this.dataset.get('default').get('test'); split.queries = split.queries.map(({ id, text }) => ({ id, text }));",
      models: Object.fromEntries(
        Object.keys(hybrids).map((model) => [
          model,
          `models.hybrids.${model}()`,
        ]),
      ),
      modelsModule: `export * from '${HYBRIDS_MODULE}';\n`,
    },
    { signal: t.signal },
  );

  // MTEB rounds the mean of ndcg_at_10 to 5 digits.
  assert.deepEqual(
    expected.evaluations.map(({ model }) => [
      hybrids[model]().mtebModelMeta.name,
      pythonRound(scores.get(model)?.['main_score'] ?? Number.NaN, 5),
    ]),
    expected.evaluations.map(({ name, main_score }) => [name, main_score]),
  );
});

// The hybrid of each case of the experiment names of generate.py.
const EXPERIMENT_HYBRIDS: Record<string, () => HybridSearch> = {
  'a sub-model setting': () =>
    new HybridSearch({
      models: [bm25S.loadModel(), bm25S.loadModel({ k1: 1.2 })],
    }),
  weights: () =>
    new HybridSearch({
      models: [bm25S.loadModel(), bm25S.loadModel()],
      weights: [0.6, 0.4],
    }),
  rrf_k: () =>
    new HybridSearch({
      models: [bm25S.loadModel(), bm25S.loadModel()],
      rrfK: 10,
    }),
  sub_model_top_k: () =>
    new HybridSearch({
      models: [bm25S.loadModel(), bm25S.loadModel()],
      subModelTopK: 5,
    }),
  all: () =>
    new HybridSearch({
      models: [bm25S.loadModel({ k1: 1.2, b: 0.5 }), bm25S.loadModel()],
      weights: [0.7, 0.3],
      rrfK: 0,
      subModelTopK: 50,
    }),
};

test('a hybrid with settings that are not the defaults gets the experiment name that MTEB gives its experiment arguments', () => {
  const names = expected.experiment_names.map(({ case: name }) => {
    const make = EXPERIMENT_HYBRIDS[name];
    assert.ok(make, name);
    return { case: name, experiment_name: make().mtebModelMeta.experimentName };
  });

  assert.deepEqual(names, expected.experiment_names);
  assert.equal(names.length, Object.keys(EXPERIMENT_HYBRIDS).length);
});
