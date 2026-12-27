import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parquetMetadata, parquetReadObjects } from 'hyparquet';
import { parse } from 'yaml';

import { DirFileSystem, TemporaryFiles } from '@zukhruf/fs';
import { DatasetCard, DatasetRepository } from '@zukhruf/hugging-face';
import { test } from '@zukhruf/parameterized-test';

import { isJsonObject } from '../json/is-json-object.ts';
import { lines } from '../testing/lines.ts';
import {
  type Corpus,
  HfDatasetLayout,
  JsonQrels,
  MemoryCorpus,
  Qrels,
  type SplitData,
  TestCollection,
  Topics,
  TopicsWithQrels,
} from './index.ts';

// mteb/scifact at d56462d0: the qrels in `default`, one corpus and one
// queries file for both splits, the scores as strings.
const SCIFACT = {
  'README.md': `---
configs:
- config_name: default
  data_files:
  - split: train
    path: qrels/train.jsonl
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
  'corpus.jsonl': lines(
    { _id: '4983', title: 'Microstructural development', text: 'Alterations' },
    {
      _id: '5836',
      title: 'Induction of myelodysplasia',
      text: 'Myelodysplastic',
    },
  ),
  'queries.jsonl': lines(
    { _id: '0', text: '0-dimensional biomaterials' },
    { _id: '1', text: '1 in 5 million in UK' },
  ),
  'qrels/train.jsonl': lines({
    'query-id': '0',
    'corpus-id': '4983',
    score: '1',
  }),
  'qrels/test.jsonl': lines({
    'query-id': '1',
    'corpus-id': '5836',
    score: '1',
  }),
};

// The configs of agent-backlog: the subsets search and similar with dev and
// test, and duplicate with test, all on one corpus.
const AGENT_BACKLOG_CONFIGS = `configs:
- config_name: search-corpus
  data_files:
  - split: corpus
    path: corpus.jsonl
- config_name: search-queries
  data_files:
  - split: queries
    path: queries.jsonl
- config_name: search-qrels
  data_files:
  - split: dev
    path: qrels/search/dev.jsonl
  - split: test
    path: qrels/search/test.jsonl
- config_name: similar-corpus
  data_files:
  - split: corpus
    path: corpus.jsonl
- config_name: similar-queries
  data_files:
  - split: queries
    path: queries.jsonl
- config_name: similar-qrels
  data_files:
  - split: dev
    path: qrels/similar/dev.jsonl
  - split: test
    path: qrels/similar/test.jsonl
- config_name: duplicate-corpus
  data_files:
  - split: corpus
    path: corpus.jsonl
- config_name: duplicate-queries
  data_files:
  - split: queries
    path: duplicate/queries.jsonl
- config_name: duplicate-qrels
  data_files:
  - split: test
    path: qrels/duplicate/test.jsonl
`;

const AGENT_BACKLOG = {
  'README.md': `---\n${AGENT_BACKLOG_CONFIGS}---\n`,
  'corpus.jsonl': lines(
    { _id: '6106', title: 'Pool', text: 'A pool of workers' },
    { _id: '6107', title: 'Mutex', text: 'A lock' },
    { _id: '6108', title: 'Election', text: 'A leader' },
  ),
  'queries.jsonl': lines(
    { _id: 'lookup-1', text: 'workers' },
    { _id: 'lookup-2', text: 'lock' },
    { _id: 'lookup-3', text: 'like the pool' },
    { _id: 'lookup-4', text: 'like the mutex' },
  ),
  'duplicate/queries.jsonl': lines({ _id: 'item-1', text: 'Leader election' }),
  'qrels/search/dev.jsonl': lines({
    'query-id': 'lookup-1',
    'corpus-id': '6106',
    score: 1,
  }),
  'qrels/search/test.jsonl': lines({
    'query-id': 'lookup-2',
    'corpus-id': '6107',
    score: 1,
  }),
  'qrels/similar/dev.jsonl': lines({
    'query-id': 'lookup-3',
    'corpus-id': '6106',
    score: 1,
  }),
  'qrels/similar/test.jsonl': lines({
    'query-id': 'lookup-4',
    'corpus-id': '6107',
    score: 1,
  }),
  'qrels/duplicate/test.jsonl': lines({
    'query-id': 'item-1',
    'corpus-id': '6108',
    score: 1,
  }),
};

const AGENT_BACKLOG_CORPUS = new Map([
  ['6106', { title: 'Pool', text: 'A pool of workers' }],
  ['6107', { title: 'Mutex', text: 'A lock' }],
  ['6108', { title: 'Election', text: 'A leader' }],
]);

// The documents of a corpus in its order, which a test compares.
const documents = (corpus: Corpus) => Array.fromAsync(corpus);

// The grades of the qrels as ranx's JSON, which a test compares.
const grades = (qrels: Qrels): unknown =>
  JSON.parse(new JsonQrels().stringify(qrels));

// The rows of a parquet file that write wrote, as hyparquet reads them.
const rowsOf = async (path: string) =>
  parquetReadObjects({ file: (await readFile(path)).buffer });

// The schema of a parquet file, each element with only the keys it sets.
const schemaOf = async (path: string) =>
  parquetMetadata((await readFile(path)).buffer).schema.map((element) =>
    Object.fromEntries(
      Object.entries(element).filter(([, value]) => value !== undefined),
    ),
  );

void test.each(
  [
    {
      layout: new HfDatasetLayout({ split: 'test' }),
      json: '{"format":"hf","split":"test"}',
    },
    {
      layout: new HfDatasetLayout({ subset: 'search', split: 'dev' }),
      json: '{"format":"hf","subset":"search","split":"dev"}',
    },
  ],
  ({ layout, json }) =>
    test(`JSON.stringify of an HfDatasetLayout gives ${json}`, () => {
      // Act
      const described = JSON.stringify(layout);

      // Assert
      assert.equal(described, json);
    }),
);

void test('read of SciFact (mteb/scifact) with no subset gives the shared corpus, the qrels of the default config for the split, and the queries that they judge, with a score string as its number', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('scifact-', {
    files: SCIFACT,
  });

  // Act
  const read = await new HfDatasetLayout({ split: 'test' }).read(
    new DirFileSystem(folder.path),
  );

  // Assert
  assert.deepEqual(await documents(read.corpus), [
    ['4983', { title: 'Microstructural development', text: 'Alterations' }],
    ['5836', { title: 'Induction of myelodysplasia', text: 'Myelodysplastic' }],
  ]);
  assert.deepEqual(read.queries, new Map([['1', '1 in 5 million in UK']]));
  assert.deepEqual(grades(read.qrels), { '1': { '5836': 1 } });
});

void test('readTopics of SciFact (mteb/scifact) with no qrels config and no qrels files gives the shared corpus and every query', async () => {
  // Arrange
  const {
    'qrels/train.jsonl': _train,
    'qrels/test.jsonl': _test,
    ...topics
  } = SCIFACT;
  await using folder = await new TemporaryFiles().directory('topics-', {
    files: {
      ...topics,
      'README.md': SCIFACT['README.md'].replace(
        /- config_name: default\n(?:.*\n){5}/,
        '',
      ),
    },
  });

  // Act
  const read = await new HfDatasetLayout({ split: 'test' }).readTopics(
    new DirFileSystem(folder.path),
  );

  // Assert
  assert.deepEqual(
    { ...read, corpus: await documents(read.corpus) },
    {
      corpus: [
        ['4983', { title: 'Microstructural development', text: 'Alterations' }],
        [
          '5836',
          { title: 'Induction of myelodysplasia', text: 'Myelodysplastic' },
        ],
      ],
      queries: new Map([
        ['0', '0-dimensional biomaterials'],
        ['1', '1 in 5 million in UK'],
      ]),
    },
  );
});

void test.each(
  [
    {
      subset: 'search',
      split: 'dev',
      queries: [['lookup-1', 'workers']],
      qrels: { 'lookup-1': { '6106': 1 } },
    },
    {
      subset: 'similar',
      split: 'test',
      queries: [['lookup-4', 'like the mutex']],
      qrels: { 'lookup-4': { '6107': 1 } },
    },
    {
      subset: 'duplicate',
      split: 'test',
      queries: [['item-1', 'Leader election']],
      qrels: { 'item-1': { '6108': 1 } },
    },
  ],
  ({ subset, split, queries, qrels }) =>
    test(`read of agent-backlog's subset ${subset} and split ${split} gives the shared corpus and the queries and qrels of its <subset>- configs`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('backlog-', {
        files: AGENT_BACKLOG,
      });

      // Act
      const read = await new HfDatasetLayout({ subset, split }).read(
        new DirFileSystem(folder.path),
      );

      // Assert
      assert.deepEqual(await documents(read.corpus), [...AGENT_BACKLOG_CORPUS]);
      assert.deepEqual(
        read.queries,
        new Map(queries.map(([id = '', text = '']) => [id, text])),
      );
      assert.deepEqual(grades(read.qrels), qrels);
    }),
);

