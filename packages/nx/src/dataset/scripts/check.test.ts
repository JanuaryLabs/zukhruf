import assert from 'node:assert/strict';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { datasetCheck } from '../../testing/dataset-check.ts';

const CARD = [
  '---',
  'configs:',
  '- config_name: pages',
  '  data_files:',
  '  - split: train',
  '    path: data/train-*.jsonl',
  '  - split: test',
  '    path: data/test.parquet',
  '---',
  '# pages',
  '',
].join('\n');

const DATA = {
  'data/train-0.jsonl': '{"id":1}\n',
  'data/test.parquet': 'PAR1',
};

const NO_CONFIG =
  'README.md: names no config. The configs of a Hugging Face dataset name the data files of each split.';

void test('a folder whose card names every data file by a path or a glob passes, and nothing is printed', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('declared-', {
    files: { 'README.md': CARD, ...DATA, 'data/train-1.jsonl': '{"id":2}\n' },
  });

  // Act
  const check = await datasetCheck(folder.path);

  // Assert
  assert.deepEqual(check, { exitCode: 0, lines: [] });
});

void test('the code, manifests, hidden folders and node_modules of a dataset project are no data', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('project-', {
    files: {
      'README.md': CARD,
      ...DATA,
      'package.json': '{"name":"@ladder/dataset"}',
      'project.json': '{"name":"dataset"}',
      'tsconfig.json': '{}',
      'tsconfig.lib.json': '{}',
      'eslint.config.mjs': 'export default [];\n',
      'src/index.ts': 'export {};\n',
      'src/fixtures/page.json': '{}',
      'dist/index.json': '{}',
      'node_modules/yaml/package.json': '{}',
      'data/node_modules/cache.json': '{}',
      '.nx/workspace-data/project-graph.json': '{}',
      'data/__pycache__/rows.txt': '',
    },
  });

  // Act
  const check = await datasetCheck(folder.path);

  // Assert
  assert.deepEqual(check, { exitCode: 0, lines: [] });
});

void test.each(
  [
    { name: 'no README.md', files: DATA, lines: [NO_CONFIG] },
    {
      name: 'a config that declares no data_files, whose search leaves a file out',
      files: {
        'README.md': '---\nconfigs:\n- config_name: pages\n---\n',
        ...DATA,
        'data/notes.csv': 'id\n1\n',
      },
      lines: [
        'README.md: the config "pages" declares no data_files.',
        'README.md: the config "pages" names no data_files, and the search of datasets leaves out "data/notes.csv".',
      ],
    },
    {
      name: 'a path of a split that matches no file',
      files: { 'README.md': CARD, 'data/train-0.jsonl': '{"id":1}\n' },
      lines: [
        'README.md: the split "test" of the config "pages" names "data/test.parquet", which matches no data file.',
      ],
    },
    {
      name: 'a glob that the package does not support',
      files: {
        'README.md': CARD.replace('data/test.parquet', "'data/[!t]*.parquet'"),
        'data/train-0.jsonl': '{"id":1}\n',
      },
      lines: [
        'README.md: the split "test" of the config "pages" names the glob "data/[!t]*.parquet", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported.',
      ],
    },
    {
      name: 'a data file that no split names',
      files: { 'README.md': CARD, ...DATA, 'data/notes.csv': 'id\n1\n' },
      lines: [
        '"data/notes.csv": no split of any config in README.md names this data file.',
      ],
    },
  ],
  ({ name, files, lines }) =>
    test(`${name} fails, and each problem is one line`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('problem-', {
        files,
      });

      // Act
      const check = await datasetCheck(folder.path);

      // Assert
      assert.deepEqual(check, { exitCode: 1, lines });
    }),
);

test('the path ../x.jsonl of a split refuses the card, and only the refusal is printed', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('paths-', {
    files: {
      'README.md': CARD.replace('data/test.parquet', '../x.jsonl'),
      ...DATA,
    },
  });

  // Act
  const check = await datasetCheck(folder.path);

  // Assert
  assert.deepEqual(check, {
    exitCode: 1,
    lines: [
      'README.md: the config "pages" names "../x.jsonl": a path is relative to the root of the dataset, with no empty, "." or ".." part and no lone surrogate.',
    ],
  });
});

void test('a .huggingface.yaml with a config with no data_files and a path that matches no file is the file that the lines name, and not README.md', async () => {
  const lines = [
    '.huggingface.yaml: the config "bare" declares no data_files.',
    '.huggingface.yaml: the split "train" of the config "corpus" names "gone.jsonl", which matches no data file.',
  ];
  // Arrange
  await using folder = await new TemporaryFiles().directory('origin-', {
    files: {
      'README.md':
        '---\nconfigs:\n- config_name: default\n  data_files: qrels.jsonl\n---\n',
      '.huggingface.yaml':
        'configs:\n- config_name: corpus\n  data_files: gone.jsonl\n- config_name: bare\n',
      'qrels.jsonl': '{"id":1}\n',
      'corpus.jsonl': '{"id":1}\n',
    },
  });

  // Act
  const check = await datasetCheck(folder.path);

  // Assert
  assert.deepEqual(check, { exitCode: 1, lines });
});
