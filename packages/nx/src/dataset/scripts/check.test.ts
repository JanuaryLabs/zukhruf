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

void test('src and package.json below the root of the project are data', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('below-', {
    files: {
      'README.md': CARD,
      ...DATA,
      'data/package.json': '{}',
      'data/src/rows.csv': 'id\n1\n',
    },
  });

  // Act
  const check = await datasetCheck(folder.path);

  // Assert
  assert.deepEqual(check, {
    exitCode: 1,
    lines: [
      '"data/package.json": no split of any config in README.md names this data file.',
      '"data/src/rows.csv": no split of any config in README.md names this data file.',
    ],
  });
});

void test('a data file is told by any suffix and with its case, and a file that datasets ignores by its name is none', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('suffix-', {
    files: {
      'README.md': CARD,
      ...DATA,
      'data/rows.csv.gz': '',
      'data/rows.CSV': 'id\n1\n',
      'dataset_info.json': '{}',
    },
  });

  // Act
  const check = await datasetCheck(folder.path);

  // Assert
  assert.deepEqual(check, {
    exitCode: 1,
    lines: [
      '"data/rows.csv.gz": no split of any config in README.md names this data file.',
    ],
  });
});

void test.each(
  [
    { name: 'no README.md', files: DATA, lines: [NO_CONFIG] },
    {
      name: 'a card with no front matter',
      files: { 'README.md': '# pages\n', ...DATA },
      lines: [NO_CONFIG],
    },
    {
      name: 'a card with no config and no data file',
      files: { 'README.md': '# pages\n' },
      lines: [
        NO_CONFIG,
        'README.md: the config "default" names no data_files, and the search of datasets finds no data file.',
      ],
    },
    {
      name: 'a config that declares no data_files, though the search finds its files',
      files: {
        'README.md': '---\nconfigs:\n- config_name: pages\n---\n',
        ...DATA,
      },
      lines: ['README.md: the config "pages" declares no data_files.'],
    },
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
      name: 'a config that declares no data_files, whose search leaves two files out',
      files: {
        'README.md': '---\nconfigs:\n- config_name: pages\n---\n',
        ...DATA,
        'data/notes.csv': 'id\n1\n',
        'data/more.csv': 'id\n1\n',
      },
      lines: [
        'README.md: the config "pages" declares no data_files.',
        'README.md: the config "pages" names no data_files, and the search of datasets leaves out "data/more.csv", "data/notes.csv".',
      ],
    },
    {
      name: 'a config that declares no data_files, whose search finds a log',
      files: {
        'README.md': '---\nconfigs:\n- config_name: pages\n---\n',
        'run.eval': '',
      },
      lines: [
        'README.md: the config "pages" declares no data_files.',
        'README.md: the config "pages" names no data_files, and the search of datasets finds logs or agent tasks, which are no tables: "run.eval".',
      ],
    },
    {
      name: 'a config that declares no data_files, whose file gives a split with a dash',
      files: {
        'README.md': '---\nconfigs:\n- config_name: pages\n---\n',
        'data/held-out-00000-of-00001.parquet': 'PAR1',
      },
      lines: [
        'README.md: the config "pages" declares no data_files.',
        'README.md: the config "pages" names no data_files, and the name of "data/held-out-00000-of-00001.parquet" gives the split "held-out", which datasets does not take as the name of a split.',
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
      name: 'a card whose two splits each name a path that matches no file',
      files: { 'README.md': CARD },
      lines: [
        'README.md: the split "train" of the config "pages" names "data/train-*.jsonl", which matches no data file.',
        'README.md: the split "test" of the config "pages" names "data/test.parquet", which matches no data file.',
      ],
    },
    {
      name: 'a path of a split that matches only a folder',
      files: {
        'README.md': CARD.replace('data/test.parquet', 'data/test'),
        'data/train-0.jsonl': '{"id":1}\n',
        'data/test/NOTES.md': 'not data',
      },
      lines: [
        'README.md: the split "test" of the config "pages" names "data/test", which matches no data file.',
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
      name: 'a config that declares no data_files, whose data_dir the package does not support',
      files: {
        'README.md':
          '---\nconfigs:\n- config_name: pages\n  data_dir: "[!a]"\n---\n',
        'b/rows.csv': 'id\n1\n',
      },
      lines: [
        'README.md: the config "pages" declares no data_files.',
        'README.md: the config "pages" has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported.',
        '"b/rows.csv": no split of any config in README.md names this data file.',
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

void test.each(
  [
    { name: 'a line break', config: 'a\nb', quoted: '"a\\nb"' },
    {
      name: '300 characters',
      config: 'x'.repeat(300),
      quoted: `"${'x'.repeat(128)}"...`,
    },
  ],
  ({ name, config, quoted }) =>
    test(`a config with no data_files whose name has ${name} is one line`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('config-', {
        files: {
          'README.md': `---\nconfigs:\n- config_name: ${JSON.stringify(config)}\n---\n`,
          'train.csv': 'id\n1\n',
        },
      });

      // Act
      const check = await datasetCheck(folder.path);

      // Assert
      assert.deepEqual(check, {
        exitCode: 1,
        lines: [`README.md: the config ${quoted} declares no data_files.`],
      });
    }),
);

void test.each(
  [
    { name: 'a line break', file: 'a\nb.csv', quoted: '"a\\nb.csv"' },
    { name: 'a colon', file: 'a: b.csv', quoted: '"a: b.csv"' },
    {
      name: '300 characters',
      file: `${'x'.repeat(149)}/${'y'.repeat(146)}.csv`,
      quoted: `"${'x'.repeat(128)}"...`,
    },
  ],
  ({ name, file, quoted }) =>
    test(`a data file that no split names, whose path has ${name}, is one line`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('file-', {
        files: { 'README.md': CARD, ...DATA, [file]: 'id\n1\n' },
      });

      // Act
      const check = await datasetCheck(folder.path);

      // Assert
      assert.deepEqual(check, {
        exitCode: 1,
        lines: [
          `${quoted}: no split of any config in README.md names this data file.`,
        ],
      });
    }),
);

void test.each(
  ['../x.jsonl', './corpus.jsonl', '/a/x.jsonl', 'a//x.jsonl'].map((path) => ({
    path,
  })),
  ({ path }) =>
    test(`the path ${path} of a split refuses the card, and only the refusal is printed`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('paths-', {
        files: {
          'README.md': CARD.replace('data/test.parquet', path),
          ...DATA,
        },
      });

      // Act
      const check = await datasetCheck(folder.path);

      // Assert
      assert.deepEqual(check, {
        exitCode: 1,
        lines: [
          `README.md: the config "pages" names "${path}": a path is relative to the root of the dataset, with no empty, "." or ".." part and no lone surrogate.`,
        ],
      });
    }),
);

void test('a .huggingface.yaml that is refused is named in the line', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('yaml-', {
    files: {
      'README.md': CARD,
      ...DATA,
      '.huggingface.yaml': 'configs: *nope\n',
    },
  });

  // Act
  const check = await datasetCheck(folder.path);

  // Assert
  assert.deepEqual(check, {
    exitCode: 1,
    lines: [
      '.huggingface.yaml: line 1: the YAML cannot be read: Unresolved alias (the anchor must be set before the alias): "nope".',
    ],
  });
});

void test('a card with a key written twice fails with one line, which has the line of README.md', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('twice-', {
    files: { 'README.md': '---\nlicense: mit\na: 1\na: 2\n---\n', ...DATA },
  });

  // Act
  const check = await datasetCheck(folder.path);

  // Assert
  assert.deepEqual(check, {
    exitCode: 1,
    lines: [
      'README.md: line 4: the YAML cannot be read: Map keys must be unique.',
    ],
  });
});