void test("read of a split that a config lacks takes the config's only split, as MTEB's _get_split does: the subset duplicate has only test, so its dev reads test", async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('only-', {
    files: AGENT_BACKLOG,
  });

  // Act
  const read = await new HfDatasetLayout({
    subset: 'duplicate',
    split: 'dev',
  }).read(new DirFileSystem(folder.path));

  // Assert
  assert.deepEqual(read.queries, new Map([['item-1', 'Leader election']]));
  assert.deepEqual(grades(read.qrels), { 'item-1': { '6108': 1 } });
});

void test('read with no subset takes the config qrels when the card has no default, and the config query over queries, as MTEB does', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('names-', {
    files: {
      'README.md': `---
configs:
- config_name: corpus
  data_files: corpus.jsonl
- config_name: queries
  data_files: queries.jsonl
- config_name: query
  data_files: query.jsonl
- config_name: qrels
  data_files:
  - split: test
    path: qrels.jsonl
---
`,
      'corpus.jsonl': lines({ _id: 'd1', text: 'x' }),
      'queries.jsonl': lines({ _id: 'q1', text: 'from queries' }),
      'query.jsonl': lines({ _id: 'q1', text: 'from query' }),
      'qrels.jsonl': lines({ 'query-id': 'q1', 'corpus-id': 'd1', score: 2 }),
    },
  });

  // Act
  const read = await new HfDatasetLayout({ split: 'test' }).read(
    new DirFileSystem(folder.path),
  );

  // Assert
  assert.deepEqual(read.queries, new Map([['q1', 'from query']]));
  assert.deepEqual(grades(read.qrels), { q1: { d1: 2 } });
});

void test('read takes an id from _id or from id (MTEB v2), and a number id, in the rows and in the qrels, as its string', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('ids-', {
    files: {
      'README.md': SCIFACT['README.md'],
      'corpus.jsonl': lines(
        { id: 7, text: 'by id' },
        { _id: 'd2', text: 'by _id' },
      ),
      'queries.jsonl': lines({ id: 1, text: 'one' }),
      'qrels/train.jsonl': SCIFACT['qrels/train.jsonl'],
      'qrels/test.jsonl': lines({ 'query-id': 1, 'corpus-id': 7, score: 1 }),
    },
  });

  // Act
  const read = await new HfDatasetLayout({ split: 'test' }).read(
    new DirFileSystem(folder.path),
  );

  // Assert
  assert.deepEqual(await documents(read.corpus), [
    ['7', { title: undefined, text: 'by id' }],
    ['d2', { title: undefined, text: 'by _id' }],
  ]);
  assert.deepEqual(read.queries, new Map([['1', 'one']]));
  assert.deepEqual(grades(read.qrels), { '1': { '7': 1 } });
});

void test.each(
  [
    {
      name: 'a subset that the card has no config for',
      layout: new HfDatasetLayout({ subset: 'nope', split: 'test' }),
      files: AGENT_BACKLOG,
      error:
        /^RefusedDataError: README\.md: the card has no config "nope-corpus"; its configs are search-corpus, search-queries, search-qrels, similar-corpus/,
    },
    {
      name: 'no default and no qrels config',
      layout: new HfDatasetLayout({ split: 'test' }),
      files: {
        ...SCIFACT,
        'README.md': SCIFACT['README.md'].replace('default', 'judgments'),
      },
      error:
        /^RefusedDataError: README\.md: the card has no config "default" or "qrels" for the qrels; its configs are judgments, corpus, queries$/,
    },
    {
      name: 'a split that the config lacks, which has more than one split',
      layout: new HfDatasetLayout({ subset: 'search', split: 'train' }),
      files: AGENT_BACKLOG,
      error:
        /^RefusedDataError: README\.md: the config "search-qrels" has no split "train", and more than one split: dev, test$/,
    },
    {
      name: 'a glob that matches no file',
      layout: new HfDatasetLayout({ split: 'test' }),
      files: {
        ...SCIFACT,
        'README.md': SCIFACT['README.md'].replace(
          'qrels/test.jsonl',
          'qrels/test-*',
        ),
      },
      error:
        /^RefusedDataError: The split "test" of the config "default" names "qrels\/test-\*", which matches no data file$/,
    },
    {
      name: 'a file that is not in the folder',
      layout: new HfDatasetLayout({ split: 'test' }),
      files: {
        ...SCIFACT,
        'README.md': SCIFACT['README.md'].replace(
          'qrels/test.jsonl',
          'qrels/gone.jsonl',
        ),
      },
      error:
        /^RefusedDataError: The split "test" of the config "default" names "qrels\/gone\.jsonl", which matches no data file$/,
    },
    {
      name: 'a config whose two paths match no file',
      layout: new HfDatasetLayout({ split: 'test' }),
      files: {
        ...SCIFACT,
        'README.md': SCIFACT['README.md']
          .replace('qrels/train.jsonl', 'qrels/lost.jsonl')
          .replace('qrels/test.jsonl', 'qrels/gone.jsonl'),
      },
      error:
        /^RefusedDataError: The split "train" of the config "default" names "qrels\/lost\.jsonl", which matches no data file; The split "test" of the config "default" names "qrels\/gone\.jsonl", which matches no data file$/,
    },
    {
      name: 'a config with no data_files whose files the search cannot place',
      layout: new HfDatasetLayout({ split: 'test' }),
      files: {
        ...SCIFACT,
        'README.md': SCIFACT['README.md'].replace(
          '  data_files:\n  - split: corpus\n    path: corpus.jsonl\n',
          '',
        ),
      },
      error:
        /^RefusedDataError: The config "corpus" names no data_files, and the search of datasets leaves out corpus\.jsonl, queries\.jsonl$/,
    },
    {
      name: 'a config with no data_files whose data_dir is no supported pattern',
      layout: new HfDatasetLayout({ split: 'test' }),
      files: {
        ...SCIFACT,
        'README.md': SCIFACT['README.md'].replace(
          '  data_files:\n  - split: corpus\n    path: corpus.jsonl\n',
          '  data_dir: "[!a]"\n',
        ),
      },
      error:
        /^RefusedDataError: The config "corpus" has the data_dir "\[!a\]", which holds \[\^x\], \[!x\], \[\[:class:\]\], a backslash or a \*\* inside a part, and is not supported$/,
    },
    {
      name: 'a file that is neither JSON Lines nor parquet',
      layout: new HfDatasetLayout({ split: 'test' }),
      files: {
        ...SCIFACT,
        'README.md': SCIFACT['README.md'].replace(
          'qrels/test.jsonl',
          'qrels/test.tsv',
        ),
        'qrels/test.tsv': 'q1\td1\t1\n',
      },
      error:
        /^RefusedDataError: qrels\/test\.tsv: the file is neither JSON Lines \(\.jsonl\) nor parquet \(\.parquet\), and the split "test" of the config "default" names it$/,
    },
    {
      name: 'a split whose files have two extensions',
      layout: new HfDatasetLayout({ split: 'test' }),
      files: {
        ...SCIFACT,
        'README.md': SCIFACT['README.md'].replace(
          'path: qrels/test.jsonl',
          'path:\n    - qrels/test.jsonl\n    - qrels/more.parquet',
        ),
        'qrels/more.parquet': 'PAR1',
      },
      error:
        /^RefusedDataError: qrels\/test\.jsonl, qrels\/more\.parquet: the split "test" of the config "default" names files of the extensions \.jsonl and \.parquet, and one split is read in one form$/,
    },
    {
      name: 'a card with no front matter',
      layout: new HfDatasetLayout({ split: 'test' }),
      files: { ...SCIFACT, 'README.md': '# SciFact\n' },
      error:
        /^RefusedDataError: README\.md: the card has no config "default" or "qrels" for the qrels; it names no configs$/,
    },
    {
      name: 'a folder with no README.md',
      layout: new HfDatasetLayout({ subset: 'search', split: 'test' }),
      files: { 'corpus.jsonl': SCIFACT['corpus.jsonl'] },
      error:
        /^RefusedDataError: README\.md: the card has no config "search-corpus"; it names no configs$/,
    },
  ],
  ({ name, layout, files, error }) =>
    test(`read refuses ${name} with an error that names what is wrong`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('refused-', {
        files,
      });

      // Act
      const read = layout.read(new DirFileSystem(folder.path));

      // Assert
      await assert.rejects(read, (thrown: unknown) =>
        error.test(String(thrown)),
      );
    }),
);

