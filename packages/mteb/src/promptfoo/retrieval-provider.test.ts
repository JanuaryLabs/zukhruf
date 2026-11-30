import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { EmbeddingModelV4 } from '@ai-sdk/provider';

import { TemporaryFiles } from '@zukhruf/fs';
import { test as parameterized } from '@zukhruf/parameterized-test';

import {
  AbsTaskRetrieval,
  AiSdkEncoder,
  ModelMeta,
  TaskMetadata,
} from '../index.ts';
import { RetrievalProvider, retrievalTests } from './index.ts';

// A folder dataset whose texts are vectors: the text "1 0" is [1, 0]. The
// corpus holds a document with the id of the query q1.
const FILES = {
  'README.md': `---
configs:
  - config_name: default
    data_files:
      - split: test
        path: qrels/test.jsonl
  - config_name: corpus
    data_files:
      - split: corpus
        path: corpus.jsonl
  - config_name: queries
    data_files:
      - split: queries
        path: queries.jsonl
---
`,
  'corpus.jsonl': [
    { _id: 'q1', title: '', text: '1 0' },
    { _id: 'd1', title: '', text: '1 0' },
    { _id: 'd2', title: '', text: '0 1' },
    { _id: 'd3', title: '', text: '1 1' },
    { _id: 'd4', title: '', text: '0.123456789 0.987654321' },
  ]
    .map((row) => JSON.stringify(row))
    .join('\n'),
  'queries.jsonl': [
    { _id: 'q1', text: '1 0' },
    { _id: 'q2', text: '0 1' },
    { _id: 'q3', text: '1 1' },
  ]
    .map((row) => JSON.stringify(row))
    .join('\n'),
  'qrels/test.jsonl': [
    { 'query-id': 'q1', 'corpus-id': 'd1', score: 1 },
    { 'query-id': 'q2', 'corpus-id': 'd2', score: 2 },
    { 'query-id': 'q3', 'corpus-id': 'd3', score: 0 },
  ]
    .map((row) => JSON.stringify(row))
    .join('\n'),
};

class VectorTask extends AbsTaskRetrieval {
  constructor(path: string) {
    super({
      metadata: new TaskMetadata({
        name: 'VectorFixture',
        description: 'A folder dataset of vectors.',
        dataset: { path, revision: '1' },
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

// A task whose dataset transform drops the judged documents of q2.
class UnjudgedQ2Task extends VectorTask {
  override datasetTransform(): void {
    const data = this.dataset?.get('default')?.get('test');
    assert.ok(data);
    data.relevantDocs = new Map(
      [...data.relevantDocs].map(([query, documents]) => [
        query,
        query === 'q2' ? new Map() : documents,
      ]),
    );
  }
}

// An encoder whose embedding of a text is its numbers, and the texts it
// embedded.
function vectorEncoder(): { encoder: AiSdkEncoder; embedded: string[] } {
  const embedded: string[] = [];
  const model: EmbeddingModelV4 = {
    specificationVersion: 'v4',
    provider: 'test',
    modelId: 'vectors',
    maxEmbeddingsPerCall: undefined,
    supportsParallelCalls: true,
    async doEmbed({ values }) {
      embedded.push(...values);
      return {
        embeddings: values.map((value) => value.split(' ').map(Number)),
        usage: { tokens: values.length },
        warnings: [],
      };
    },
  };
  return {
    encoder: new AiSdkEncoder({
      model,
      modelMeta: ModelMeta.createEmpty({
        name: 'test/vectors',
        revision: '1',
        similarityFnName: 'dot',
      }),
    }),
    embedded,
  };
}

type Answer = readonly { readonly id: string; readonly score: number }[];

function byId(output: string): Answer {
  const answer: Answer = JSON.parse(output);
  return answer.toSorted((left, right) => left.id.localeCompare(right.id));
}

test('retrievalTests gives one test for each query, with its text, its id and its qrels as an object of grades, a grade 0 included', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('mteb-promptfoo-', {
    files: FILES,
  });

  // Act
  const tests = await retrievalTests(new VectorTask(folder.path));

  // Assert
  assert.deepEqual(tests, [
    { vars: { query: '1 0', queryId: 'q1', expected: { d1: 1 } } },
    { vars: { query: '0 1', queryId: 'q2', expected: { d2: 2 } } },
    { vars: { query: '1 1', queryId: 'q3', expected: { d3: 0 } } },
  ]);
});

test('retrievalTests gives no test for a query with no judged document, as MTEB evaluates only queries with qrels', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('mteb-promptfoo-', {
    files: FILES,
  });

  // Act
  const tests = await retrievalTests(new UnjudgedQ2Task(folder.path));

  // Assert
  assert.deepEqual(
    tests.map(({ vars }) => vars.queryId),
    ['q1', 'q3'],
  );
});

void parameterized.each(
  [
    {
      ignoreIdenticalIds: true,
      ids: ['d1', 'd2', 'd3', 'd4'],
      name: 'drops the document with the id of the query',
    },
    {
      ignoreIdenticalIds: false,
      ids: ['d1', 'd2', 'd3', 'd4', 'q1'],
      name: 'keeps the document with the id of the query',
    },
  ],
  ({ ignoreIdenticalIds, ids, name }) =>
    test(`a task with ignoreIdenticalIds ${String(ignoreIdenticalIds)} ${name}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory(
        'mteb-promptfoo-',
        { files: FILES },
      );
      const task = new VectorTask(folder.path);
      task.ignoreIdenticalIds = ignoreIdenticalIds;
      const Provider = RetrievalProvider.of({
        task,
        model: () => vectorEncoder().encoder,
      });

      // Act
      const { output } = await new Provider().callApi('1 0', {
        vars: { queryId: 'q1' },
      });

      // Assert
      assert.deepEqual(
        byId(output).map(({ id }) => id),
        ids,
      );
    }),
);

test('a provider encodes the corpus once and answers each query from it with the exact scores', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('mteb-promptfoo-', {
    files: FILES,
  });
  const { encoder, embedded } = vectorEncoder();
  const Provider = RetrievalProvider.of({
    task: new VectorTask(folder.path),
    model: () => encoder,
  });
  const provider = new Provider();

  // Act
  const first = await provider.callApi('1 0', { vars: { queryId: 'q1' } });
  const second = await provider.callApi('0 1', { vars: { queryId: 'q2' } });

  // Assert
  assert.deepEqual(byId(second.output), [
    { id: 'd1', score: 0 },
    { id: 'd2', score: 1 },
    { id: 'd3', score: 1 },
    { id: 'd4', score: Math.fround(0.987654321) },
    { id: 'q1', score: 0 },
  ]);
  assert.deepEqual(byId(first.output), [
    { id: 'd1', score: 1 },
    { id: 'd2', score: 0 },
    { id: 'd3', score: 1 },
    { id: 'd4', score: Math.fround(0.123456789) },
    { id: 'q1', score: 1 },
  ]);
  assert.deepEqual(embedded.toSorted(), [
    '0 1',
    '0 1',
    '0.123456789 0.987654321',
    '1 0',
    '1 0',
    '1 0',
    '1 1',
  ]);
});
