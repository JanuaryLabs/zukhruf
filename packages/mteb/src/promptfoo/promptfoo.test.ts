import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { TemporaryFiles } from '@zukhruf/fs';
import { PromptfooFolder } from '@zukhruf/testing/promptfoo';

import { pythonFloat, pythonRound } from '../dependencies/python.ts';
import { AbsTaskRetrieval, TaskMetadata } from '../index.ts';
import {
  MtebScores,
  type RetrievalProvider,
  retrievalScoreNames,
} from './index.ts';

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

// What Python MTEB 2.26.28 gave the fixture (its generate.py): the score
// dict of mteb.evaluate, with a float that JSON cannot hold as a string, and
// the measures of each query in MTEB's evaluation: pytrec_eval 0.5.11's ndcg,
// map, recall, P and success and MTEB's MRR, by MTEB's score keys.
const expected: {
  readonly scores: Readonly<Record<string, number | string>>;
  readonly per_query: readonly [string, Readonly<Record<string, number>>][];
} = JSON.parse(readFileSync(join(FOLDER, 'expected.json'), 'utf8'));

const FILES = {
  'package.json': '{"type":"module"}',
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
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: FILES,
  });

  // Act
  const summary = await folder.eval([], { signal: t.signal });

  // Assert
  assert.deepEqual(
    new Map(
      summary.results.map((result) => [
        String(result.vars['queryId']),
        result.namedScores,
      ]),
    ),
    new Map(expected.per_query),
  );
});

// MTEB rounds these means to 5 digits (parseMetricsFromScores), and so its
// main_score when the main score is one of them; it keeps the means of MRR
// and the nAUCs as they are.
const ROUNDED = /^(?:ndcg|map|recall|precision|hit_rate)_at_\d+$|^accuracy$/u;

test("MtebScores gives the score dict of MTEB's evaluate from the rows of a promptfoo run", async (t) => {
  // Arrange
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: FILES,
  });
  const summary = await folder.eval([], { signal: t.signal });
  const task = new Bm25Fixture();

  // Act
  const scores = MtebScores.from(summary.results, task);

  // Assert: MTEB writes its version beside the scores of each subset.
  const { mteb_version: _version, ...mteb } = expected.scores;
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(scores).map(([key, value]) => [
        key,
        ROUNDED.test(key === 'main_score' ? task.metadata.mainScore : key)
          ? pythonRound(value, 5)
          : value,
      ]),
    ),
    Object.fromEntries(
      Object.entries(mteb).map(([key, value]) => [
        key,
        // Python writes a float that JSON cannot hold as nan, inf or -inf.
        typeof value === 'number' ? value : pythonFloat(value),
      ]),
    ),
  );
});

// 7 documents and 2 queries. The text of each is its vector, and the model
// scores with the dot product: the scores of q1 tie at the top, between d1 and
// d3, and those of q2 do not.
const SKIP_FIRST_FOLDER = join(
  import.meta.dirname,
  'fixtures/skip-first-result',
);

// What Python MTEB 2.26.28 gave the fixture (its generate.py): the measures of
// each query in MTEB's evaluation of the task with skip_first_result, by
// MTEB's score keys, for the search of SearchEncoderWrapper in chunks of
// corpus_chunk_size documents; and the run that MTEB scores after it drops the
// first result of each query, in the order of MTEB's dict.
const skipFirstExpected: {
  readonly corpus_chunk_size: number;
  readonly per_query: readonly [string, Readonly<Record<string, number>>][];
  readonly scored: readonly [string, readonly [string, number][]][];
} = JSON.parse(readFileSync(join(SKIP_FIRST_FOLDER, 'expected.json'), 'utf8'));

const SKIP_FIRST_FILES = {
  'package.json': '{"type":"module"}',
  'task.ts': `import { AbsTaskRetrieval, TaskMetadata } from '${source('../index.ts')}';

export class SkipFirstResultFixture extends AbsTaskRetrieval {
  override skipFirstResult = true;

  constructor() {
    super({
      metadata: new TaskMetadata({
        name: 'SkipFirstResultFixture',
        description: 'The skip_first_result fixture of @zukhruf/mteb.',
        dataset: { path: ${JSON.stringify(SKIP_FIRST_FOLDER)}, revision: '1' },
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
`,
  'provider.ts': `import { AiSdkEncoder, ModelMeta, SearchEncoderWrapper } from '${source('../index.ts')}';
import { RetrievalProvider } from '${source('./index.ts')}';
import { SkipFirstResultFixture } from './task.ts';

// The model of generate.py: the text "9 2" is the vector [9, 2].
const coordinates = {
  specificationVersion: 'v4',
  provider: 'test',
  modelId: 'coordinates',
  maxEmbeddingsPerCall: undefined,
  supportsParallelCalls: true,
  async doEmbed({ values }) {
    return {
      embeddings: values.map((value) => value.trim().split(/\\s+/u).map(Number)),
      usage: { tokens: values.length },
      warnings: [],
    };
  },
};

export default RetrievalProvider.of({
  task: new SkipFirstResultFixture(),
  model: () =>
    new SearchEncoderWrapper(
      new AiSdkEncoder({
        model: coordinates,
        modelMeta: ModelMeta.createEmpty({ name: 'test/coordinates', revision: '1', similarityFnName: 'dot' }),
      }),
      { corpusChunkSize: ${skipFirstExpected.corpus_chunk_size} },
    ),
});
`,
  'tests.ts': `import { retrievalTests } from '${source('./index.ts')}';
import { SkipFirstResultFixture } from './task.ts';

export default () => retrievalTests(new SkipFirstResultFixture());
`,
  'promptfooconfig.ts': FILES['promptfooconfig.ts'],
};

test('a promptfoo run of a task that skips the first result drops the best document of each query, of a tie the one its search lists first, as MTEB does', async (t) => {
  // Arrange
  await using folder = await PromptfooFolder.create({
    environment: process.env,
    files: SKIP_FIRST_FILES,
  });

  // Act
  const summary = await folder.eval([], { signal: t.signal });

  // Assert
  assert.deepEqual(
    new Map(
      summary.results.map((result) => [
        String(result.vars['queryId']),
        result.namedScores,
      ]),
    ),
    new Map(skipFirstExpected.per_query),
  );
});

test('a provider of a task that skips the first result answers each query with the run that MTEB scores after it drops the best document, of a tie the one its search lists first', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('mteb-promptfoo-', {
    files: SKIP_FIRST_FILES,
  });
  const { default: Provider }: { default: new () => RetrievalProvider } =
    await import(pathToFileURL(join(folder.path, 'provider.ts')).href);
  const provider = new Provider();

  // Act
  const queryIds = readFileSync(
    join(SKIP_FIRST_FOLDER, 'queries.jsonl'),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => String(JSON.parse(line)._id));
  const answers = [];
  for (const queryId of queryIds) {
    const { output } = await provider.callApi('', { vars: { queryId } });
    answers.push([queryId, JSON.parse(output)]);
  }

  // Assert
  assert.deepEqual(
    answers,
    skipFirstExpected.scored.map(([queryId, documents]) => [
      queryId,
      documents.map(([id, score]) => ({ id, score })),
    ]),
  );
});