void test('read finds the files of a config that names no data_files by the search of datasets below its data_dir', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('search-', {
    files: {
      'README.md': `---
configs:
- config_name: corpus
  data_dir: corpus
- config_name: queries
  data_dir: queries
- config_name: default
  data_dir: qrels
---
`,
      'corpus/all.jsonl': SCIFACT['corpus.jsonl'],
      'queries/all.jsonl': SCIFACT['queries.jsonl'],
      'qrels/train.jsonl': SCIFACT['qrels/train.jsonl'],
      'qrels/test.jsonl': SCIFACT['qrels/test.jsonl'],
    },
  });

  // Act
  const read = await new HfDatasetLayout({ split: 'test' }).read(
    new DirFileSystem(folder.path),
  );

  // Assert
  assert.equal(read.corpus.size, 2);
  assert.deepEqual(read.queries, new Map([['1', '1 in 5 million in UK']]));
  assert.deepEqual(grades(read.qrels), { '1': { '5836': 1 } });
});

void test('write to a repository whose configs have a data_dir writes each file below it, which read reads back', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('data-dir-', {
    files: {
      'README.md': `---
configs:
- config_name: corpus
  data_dir: v1
  data_files: corpus.parquet
- config_name: queries
  data_dir: v1
  data_files: queries.parquet
- config_name: default
  data_dir: v1
  data_files:
  - split: test
    path: qrels/test.parquet
---
`,
    },
  });
  const collection = new TestCollection({
    corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
    queries: new Map([['lookup-1', 'workers']]),
    qrels: new Qrels(new Map([['lookup-1', new Map([['6106', 1]])]])),
    ignoreIdenticalIds: false,
  });
  const layout = new HfDatasetLayout({ split: 'test' });

  // Act
  await layout.write(collection, folder.path);

  // Assert
  const read = await layout.read(new DirFileSystem(folder.path));
  assert.deepEqual(await documents(read.corpus), [...AGENT_BACKLOG_CORPUS]);
  assert.deepEqual(read.queries, collection.queries);
  assert.deepEqual(grades(read.qrels), grades(collection.qrels));
  assert.deepEqual(
    (await readdir(folder.path, { recursive: true })).toSorted(),
    [
      'README.md',
      'v1',
      'v1/corpus.parquet',
      'v1/qrels',
      'v1/qrels/test.parquet',
      'v1/queries.parquet',
    ],
  );
});

void test('write to a repository whose README.md has no front matter adds the configs before its text', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('text-', {
    files: { 'README.md': '# SciFact\n' },
  });
  const topics = new Topics({
    corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
    queries: new Map([['lookup-1', 'workers']]),
    ignoreIdenticalIds: false,
  });

  // Act
  await new HfDatasetLayout({ split: 'test' }).write(topics, folder.path);

  // Assert
  assert.equal(
    await readFile(join(folder.path, 'README.md'), 'utf8'),
    `---
configs:
- config_name: corpus
  data_files:
  - split: corpus
    path: corpus.parquet
- config_name: queries
  data_files:
  - split: test
    path: queries/test.parquet
---
# SciFact
`,
  );
});

void test('write to a repository whose corpus config names no data_files refuses with a RangeError, and leaves the files as they were', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('no-files-', {
    files: { 'README.md': '---\nconfigs:\n- config_name: corpus\n---\n' },
  });
  const topics = new Topics({
    corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
    queries: new Map([['lookup-1', 'workers']]),
    ignoreIdenticalIds: false,
  });

  // Act
  const write = new HfDatasetLayout({ split: 'test' }).write(
    topics,
    folder.path,
  );

  // Assert
  await assert.rejects(
    write,
    /^RangeError: write changed nothing in .*: The config "corpus" of README\.md names no data_files, and write adds rows to one parquet file that the card names\. Instead, write into a new folder, or name one parquet file for each split of the config in the card \(DatasetCard\.withSplit\)$/,
  );
  assert.deepEqual(await readdir(folder.path), ['README.md']);
});

void test.each(
  [
    {
      name: 'names configs',
      yaml: 'configs:\n- config_name: corpus\n  data_files: corpus.parquet\n',
    },
    { name: 'has an empty list of configs', yaml: 'configs: []\n' },
  ],
  ({ name, yaml }) =>
    test(`write to a repository whose .huggingface.yaml ${name} refuses with a RangeError, since read would not see the configs that it merges into README.md, and leaves the files as they were`, async () => {
      // Arrange
      const files = { '.huggingface.yaml': yaml, 'README.md': '# T\n' };
      await using folder = await new TemporaryFiles().directory('yaml-', {
        files,
      });
      const topics = new Topics({
        corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
        queries: new Map([['lookup-1', 'workers']]),
        ignoreIdenticalIds: false,
      });

      // Act
      const write = new HfDatasetLayout({ split: 'test' }).write(
        topics,
        folder.path,
      );

      // Assert
      await assert.rejects(
        write,
        /^RangeError: write changed nothing in .*: \.huggingface\.yaml has configs, which take the place of those of README\.md: write merges its configs into README\.md, so the card that it writes would not be the card that is read\. Instead, move the configs of \.huggingface\.yaml into README\.md, or write into a new folder$/,
      );
      const left = await readdir(folder.path);
      assert.deepEqual(left.sort(), Object.keys(files));
      assert.equal(
        await readFile(join(folder.path, 'README.md'), 'utf8'),
        files['README.md'],
      );
    }),
);