void test('a card that merges a value that is no mapping fails with one line, which has the line of README.md', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('merge-', {
    files: { 'README.md': '---\nlicense: mit\na: { <<: 1 }\n---\n', ...DATA },
  });

  // Act
  const check = await datasetCheck(folder.path);

  // Assert
  assert.deepEqual(check, {
    exitCode: 1,
    lines: [
      'README.md: line 3: the YAML cannot be read: Merge sources must be maps or map aliases.',
    ],
  });
});

void test.each(
  [
    {
      name: 'a config with no data_files and a path that matches no file',
      yaml: 'configs:\n- config_name: corpus\n  data_files: gone.jsonl\n- config_name: bare\n',
      lines: [
        '.huggingface.yaml: the config "bare" declares no data_files.',
        '.huggingface.yaml: the split "train" of the config "corpus" names "gone.jsonl", which matches no data file.',
      ],
    },
    {
      name: 'an empty list of configs',
      yaml: 'configs: []\n',
      lines: [
        '.huggingface.yaml: names no config. The configs of a Hugging Face dataset name the data files of each split.',
      ],
    },
    {
      name: 'configs that leave a data file out',
      yaml: 'configs:\n- config_name: corpus\n  data_files: corpus.jsonl\n',
      lines: [
        '"qrels.jsonl": no split of any config in .huggingface.yaml names this data file.',
      ],
    },
  ],
  ({ name, yaml, lines }) =>
    test(`a .huggingface.yaml with ${name} is the file that the lines name, and not README.md`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('origin-', {
        files: {
          'README.md':
            '---\nconfigs:\n- config_name: default\n  data_files: qrels.jsonl\n---\n',
          '.huggingface.yaml': yaml,
          'qrels.jsonl': '{"id":1}\n',
          'corpus.jsonl': '{"id":1}\n',
        },
      });

      // Act
      const check = await datasetCheck(folder.path);

      // Assert
      assert.deepEqual(check, { exitCode: 1, lines });
    }),
);
