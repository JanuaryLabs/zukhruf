import assert from 'node:assert/strict';

import { DirFileSystem, TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { validateDataset } from './index.ts';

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

void test('a folder whose card names every data file has no problem', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('declared-', {
    files: {
      'README.md': CARD,
      'data/train-0.jsonl': '{"id":1}\n',
      'data/train-1.jsonl': '{"id":2}\n',
      'data/test.parquet': 'PAR1',
    },
  });

  // Act
  const problems = await validateDataset(new DirFileSystem(folder.path));

  // Assert
  assert.deepEqual(problems, []);
});

void test('a folder with no README.md has a missing card', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('no-card-', {
    files: { 'data/train-0.jsonl': '{"id":1}\n' },
  });

  // Act
  const problems = await validateDataset(new DirFileSystem(folder.path));

  // Assert
  assert.deepEqual(problems, [{ kind: 'missing-card' }]);
});

void test.each(
  [
    {
      name: 'a card with no front matter',
      card: '# pages\n',
      error: new SyntaxError(
        'README.md has no YAML front matter between two --- lines, so it names no configs',
      ),
    },
    {
      name: 'a config that names no data_files',
      card: '---\nconfigs:\n- config_name: pages\n---\n',
      error: new RangeError(
        'The config "pages" of README.md names no data_files: datasets then finds the files of each split by its own search of the repository (get_data_patterns), which @zukhruf/evals does not port',
      ),
    },
  ],
  ({ name, card, error }) =>
    test(`${name} is refused with the error of DatasetCard`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('refused-', {
        files: { 'README.md': card, 'data/train-0.jsonl': '{"id":1}\n' },
      });

      // Act
      const problems = await validateDataset(new DirFileSystem(folder.path));

      // Assert
      assert.deepEqual(problems, [{ kind: 'refused-card', error }]);
    }),
);

void test('a data file that no split names is reported, and only it', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('undeclared-', {
    files: {
      'README.md': CARD,
      'data/train-0.jsonl': '{"id":1}\n',
      'data/test.parquet': 'PAR1',
      'data/notes.csv': 'id\n1\n',
    },
  });

  // Act
  const problems = await validateDataset(new DirFileSystem(folder.path));

  // Assert
  assert.deepEqual(problems, [
    { kind: 'undeclared-file', path: 'data/notes.csv' },
  ]);
});

void test('a path of a split that matches no file is reported with its config and split', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('unmatched-', {
    files: { 'README.md': CARD, 'data/train-0.jsonl': '{"id":1}\n' },
  });

  // Act
  const problems = await validateDataset(new DirFileSystem(folder.path));

  // Assert
  assert.deepEqual(problems, [
    {
      kind: 'unmatched-path',
      config: 'pages',
      split: 'test',
      path: 'data/test.parquet',
    },
  ]);
});

void test('a path of a split that matches only a folder is reported, since datasets loads files only', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('folder-path-', {
    files: {
      'README.md': CARD.replace('data/test.parquet', 'data/test'),
      'data/train-0.jsonl': '{"id":1}\n',
      'data/test/NOTES.md': 'not data',
    },
  });

  // Act
  const problems = await validateDataset(new DirFileSystem(folder.path));

  // Assert
  assert.deepEqual(problems, [
    {
      kind: 'unmatched-path',
      config: 'pages',
      split: 'test',
      path: 'data/test',
    },
  ]);
});

void test('the code, manifests and hidden folders of a dataset project are no data', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('project-', {
    files: {
      'README.md': CARD,
      'data/train-0.jsonl': '{"id":1}\n',
      'data/test.parquet': 'PAR1',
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
  const problems = await validateDataset(new DirFileSystem(folder.path));

  // Assert
  assert.deepEqual(problems, []);
});