void test('write to a repository whose .huggingface.yaml has other keys only writes the configs, which readTopics reads', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('yaml-', {
    files: { '.huggingface.yaml': 'license: mit\n' },
  });
  const layout = new HfDatasetLayout({ split: 'test' });

  // Act
  await layout.write(
    new Topics({
      corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
      queries: new Map([['lookup-1', 'workers']]),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Assert
  const read = await layout.readTopics(new DirFileSystem(folder.path));
  assert.deepEqual(read.queries, new Map([['lookup-1', 'workers']]));
});

void test.each([{ split: 'données' }, { split: 'a.b' }], ({ split }) =>
  test(`the split "${split}" is written under that name and read back, as datasets takes the name`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('split-');
    const layout = new HfDatasetLayout({ split });

    // Act
    await layout.write(
      new TestCollection({
        corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
        queries: new Map([['lookup-1', 'workers']]),
        qrels: new Qrels(new Map([['lookup-1', new Map([['6106', 2]])]])),
        ignoreIdenticalIds: false,
      }),
      folder.path,
    );

    // Assert
    const fileSystem = new DirFileSystem(folder.path);
    const written = await new DatasetRepository(fileSystem).resolve();
    assert.deepEqual(written.config('default'), {
      kind: 'resolved',
      name: 'default',
      splits: new Map([[split, [`qrels/${split}.parquet`]]]),
    });
    const read = await layout.read(fileSystem);
    assert.deepEqual(read.queries, new Map([['lookup-1', 'workers']]));
    assert.equal(read.qrels.case('lookup-1').expected.get('6106'), 2);
  }),
);

void test.each(
  [
    { name: 'with a dash', split: 'dev-small' },
    { name: 'with a space', split: 'my split' },
    { name: 'with an empty word', split: 'a..b' },
    { name: 'that is empty', split: '' },
  ],
  ({ name, split }) =>
    test(`new HfDatasetLayout refuses a split name ${name}, as Hugging Face datasets does`, () => {
      // Act
      const build = () => new HfDatasetLayout({ split });

      // Assert
      assert.throws(build, {
        name: 'RangeError',
        message: `The split "${split}" is a name that datasets does not take as the name of a split`,
      });
    }),
);

void test('write of the splits of each subset, one after another, builds the agent-backlog repository that read gives back, and keeps the configs and the text of the card', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('built-', {
    files: {
      'README.md': `---
pretty_name: agent-backlog
configs:
- config_name: duplicate-queries
  data_files:
  - split: queries
    path: duplicate/queries.parquet
- config_name: item-history
  data_files: item-history.jsonl
---
# agent-backlog
`,
    },
  });
  const collection = (
    queries: readonly (readonly [string, string])[],
    qrels: readonly (readonly [string, string])[],
  ) =>
    new TestCollection({
      corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
      queries: new Map(queries),
      qrels: new Qrels(
        new Map(
          qrels.map(([query, document]) => [query, new Map([[document, 1]])]),
        ),
      ),
      ignoreIdenticalIds: false,
    });
  const writes = [
    {
      layout: new HfDatasetLayout({ subset: 'search', split: 'dev' }),
      collection: collection([['lookup-1', 'workers']], [['lookup-1', '6106']]),
    },
    {
      layout: new HfDatasetLayout({ subset: 'search', split: 'test' }),
      collection: collection([['lookup-2', 'lock']], [['lookup-2', '6107']]),
    },
    {
      layout: new HfDatasetLayout({ subset: 'similar', split: 'dev' }),
      collection: collection(
        [['lookup-3', 'like the pool']],
        [['lookup-3', '6106']],
      ),
    },
    {
      layout: new HfDatasetLayout({ subset: 'similar', split: 'test' }),
      collection: collection(
        [['lookup-4', 'like the mutex']],
        [['lookup-4', '6107']],
      ),
    },
    {
      layout: new HfDatasetLayout({ subset: 'duplicate', split: 'test' }),
      collection: collection(
        [['item-1', 'Leader election']],
        [['item-1', '6108']],
      ),
    },
  ];

  // Act
  for (const { layout, collection: written } of writes)
    await layout.write(written, folder.path);
  const read: SplitData[] = [];
  for (const { layout } of writes)
    read.push(await layout.read(new DirFileSystem(folder.path)));

  // Assert
  const card = await readFile(join(folder.path, 'README.md'), 'utf8');
  const [, front = '', body] = card.split(/^---\n/m);
  const written: unknown = parse(front);
  const expected: unknown = parse(`configs:
- config_name: duplicate-queries
  data_files:
  - split: queries
    path: duplicate/queries.parquet
- config_name: item-history
  data_files: item-history.jsonl
- config_name: search-corpus
  data_files:
  - split: corpus
    path: corpus.parquet
- config_name: search-queries
  data_files:
  - split: queries
    path: queries.parquet
- config_name: search-qrels
  data_files:
  - split: dev
    path: qrels/search/dev.parquet
  - split: test
    path: qrels/search/test.parquet
- config_name: similar-corpus
  data_files:
  - split: corpus
    path: corpus.parquet
- config_name: similar-queries
  data_files:
  - split: queries
    path: queries.parquet
- config_name: similar-qrels
  data_files:
  - split: dev
    path: qrels/similar/dev.parquet
  - split: test
    path: qrels/similar/test.parquet
- config_name: duplicate-corpus
  data_files:
  - split: corpus
    path: corpus.parquet
- config_name: duplicate-qrels
  data_files:
  - split: test
    path: qrels/duplicate/test.parquet
`);
  // The configs of a card, by the name of each.
  const byName = (card: unknown) => {
    assert.ok(isJsonObject(card));
    assert.ok(Array.isArray(card['configs']));
    const configs: readonly unknown[] = card['configs'];
    return {
      count: configs.length,
      byName: new Map(
        configs.map((config) => {
          assert.ok(isJsonObject(config));
          return [config['config_name'], config];
        }),
      ),
    };
  };
  assert.equal(body, '# agent-backlog\n');
  assert.partialDeepStrictEqual(written, { pretty_name: 'agent-backlog' });
  assert.deepEqual(byName(written), byName(expected));
  const corpus = [
    { _id: '6106', title: 'Pool', text: 'A pool of workers' },
    { _id: '6107', title: 'Mutex', text: 'A lock' },
    { _id: '6108', title: 'Election', text: 'A leader' },
  ];
  const grade = (query: string, document: string) => [
    { 'query-id': query, 'corpus-id': document, score: 1n },
  ];
  const files = {
    'corpus.parquet': corpus,
    'queries.parquet': [
      { _id: 'lookup-1', text: 'workers' },
      { _id: 'lookup-2', text: 'lock' },
      { _id: 'lookup-3', text: 'like the pool' },
      { _id: 'lookup-4', text: 'like the mutex' },
    ],
    'qrels/search/dev.parquet': grade('lookup-1', '6106'),
    'qrels/search/test.parquet': grade('lookup-2', '6107'),
    'qrels/similar/dev.parquet': grade('lookup-3', '6106'),
    'qrels/similar/test.parquet': grade('lookup-4', '6107'),
    'duplicate/queries.parquet': [{ _id: 'item-1', text: 'Leader election' }],
    'qrels/duplicate/test.parquet': grade('item-1', '6108'),
  };
  for (const [name, rows] of Object.entries(files))
    assert.deepEqual(await rowsOf(join(folder.path, name)), rows, name);
  for (const [index, { collection: written }] of writes.entries()) {
    assert.deepEqual(
      await documents(read[index]?.corpus ?? written.corpus),
      await documents(written.corpus),
    );
    assert.deepEqual(read[index]?.queries, written.queries);
    assert.deepEqual(grades(read[index].qrels), grades(written.qrels));
  }
});

void test('write of two subsets shares one corpus.parquet and one queries.parquet, which keep the first rows as they were and gain the rows they lack, and writes each subset qrels to qrels/<subset>/<split>.parquet', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('shared-');
  const search = new TestCollection({
    corpus: new MemoryCorpus(
      new Map([
        ['6106', { title: 'Pool', text: 'A pool of workers' }],
        ['6107', { title: 'Mutex', text: 'A lock' }],
      ]),
    ),
    queries: new Map([['lookup-1', 'workers']]),
    qrels: new Qrels(new Map([['lookup-1', new Map([['6106', 1]])]])),
    ignoreIdenticalIds: false,
  });
  const similar = new TestCollection({
    corpus: new MemoryCorpus(
      new Map([
        ['6108', { title: 'Election', text: 'A leader' }],
        ['6107', { title: 'Mutex', text: 'A lock' }],
      ]),
    ),
    queries: new Map([['lookup-2', 'like the mutex']]),
    qrels: new Qrels(new Map([['lookup-2', new Map([['6107', 2]])]])),
    ignoreIdenticalIds: false,
  });

  // Act
  await new HfDatasetLayout({ subset: 'search', split: 'dev' }).write(
    search,
    folder.path,
  );
  await new HfDatasetLayout({ subset: 'similar', split: 'test' }).write(
    similar,
    folder.path,
  );

  // Assert
  assert.deepEqual(
    (await readdir(folder.path, { recursive: true })).toSorted(),
    [
      'README.md',
      'corpus.parquet',
      'qrels',
      'qrels/search',
      'qrels/search/dev.parquet',
      'qrels/similar',
      'qrels/similar/test.parquet',
      'queries.parquet',
    ],
  );
  assert.deepEqual(await rowsOf(join(folder.path, 'corpus.parquet')), [
    { _id: '6106', title: 'Pool', text: 'A pool of workers' },
    { _id: '6107', title: 'Mutex', text: 'A lock' },
    { _id: '6108', title: 'Election', text: 'A leader' },
  ]);
  assert.deepEqual(await rowsOf(join(folder.path, 'queries.parquet')), [
    { _id: 'lookup-1', text: 'workers' },
    { _id: 'lookup-2', text: 'like the mutex' },
  ]);
  assert.deepEqual(
    await rowsOf(join(folder.path, 'qrels/similar/test.parquet')),
    [{ 'query-id': 'lookup-2', 'corpus-id': '6107', score: 2n }],
  );
  const card = DatasetCard.parse(
    'README.md',
    await readFile(join(folder.path, 'README.md'), 'utf8'),
  );
  assert.deepEqual(
    ['search', 'similar'].map((subset) => [
      card.config(`${subset}-corpus`)?.patterns,
      card.config(`${subset}-queries`)?.patterns,
    ]),
    [
      [
        new Map([['corpus', ['corpus.parquet']]]),
        new Map([['queries', ['queries.parquet']]]),
      ],
      [
        new Map([['corpus', ['corpus.parquet']]]),
        new Map([['queries', ['queries.parquet']]]),
      ],
    ],
  );
  assert.deepEqual(
    card.config('search-qrels')?.patterns,
    new Map([['dev', ['qrels/search/dev.parquet']]]),
  );
});

