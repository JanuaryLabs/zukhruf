import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';

import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

import { pythonRound } from '../dependencies/python.ts';
import { calculateRetrievalScores } from '../evaluators/retrieval-metrics.ts';
import { AbsTaskRetrieval, TaskMetadata, bm25S, evaluate } from '../index.ts';
import { MtebScores, retrievalScoreNames } from './index.ts';

// The BM25 fixture: 40 documents, 20 queries, each with qrels.
const FOLDER = join(
  import.meta.dirname,
  '../models/model-implementations/fixtures/bm25',
);

const source = (path: string) => new URL(path, import.meta.url).href;

const TASK = `import { AbsTaskRetrieval, TaskMetadata } from '${source('../index.ts')}';

export class Bm25Fixture extends AbsTaskRetrieval {
  constructor() {
    super({
      metadata: new TaskMetadata({
        name: 'Bm25Fixture',
        description: 'The BM25 fixture of @zukhruf/mteb.',
        dataset: { path: ${JSON.stringify(FOLDER)}, revision: '1' },
        type: 'Retrieval',
        category: 't2t',
        modalities: ['text'],
        evalSplits: ['test'],
        evalLangs: ['eng-Latn'],
        mainScore: 'ndcg_at_10',
      }),
    });
  }
}
`;

class Bm25Fixture extends AbsTaskRetrieval {
  constructor() {
    super({
      metadata: new TaskMetadata({
        name: 'Bm25Fixture',
        description: 'The BM25 fixture of @zukhruf/mteb.',
        dataset: { path: FOLDER, revision: '1' },
        type: 'Retrieval',
        category: 't2t',
        modalities: ['text'],
        evalSplits: ['test'],
        evalLangs: ['eng-Latn'],
        mainScore: 'ndcg_at_10',
      }),
    });
  }
}

// MTEB's score of each query, by its score key: the run of one search of
// all queries, as MTEB's evaluation searches, scored by mteb's port of
// pytrec_eval and MTEB's MRR.
async function mtebScores(): Promise<
  Map<string, Readonly<Record<string, number | undefined>>>
> {
  const task = new Bm25Fixture();
  await task.loadData();
  const split = task.dataset?.get('default')?.get('test');
  assert.ok(split);
  const location = {
    taskMetadata: task.metadata,
    hfSplit: 'test',
    hfSubset: 'default',
    encodeKwargs: {},
  };
  const model = bm25S.loadModel();
  await model.index(split.corpus, location);
  const run = await model.search(split.queries, {
    ...location,
    topK: task.topK,
    topRanked: null,
  });
  return new Map(
    [...run].map(([query, scores]) => {
      const qrels = new Map([
        [query, split.relevantDocs.get(query) ?? new Map()],
      ]);
      const scored = calculateRetrievalScores(
        new Map([[query, scores]]),
        qrels,
        task.kValues,
      );
      const trec = scored.allScores.get(query) ?? {};
      return [
        query,
        Object.fromEntries(
          task.kValues.flatMap((k) => [
            [`ndcg_at_${k}`, trec[`ndcg_cut_${k}`]],
            [`map_at_${k}`, trec[`map_cut_${k}`]],
            [`recall_at_${k}`, trec[`recall_${k}`]],
            [`precision_at_${k}`, trec[`P_${k}`]],
            [`hit_rate_at_${k}`, trec[`success_${k}`]],
            [`mrr_at_${k}`, scored.mrr[`MRR@${k}`]],
          ]),
        ),
      ];
    }),
  );
}

const FILES = {
  'task.ts': TASK,
  'provider.ts': `import { bm25S } from '${source('../index.ts')}';
import { RetrievalProvider } from '${source('./index.ts')}';
import { Bm25Fixture } from './task.ts';

export default RetrievalProvider.of({ task: new Bm25Fixture(), model: () => bm25S.loadModel() });
`,
  'tests.ts': `import { retrievalTests } from '${source('./index.ts')}';
import { Bm25Fixture } from './task.ts';

export default () => retrievalTests(new Bm25Fixture());
`,
  'promptfooconfig.ts': `import { retrievalScoreNames, scorers } from '${source('./index.ts')}';

export default {
  prompts: ['{{query}}'],
  providers: ['file://provider.ts'],
  defaultTest: { assert: scorers.assert(...retrievalScoreNames) },
  tests: 'file://tests.ts',
};
`,
};

test("a promptfoo run of a retrieval task gives each query the scores that MTEB's evaluation gives it", async (t) => {
  // Arrange
  await using folder = await PromptfooFolder.create({ files: FILES });

  // Act
  const summary = await folder.eval([], { signal: t.signal });

  // Assert
  const expected = await mtebScores();
  const pick = (scores: Readonly<Record<string, number | undefined>>) =>
    Object.fromEntries(retrievalScoreNames.map((name) => [name, scores[name]]));
  assert.deepEqual(
    new Map(
      summary.results.map((result) => [
        String(result.vars['queryId']),
        pick(result.namedScores),
      ]),
    ),
    new Map([...expected].map(([query, scores]) => [query, pick(scores)])),
  );
});

// MTEB rounds these means to 5 digits (parseMetricsFromScores), and so its
// main_score when the main score is one of them; it keeps the means of MRR
// and the nAUCs as they are.
const ROUNDED = /^(?:ndcg|map|recall|precision|hit_rate)_at_\d+$|^accuracy$/u;

test("MtebScores gives the score dict of MTEB's evaluate from the rows of a promptfoo run", async (t) => {
  // Arrange
  await using folder = await PromptfooFolder.create({ files: FILES });
  const summary = await folder.eval([], { signal: t.signal });

  // Act
  const task = new Bm25Fixture();
  const scores = MtebScores.from(summary.results, task);

  // Assert
  const result = await evaluate(bm25S.loadModel(), new Bm25Fixture(), {
    cache: null,
    clock: globalThis,
  });
  // TaskResult writes the subset, its languages and the version of MTEB
  // beside the scores of each subset.
  const {
    hf_subset: _subset,
    languages: _languages,
    mteb_version: _version,
    ...expected
  } = result.taskResults[0]?.scores['test']?.[0] ?? {};
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(scores).map(([key, value]) => [
        key,
        ROUNDED.test(key === 'main_score' ? task.metadata.mainScore : key)
          ? pythonRound(value, 5)
          : value,
      ]),
    ),
    expected,
  );
});