void test('write refuses a row that the shared file holds with other fields, and leaves the files as they were', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('conflict-');
  const layout = new HfDatasetLayout({ split: 'test' });
  await layout.write(
    new TestCollection({
      corpus: new MemoryCorpus(
        new Map([
          [
            '4983',
            { title: 'Microstructural development', text: 'Alterations' },
          ],
        ]),
      ),
      queries: new Map([['0', '0-dimensional biomaterials']]),
      qrels: new Qrels(new Map([['0', new Map([['4983', 1]])]])),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );
  const corpus = join(folder.path, 'corpus.parquet');
  const before = await readFile(corpus);
  const changed = new TestCollection({
    corpus: new MemoryCorpus(
      new Map([
        ['4983', { title: 'Microstructural development', text: 'Changed' }],
        [
          '5836',
          { title: 'Induction of myelodysplasia', text: 'Myelodysplastic' },
        ],
      ]),
    ),
    queries: new Map([['1', '1 in 5 million in UK']]),
    qrels: new Qrels(new Map([['1', new Map([['5836', 1]])]])),
    ignoreIdenticalIds: false,
  });

  // Act
  const write = new HfDatasetLayout({ split: 'dev' }).write(
    changed,
    folder.path,
  );

  // Assert
  await assert.rejects(
    write,
    /^RangeError: write changed nothing in .*: corpus\.parquet holds the row "4983" with other fields: .* Instead, write the row with the fields that the file has, or write every split again, into a new folder$/,
  );
  assert.deepEqual(await readFile(corpus), before);
  assert.deepEqual(
    (await readdir(folder.path, { recursive: true })).toSorted(),
    [
      'README.md',
      'corpus.parquet',
      'qrels',
      'qrels/test.parquet',
      'queries.parquet',
    ],
  );
});

void test('write to a repository whose corpus config names a JSON Lines file refuses with a RangeError, since write adds rows to one parquet file, and leaves the files as they were', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('jsonl-', {
    files: SCIFACT,
  });
  const topics = new Topics({
    corpus: new MemoryCorpus(
      new Map([['9', { title: 'A new document', text: 'Added' }]]),
    ),
    queries: new Map([['99', 'a query with no grades yet']]),
    ignoreIdenticalIds: false,
  });

  // Act
  const write = new HfDatasetLayout({ split: 'test' }).write(
    topics,
    folder.path,
  );

  // Assert
  await assert.rejects(
    write,
    /^RangeError: write changed nothing in .*: The split "corpus" of the config "corpus" names the paths \["corpus\.jsonl"\], and write adds rows to one parquet file \(\.parquet\)\. Instead, write into a new folder, or name one parquet file for each split of the config in the card \(DatasetCard\.withSplit\)$/,
  );
  assert.equal(
    await readFile(join(folder.path, 'corpus.jsonl'), 'utf8'),
    SCIFACT['corpus.jsonl'],
  );
});

void test('write gives each file the parquet schema of its columns, so a title that every row lacks is still a string and a score an INT64, and the card declares no dataset_info and keeps its other keys', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('schema-', {
    files: { 'README.md': '---\nlicense: mit\n---\n' },
  });
  const collection = new TestCollection({
    corpus: new MemoryCorpus(
      new Map([
        ['6106', { title: undefined, text: 'A pool of workers' }],
        ['6107', { title: undefined, text: 'A lock' }],
      ]),
    ),
    queries: new Map([['lookup-1', 'workers']]),
    qrels: new Qrels(new Map([['lookup-1', new Map([['6106', 2]])]])),
    ignoreIdenticalIds: false,
  });
  const layout = new HfDatasetLayout({ subset: 'search', split: 'dev' });

  // Act
  await layout.write(collection, folder.path);

  // Assert
  const string = (name: string, repetition_type = 'REQUIRED') => ({
    name,
    type: 'BYTE_ARRAY',
    converted_type: 'UTF8',
    repetition_type,
  });
  assert.deepEqual(await schemaOf(join(folder.path, 'corpus.parquet')), [
    { name: 'root', num_children: 3 },
    string('_id'),
    string('title', 'OPTIONAL'),
    string('text'),
  ]);
  assert.deepEqual(await schemaOf(join(folder.path, 'queries.parquet')), [
    { name: 'root', num_children: 2 },
    string('_id'),
    string('text'),
  ]);
  assert.deepEqual(
    await schemaOf(join(folder.path, 'qrels/search/dev.parquet')),
    [
      { name: 'root', num_children: 3 },
      string('query-id'),
      string('corpus-id'),
      { name: 'score', type: 'INT64', repetition_type: 'REQUIRED' },
    ],
  );
  const read = await layout.read(new DirFileSystem(folder.path));
  assert.deepEqual(await documents(read.corpus), [
    ['6106', { title: undefined, text: 'A pool of workers' }],
    ['6107', { title: undefined, text: 'A lock' }],
  ]);
  assert.equal(read.qrels.case('lookup-1').expected.get('6106'), 2);
  const front: unknown = parse(
    (await readFile(join(folder.path, 'README.md'), 'utf8')).split(
      /^---\n/m,
    )[1] ?? '',
  );
  assert.deepEqual(Object.keys(front ?? {}), ['license', 'configs']);
});

void test('write of topics with no qrels writes the corpus and the queries, which readTopics reads back with every query, declares their configs in the card, and writes no qrels config and no qrels file', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('topics-');
  const layout = new HfDatasetLayout({ subset: 'search', split: 'dev' });
  const topics = new Topics({
    corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
    queries: new Map([
      ['lookup-2', 'lock'],
      ['lookup-1', 'workers'],
    ]),
    ignoreIdenticalIds: false,
  });

  // Act
  await layout.write(topics, folder.path);

  // Assert
  const read = await layout.readTopics(new DirFileSystem(folder.path));
  assert.deepEqual(
    { corpus: await documents(read.corpus), queries: read.queries },
    { corpus: [...AGENT_BACKLOG_CORPUS], queries: topics.queries },
  );
  assert.deepEqual(
    (await readdir(folder.path, { recursive: true })).toSorted(),
    [
      'README.md',
      'corpus.parquet',
      'queries',
      'queries/search',
      'queries/search/dev.parquet',
    ],
  );
  const card = DatasetCard.parse(
    'README.md',
    await readFile(join(folder.path, 'README.md'), 'utf8'),
  );
  assert.deepEqual(
    card.configs.map(({ name }) => name),
    ['search-corpus', 'search-queries'],
  );
});

void test('write of a test collection after topics of the same split adds the qrels config and file and keeps the rows of the topics, so read reads the split', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('topics-');
  const layout = new HfDatasetLayout({ subset: 'search', split: 'dev' });
  await layout.write(
    new Topics({
      corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
      queries: new Map([
        ['lookup-1', 'workers'],
        ['lookup-2', 'lock'],
      ]),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );
  const collection = new TestCollection({
    corpus: new MemoryCorpus(
      new Map([['6106', { title: 'Pool', text: 'A pool of workers' }]]),
    ),
    queries: new Map([['lookup-1', 'workers']]),
    qrels: new Qrels(new Map([['lookup-1', new Map([['6106', 1]])]])),
    ignoreIdenticalIds: false,
  });

  // Act
  await layout.write(collection, folder.path);

  // Assert
  const fileSystem = new DirFileSystem(folder.path);
  const read = await layout.read(fileSystem);
  assert.deepEqual(await documents(read.corpus), [...AGENT_BACKLOG_CORPUS]);
  assert.deepEqual(read.queries, collection.queries);
  assert.deepEqual(grades(read.qrels), grades(collection.qrels));
  assert.deepEqual(
    (await layout.readTopics(fileSystem)).queries,
    new Map([
      ['lookup-1', 'workers'],
      ['lookup-2', 'lock'],
    ]),
  );
  const card = DatasetCard.parse(
    'README.md',
    await readFile(join(folder.path, 'README.md'), 'utf8'),
  );
  assert.deepEqual(
    card.config('search-qrels')?.patterns,
    new Map([['dev', ['qrels/search/dev.parquet']]]),
  );
});

void test.each(
  [
    { name: 'a subset', subset: 'search', folder: 'queries/search' },
    { name: 'no subset', subset: undefined, folder: 'queries' },
  ],
  ({ name, subset, folder: queriesFolder }) =>
    test(`write of the topics of dev, test and train, which have no qrels, with ${name} gives each split its own queries, which readTopics reads back alone`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('apart-');
      const written = {
        dev: new Map([['lookup-1', 'workers']]),
        test: new Map([['lookup-2', 'lock']]),
        train: new Map([
          ['lookup-3', 'like the pool'],
          ['lookup-1', 'workers'],
        ]),
      };
      const layout = (split: string) =>
        new HfDatasetLayout(
          subset === undefined ? { split } : { subset, split },
        );

      // Act
      for (const [split, queries] of Object.entries(written))
        await layout(split).write(
          new Topics({
            corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
            queries,
            ignoreIdenticalIds: false,
          }),
          folder.path,
        );

      // Assert
      const fileSystem = new DirFileSystem(folder.path);
      for (const [split, queries] of Object.entries(written)) {
        const read = await layout(split).readTopics(fileSystem);
        assert.deepEqual(read.queries, queries, split);
        assert.deepEqual(await documents(read.corpus), [
          ...AGENT_BACKLOG_CORPUS,
        ]);
      }
      const card = DatasetCard.parse(
        'README.md',
        await readFile(join(folder.path, 'README.md'), 'utf8'),
      );
      assert.deepEqual(
        card.config(subset === undefined ? 'queries' : `${subset}-queries`)
          ?.patterns,
        new Map([
          ['dev', [`${queriesFolder}/dev.parquet`]],
          ['test', [`${queriesFolder}/test.parquet`]],
          ['train', [`${queriesFolder}/train.parquet`]],
        ]),
      );
    }),
);

void test('write of a test collection of test after topics of dev, which have no qrels, keeps the queries of the two splits apart', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('apart-');
  const dev = new HfDatasetLayout({ subset: 'search', split: 'dev' });
  const held = new HfDatasetLayout({ subset: 'search', split: 'test' });
  const corpus = new MemoryCorpus(AGENT_BACKLOG_CORPUS);
  await dev.write(
    new Topics({
      corpus,
      queries: new Map([['lookup-1', 'workers']]),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Act
  await held.write(
    new TestCollection({
      corpus,
      queries: new Map([['lookup-2', 'lock']]),
      qrels: new Qrels(new Map([['lookup-2', new Map([['6107', 1]])]])),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Assert
  const fileSystem = new DirFileSystem(folder.path);
  assert.deepEqual(
    (await dev.readTopics(fileSystem)).queries,
    new Map([['lookup-1', 'workers']]),
  );
  assert.deepEqual(
    (await held.readTopics(fileSystem)).queries,
    new Map([['lookup-2', 'lock']]),
  );
  const read = await held.read(fileSystem);
  assert.deepEqual(read.queries, new Map([['lookup-2', 'lock']]));
  assert.deepEqual(grades(read.qrels), { 'lookup-2': { '6107': 1 } });
});

void test('write of topics of test, which have no qrels, after a test collection of dev keeps the queries of the two splits apart, and dev still reads', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('apart-');
  const dev = new HfDatasetLayout({ subset: 'search', split: 'dev' });
  const held = new HfDatasetLayout({ subset: 'search', split: 'test' });
  const corpus = new MemoryCorpus(AGENT_BACKLOG_CORPUS);
  await dev.write(
    new TestCollection({
      corpus,
      queries: new Map([['lookup-1', 'workers']]),
      qrels: new Qrels(new Map([['lookup-1', new Map([['6106', 1]])]])),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Act
  await held.write(
    new Topics({
      corpus,
      queries: new Map([['lookup-2', 'lock']]),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Assert
  const fileSystem = new DirFileSystem(folder.path);
  assert.deepEqual(
    (await held.readTopics(fileSystem)).queries,
    new Map([['lookup-2', 'lock']]),
  );
  assert.deepEqual(
    (await dev.readTopics(fileSystem)).queries,
    new Map([['lookup-1', 'workers']]),
  );
  const read = await dev.read(fileSystem);
  assert.deepEqual(read.queries, new Map([['lookup-1', 'workers']]));
  assert.deepEqual(grades(read.qrels), { 'lookup-1': { '6106': 1 } });
});

void test('write of topics whose qrels judge only some of their queries keeps the queries that no grade marks in their own split', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('apart-');
  const dev = new HfDatasetLayout({ subset: 'search', split: 'dev' });
  const held = new HfDatasetLayout({ subset: 'search', split: 'test' });
  const partly = (queries: ReadonlyMap<string, string>, judged: string) =>
    new TopicsWithQrels({
      corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
      queries,
      qrels: new Qrels(new Map([[judged, new Map([['6106', 1]])]])),
      ignoreIdenticalIds: false,
    });
  const devQueries = new Map([
    ['lookup-1', 'workers'],
    ['lookup-2', 'lock'],
  ]);
  const testQueries = new Map([
    ['lookup-3', 'like the pool'],
    ['lookup-4', 'like the mutex'],
  ]);

  // Act
  await dev.write(partly(devQueries, 'lookup-1'), folder.path);
  await new HfDatasetLayout({ subset: 'search', split: 'train' }).write(
    new TestCollection({
      corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
      queries: new Map([['lookup-5', 'a pool']]),
      qrels: new Qrels(new Map([['lookup-5', new Map([['6106', 1]])]])),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );
  await held.write(partly(testQueries, 'lookup-3'), folder.path);

  // Assert
  const fileSystem = new DirFileSystem(folder.path);
  assert.deepEqual((await dev.readTopics(fileSystem)).queries, devQueries);
  assert.deepEqual((await held.readTopics(fileSystem)).queries, testQueries);
  assert.deepEqual(
    (await held.read(fileSystem)).queries,
    new Map([['lookup-3', 'like the pool']]),
  );
});

void test('write of topics of test to a repository whose graded dev and test share one queries file gives test its own queries, the graded ones among them, and both splits still read', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('leaves-');
  const dev = new HfDatasetLayout({ subset: 'search', split: 'dev' });
  const held = new HfDatasetLayout({ subset: 'search', split: 'test' });
  const corpus = new MemoryCorpus(AGENT_BACKLOG_CORPUS);
  const judged = (query: string, text: string) =>
    new TestCollection({
      corpus,
      queries: new Map([[query, text]]),
      qrels: new Qrels(new Map([[query, new Map([['6106', 1]])]])),
      ignoreIdenticalIds: false,
    });
  await dev.write(judged('lookup-1', 'workers'), folder.path);
  await held.write(judged('lookup-3', 'like the pool'), folder.path);

  // Act
  await held.write(
    new Topics({
      corpus,
      queries: new Map([
        ['lookup-1', 'workers'],
        ['lookup-4', 'like the mutex'],
      ]),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Assert
  const fileSystem = new DirFileSystem(folder.path);
  assert.deepEqual(
    (await held.readTopics(fileSystem)).queries,
    new Map([
      ['lookup-3', 'like the pool'],
      ['lookup-1', 'workers'],
      ['lookup-4', 'like the mutex'],
    ]),
  );
  assert.deepEqual(
    (await held.read(fileSystem)).queries,
    new Map([['lookup-3', 'like the pool']]),
  );
  assert.deepEqual(
    (await dev.read(fileSystem)).queries,
    new Map([['lookup-1', 'workers']]),
  );
  assert.deepEqual(
    (await dev.readTopics(fileSystem)).queries,
    new Map([
      ['lookup-1', 'workers'],
      ['lookup-3', 'like the pool'],
    ]),
  );
});

void test.each(
  [
    { name: 'no split has qrels', splits: ['queries'], qrels: '' },
    {
      name: 'the card names the file for each split',
      splits: ['dev', 'test'],
      qrels: '',
    },
    {
      name: 'only a subset with another queries file has qrels',
      splits: ['queries'],
      qrels: `- config_name: similar-queries
  data_files:
  - split: queries
    path: similar.parquet
- config_name: similar-qrels
  data_files:
  - split: dev
    path: qrels/search/dev.parquet
  - split: test
    path: qrels/search/test.parquet
`,
    },
    {
      name: 'only dev has qrels',
      splits: ['queries'],
      qrels: `- config_name: search-qrels
  data_files:
  - split: dev
    path: qrels/search/dev.parquet
`,
    },
  ],
  ({ name, splits, qrels }) =>
    test(`write of topics to a folder whose one queries file holds the queries of dev and test, where ${name}, refuses with a RangeError that names the folder and says to write every split again, and leaves the files as they were`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('old-');
      const layout = (split: string) =>
        new HfDatasetLayout({ subset: 'search', split });
      const corpus = new MemoryCorpus(AGENT_BACKLOG_CORPUS);
      const old = new Map([
        ['dev', 'lookup-1'],
        ['test', 'lookup-2'],
      ]);
      for (const [split, query] of old)
        await layout(split).write(
          new TestCollection({
            corpus,
            queries: new Map([[query, query]]),
            qrels: new Qrels(new Map([[query, new Map([['6106', 1]])]])),
            ignoreIdenticalIds: false,
          }),
          folder.path,
        );
      // A version before ranking ADR 0027 wrote such a card for topics.
      const card = `---
configs:
- config_name: search-corpus
  data_files:
  - split: corpus
    path: corpus.parquet
- config_name: search-queries
  data_files:
${splits.map((split) => `  - split: ${split}\n    path: queries.parquet\n`).join('')}${qrels}---
`;
      await writeFile(join(folder.path, 'README.md'), card);
      const files = async () =>
        (await readdir(folder.path, { recursive: true, withFileTypes: true }))
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name)
          .toSorted();
      const before = await files();

      // Act
      const write = layout('dev').write(
        new Topics({
          corpus,
          queries: new Map([['lookup-3', 'like the pool']]),
          ignoreIdenticalIds: false,
        }),
        folder.path,
      );

      // Assert
      await assert.rejects(write, (thrown: unknown) => {
        assert.ok(thrown instanceof RangeError);
        assert.ok(thrown.message.includes(folder.path));
        assert.match(
          thrown.message,
          /which no qrels judge.*write every split again, into a new folder$/,
        );
        return true;
      });
      assert.equal(
        await readFile(join(folder.path, 'README.md'), 'utf8'),
        card,
      );
      assert.deepEqual(await files(), before);
      for (const split of old.keys())
        assert.deepEqual(
          [
            ...(
              await layout(split).readTopics(new DirFileSystem(folder.path))
            ).queries.keys(),
          ],
          ['lookup-1', 'lookup-2'],
        );
    }),
);

void test('write of topics with some grades to a repository whose card names the qrels file of the split before it exists writes the file, and read reads the split', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('named-', {
    files: {
      'README.md': `---
configs:
- config_name: search-queries
  data_files:
  - split: queries
    path: queries.parquet
- config_name: search-qrels
  data_files:
  - split: dev
    path: qrels/search/dev.parquet
---
`,
    },
  });
  const layout = new HfDatasetLayout({ subset: 'search', split: 'dev' });
  const qrels = new Qrels(new Map([['lookup-1', new Map([['6106', 1]])]]));

  // Act
  await layout.write(
    new TopicsWithQrels({
      corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
      queries: new Map([
        ['lookup-1', 'workers'],
        ['lookup-2', 'lock'],
      ]),
      qrels,
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Assert
  const read = await layout.read(new DirFileSystem(folder.path));
  assert.deepEqual(read.queries, new Map([['lookup-1', 'workers']]));
  assert.deepEqual(grades(read.qrels), grades(qrels));
});

void test.each(
  [
    { name: 'the subset similar', other: { subset: 'similar', split: 'dev' } },
    { name: 'the configs with no subset', other: { split: 'dev' } },
  ],
  ({ name, other }) =>
    test(`write of topics to a repository whose queries file also holds the graded queries of ${name} gives the split its own queries, and every graded split still reads`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('subsets-');
      const corpus = new MemoryCorpus(AGENT_BACKLOG_CORPUS);
      const dev = new HfDatasetLayout({ subset: 'search', split: 'dev' });
      const held = new HfDatasetLayout({ subset: 'search', split: 'test' });
      const shared = new HfDatasetLayout(other);
      const collection = (query: string) =>
        new TestCollection({
          corpus,
          queries: new Map([[query, query]]),
          qrels: new Qrels(new Map([[query, new Map([['6106', 1]])]])),
          ignoreIdenticalIds: false,
        });
      await dev.write(collection('lookup-1'), folder.path);
      await shared.write(collection('lookup-2'), folder.path);

      // Act
      await held.write(
        new Topics({
          corpus,
          queries: new Map([['lookup-3', 'like the pool']]),
          ignoreIdenticalIds: false,
        }),
        folder.path,
      );

      // Assert
      const fileSystem = new DirFileSystem(folder.path);
      assert.deepEqual(
        (await held.readTopics(fileSystem)).queries,
        new Map([['lookup-3', 'like the pool']]),
      );
      assert.deepEqual(
        [...(await dev.read(fileSystem)).queries.keys()],
        ['lookup-1'],
      );
      assert.deepEqual(
        [...(await shared.read(fileSystem)).queries.keys()],
        ['lookup-2'],
      );
    }),
);

void test.each(
  [
    { name: 'that do not parse', path: 'dev.jsonl', error: /dev\.jsonl/ },
    {
      name: 'that the card names by a glob with no file',
      path: 'qrels/dev-*.parquet',
      error:
        /^RangeError: write changed nothing in \S+: The split "dev" of the config "search-qrels" names "qrels\/dev-\*\.parquet", which matches no data file\. Instead, /,
    },
    {
      name: 'that the card names by two globs with no file',
      path: '[qrels/dev-*.parquet, qrels/more-*.parquet]',
      error:
        /^RangeError: write changed nothing in \S+: The split "dev" of the config "search-qrels" names "qrels\/dev-\*\.parquet", which matches no data file; The split "dev" of the config "search-qrels" names "qrels\/more-\*\.parquet", which matches no data file\. Instead, write into a new folder, or name a file of its own for each split in the card before the first write \(DatasetCard\.withSplit\)$/,
    },
  ],
  ({ name, path, error }) =>
    test(`write of topics refuses qrels of another split ${name}, and does not take them as no qrels`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('broken-', {
        files: {
          'README.md': `---
configs:
- config_name: search-queries
  data_files:
  - split: queries
    path: queries.parquet
- config_name: search-qrels
  data_files:
  - split: dev
    path: ${path}
---
`,
          'dev.jsonl': lines({
            'query-id': 'lookup-1',
            'corpus-id': '6106',
            score: 'high',
          }),
        },
      });

      // Act
      const write = new HfDatasetLayout({
        subset: 'search',
        split: 'test',
      }).write(
        new Topics({
          corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
          queries: new Map([['lookup-2', 'lock']]),
          ignoreIdenticalIds: false,
        }),
        folder.path,
      );

      // Assert
      await assert.rejects(write, error);
    }),
);

void test('write of a test collection to a repository whose card names queries files for two other splits adds a queries split of its own', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('third-', {
    files: {
      'README.md': `---
configs:
- config_name: search-queries
  data_files:
  - split: dev
    path: gold/dev.parquet
  - split: test
    path: gold/test.parquet
---
`,
    },
  });
  const layout = (split: string) =>
    new HfDatasetLayout({ subset: 'search', split });
  const collection = (query: string) =>
    new TestCollection({
      corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
      queries: new Map([[query, 'workers']]),
      qrels: new Qrels(new Map([[query, new Map([['6106', 1]])]])),
      ignoreIdenticalIds: false,
    });
  await layout('dev').write(collection('lookup-1'), folder.path);
  await layout('test').write(collection('lookup-2'), folder.path);

  // Act
  await layout('train').write(collection('lookup-3'), folder.path);

  // Assert
  const read = await layout('train').read(new DirFileSystem(folder.path));
  assert.deepEqual(read.queries, new Map([['lookup-3', 'workers']]));
  const card = DatasetCard.parse(
    'README.md',
    await readFile(join(folder.path, 'README.md'), 'utf8'),
  );
  assert.deepEqual(
    card.config('search-queries')?.patterns,
    new Map([
      ['dev', ['gold/dev.parquet']],
      ['test', ['gold/test.parquet']],
      ['train', ['queries/search/train.parquet']],
    ]),
  );
});

void test('write of topics of dev after topics of test left the queries file that graded splits share gives dev its own queries too, and train still reads only the graded ones', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('leaves-');
  const layout = (split: string) =>
    new HfDatasetLayout({ subset: 'search', split });
  const corpus = new MemoryCorpus(AGENT_BACKLOG_CORPUS);
  for (const [split, query] of [
    ['dev', 'lookup-1'],
    ['test', 'lookup-2'],
    ['train', 'lookup-3'],
  ] as const)
    await layout(split).write(
      new TestCollection({
        corpus,
        queries: new Map([[query, query]]),
        qrels: new Qrels(new Map([[query, new Map([['6106', 1]])]])),
        ignoreIdenticalIds: false,
      }),
      folder.path,
    );
  const ungraded = (query: string) =>
    new Topics({
      corpus,
      queries: new Map([[query, query]]),
      ignoreIdenticalIds: false,
    });
  await layout('test').write(ungraded('new-test'), folder.path);

  // Act
  await layout('dev').write(ungraded('new-dev'), folder.path);

  // Assert
  const fileSystem = new DirFileSystem(folder.path);
  const ids = async (split: string) => [
    ...(await layout(split).readTopics(fileSystem)).queries.keys(),
  ];
  assert.deepEqual(await ids('dev'), ['lookup-1', 'new-dev']);
  assert.deepEqual(await ids('test'), ['lookup-2', 'new-test']);
  assert.deepEqual(await ids('train'), ['lookup-1', 'lookup-2', 'lookup-3']);
  assert.deepEqual(
    [...(await layout('train').read(fileSystem)).queries.keys()],
    ['lookup-3'],
  );
});

void test.each(
  [
    { name: 'with no data_dir', dataDir: '' },
    { name: 'below its data_dir', dataDir: '  data_dir: v1\n' },
  ],
  ({ name, dataDir }) =>
    test(`write of topics with some grades of test to a repository whose card names the qrels file of test ${name} before it exists keeps the graded queries of dev, and both splits read`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('prepared-', {
        files: {
          'README.md': `---
configs:
- config_name: search-queries
${dataDir}  data_files:
  - split: queries
    path: queries.parquet
- config_name: search-qrels
${dataDir}  data_files:
  - split: dev
    path: qrels/search/dev.parquet
  - split: test
    path: qrels/search/test.parquet
---
`,
        },
      });
      const corpus = new MemoryCorpus(AGENT_BACKLOG_CORPUS);
      const dev = new HfDatasetLayout({ subset: 'search', split: 'dev' });
      const held = new HfDatasetLayout({ subset: 'search', split: 'test' });
      const graded = (query: string) =>
        new Qrels(new Map([[query, new Map([['6106', 1]])]]));
      await dev.write(
        new TestCollection({
          corpus,
          queries: new Map([['lookup-1', 'workers']]),
          qrels: graded('lookup-1'),
          ignoreIdenticalIds: false,
        }),
        folder.path,
      );

      // Act
      await held.write(
        new TopicsWithQrels({
          corpus,
          queries: new Map([
            ['lookup-2', 'lock'],
            ['lookup-3', 'like the pool'],
          ]),
          qrels: graded('lookup-2'),
          ignoreIdenticalIds: false,
        }),
        folder.path,
      );

      // Assert
      const fileSystem = new DirFileSystem(folder.path);
      assert.deepEqual(
        (await dev.read(fileSystem)).queries,
        new Map([['lookup-1', 'workers']]),
      );
      assert.deepEqual(
        (await held.read(fileSystem)).queries,
        new Map([['lookup-2', 'lock']]),
      );
      assert.deepEqual(
        (await held.readTopics(fileSystem)).queries,
        new Map([
          ['lookup-2', 'lock'],
          ['lookup-3', 'like the pool'],
        ]),
      );
    }),
);

void test('write of topics of test to a repository whose graded dev and test share one queries file below a data_dir gives test its own queries below it, and both splits read', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('data-dir-', {
    files: {
      'README.md': `---
configs:
- config_name: search-queries
  data_dir: v1
  data_files:
  - split: queries
    path: queries.parquet
- config_name: search-qrels
  data_dir: v1
  data_files:
  - split: dev
    path: qrels/search/dev.parquet
---
`,
    },
  });
  const corpus = new MemoryCorpus(AGENT_BACKLOG_CORPUS);
  const dev = new HfDatasetLayout({ subset: 'search', split: 'dev' });
  const held = new HfDatasetLayout({ subset: 'search', split: 'test' });
  const collection = (query: string) =>
    new TestCollection({
      corpus,
      queries: new Map([[query, query]]),
      qrels: new Qrels(new Map([[query, new Map([['6106', 1]])]])),
      ignoreIdenticalIds: false,
    });
  await dev.write(collection('lookup-1'), folder.path);
  await held.write(collection('lookup-2'), folder.path);

  // Act
  await held.write(
    new Topics({
      corpus,
      queries: new Map([['lookup-3', 'lookup-3']]),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Assert
  const fileSystem = new DirFileSystem(folder.path);
  assert.deepEqual(
    [...(await dev.read(fileSystem)).queries.keys()],
    ['lookup-1'],
  );
  assert.deepEqual(
    [...(await held.read(fileSystem)).queries.keys()],
    ['lookup-2'],
  );
  assert.deepEqual(
    [...(await held.readTopics(fileSystem)).queries.keys()],
    ['lookup-2', 'lookup-3'],
  );
  const card = DatasetCard.parse(
    'README.md',
    await readFile(join(folder.path, 'README.md'), 'utf8'),
  );
  assert.deepEqual(
    card.config('search-queries')?.patterns,
    new Map([
      ['queries', ['queries.parquet']],
      ['test', ['queries/search/test.parquet']],
      ['dev', ['queries.parquet']],
    ]),
  );
  assert.deepEqual(
    (await readdir(join(folder.path, 'v1/queries/search'))).toSorted(),
    ['test.parquet'],
  );
});

void test('write of topics to a repository whose queries config names no data_files refuses with a RangeError, and leaves the files as they were', async () => {
  // Arrange
  const files = {
    'README.md': '---\nconfigs:\n- config_name: queries\n---\n',
    'queries.jsonl': lines({ _id: 'lookup-1', text: 'workers' }),
  };
  await using folder = await new TemporaryFiles().directory('no-files-', {
    files,
  });

  // Act
  const write = new HfDatasetLayout({ split: 'test' }).write(
    new Topics({
      corpus: new MemoryCorpus(AGENT_BACKLOG_CORPUS),
      queries: new Map([['lookup-2', 'lock']]),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Assert
  await assert.rejects(
    write,
    /^RangeError: write changed nothing in .*: The config "queries" of README\.md names no data_files, and write adds rows to one parquet file that the card names\. Instead, /,
  );
  assert.deepEqual(
    (await readdir(folder.path)).toSorted(),
    Object.keys(files).toSorted(),
  );
  assert.equal(
    await readFile(join(folder.path, 'README.md'), 'utf8'),
    files['README.md'],
  );
});

void test('write of topics to a repository whose qrels config names no data_files takes the qrels that the search of datasets finds, and the graded split still reads', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('search-', {
    files: {
      'README.md': `---
configs:
- config_name: search-qrels
  data_dir: qrels/search
---
`,
      'qrels/search/train.jsonl': lines({
        'query-id': 'lookup-1',
        'corpus-id': '6106',
        score: 1,
      }),
    },
  });
  const corpus = new MemoryCorpus(AGENT_BACKLOG_CORPUS);
  const train = new HfDatasetLayout({ subset: 'search', split: 'train' });
  const held = new HfDatasetLayout({ subset: 'search', split: 'test' });
  const shared = new HfDatasetLayout({ subset: 'similar', split: 'dev' });
  const collection = (query: string) =>
    new TestCollection({
      corpus,
      queries: new Map([[query, query]]),
      qrels: new Qrels(new Map([[query, new Map([['6106', 1]])]])),
      ignoreIdenticalIds: false,
    });
  await shared.write(collection('lookup-1'), folder.path);
  const card = await readFile(join(folder.path, 'README.md'), 'utf8');
  await writeFile(
    join(folder.path, 'README.md'),
    DatasetCard.parse('README.md', card)
      .withSplit('search-queries', 'queries', 'queries.parquet')
      .toString(),
  );

  // Act
  await held.write(
    new Topics({
      corpus,
      queries: new Map([['lookup-2', 'lock']]),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );

  // Assert
  const fileSystem = new DirFileSystem(folder.path);
  assert.deepEqual(
    (await held.readTopics(fileSystem)).queries,
    new Map([['lookup-2', 'lock']]),
  );
  assert.deepEqual(
    [...(await train.read(fileSystem)).queries.keys()],
    ['lookup-1'],
  );
});

void test('write of topics to a repository whose card has a qrels config leaves that config and its file as they were', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('topics-');
  const layout = new HfDatasetLayout({ split: 'test' });
  await layout.write(
    new TestCollection({
      corpus: new MemoryCorpus(
        new Map([['5836', { title: 'Induction', text: 'Myelodysplastic' }]]),
      ),
      queries: new Map([['1', '1 in 5 million in UK']]),
      qrels: new Qrels(new Map([['1', new Map([['5836', 1]])]])),
      ignoreIdenticalIds: false,
    }),
    folder.path,
  );
  const qrels = join(folder.path, 'qrels/test.parquet');
  const before = await readFile(qrels);
  const topics = new Topics({
    corpus: new MemoryCorpus(
      new Map([
        ['9', { title: 'A new document', text: 'Added by the topics' }],
      ]),
    ),
    queries: new Map([['99', 'a query with no grades yet']]),
    ignoreIdenticalIds: false,
  });

  // Act
  await layout.write(topics, folder.path);

  // Assert
  const card = DatasetCard.parse(
    'README.md',
    await readFile(join(folder.path, 'README.md'), 'utf8'),
  );
  assert.deepEqual(
    card.config('default')?.patterns,
    new Map([['test', ['qrels/test.parquet']]]),
  );
  assert.deepEqual(await readFile(qrels), before);
});

void test('write of the topics that readTopics read from the files of one folder writes a second folder that readTopics reads back to the same documents in the same order', async () => {
  // Arrange
  await using source = await new TemporaryFiles().directory('source-', {
    files: SCIFACT,
  });
  await using target = await new TemporaryFiles().directory('target-');
  const layout = new HfDatasetLayout({ split: 'test' });
  const read = await layout.readTopics(new DirFileSystem(source.path));

  // Act
  await layout.write(
    new Topics({ ...read, ignoreIdenticalIds: false }),
    target.path,
  );

  // Assert
  const written = await layout.readTopics(new DirFileSystem(target.path));
  assert.deepEqual(
    {
      corpus: await documents(written.corpus),
      queries: [...written.queries],
    },
    {
      corpus: await documents(read.corpus),
      queries: [...read.queries],
    },
  );
  assert.equal(written.corpus.size, 2);
});
