import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DatasetCard } from './index.ts';

/** The answer for a card whose one config, `pages`, has the keys. */
const resolvePages = (keys: string, paths: readonly string[]) =>
  DatasetCard.parse(
    'README.md',
    `---\nconfigs:\n- config_name: pages\n  ${keys}\n---\n`,
  ).resolve(paths);

void test('the message of unmatched-pattern names the split, the config and the pattern', () => {
  const { problems } = resolvePages(
    'data_files: [{ split: test, path: "data/test-*" }]',
    ['data/train.csv'],
  );

  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      'The split "test" of the config "pages" names "data/test-*", which matches no data file',
    ],
  );
});

void test('the message of unsupported-pattern says which features a glob may not have', () => {
  const { problems } = resolvePages(
    'data_files: [{ split: test, path: "data/[!t]*.csv" }]',
    ['data/a.csv'],
  );

  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      'The split "test" of the config "pages" names the glob "data/[!t]*.csv", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    ],
  );
});

void test('a problem of a declared pattern below a data_dir names the pattern as the card wrote it', () => {
  const { problems } = resolvePages(
    'data_dir: d\n  data_files: [no.csv, "[!a]"]',
    ['d/a.csv'],
  );

  assert.deepEqual(problems, [
    {
      kind: 'unmatched-pattern',
      config: 'pages',
      split: 'train',
      pattern: 'no.csv',
      message:
        'The split "train" of the config "pages" names "no.csv", which matches no data file',
    },
    {
      kind: 'unsupported-pattern',
      config: 'pages',
      split: 'train',
      pattern: '[!a]',
      message:
        'The split "train" of the config "pages" names the glob "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    },
  ]);
});

void test('a declared pattern that is no supported pattern is the one problem below a data_dir that is a supported glob', () => {
  const { problems } = resolvePages('data_dir: "[b]"\n  data_files: "[!a]"', [
    'b/c.csv',
  ]);

  assert.deepEqual(problems, [
    {
      kind: 'unsupported-pattern',
      config: 'pages',
      split: 'train',
      pattern: '[!a]',
      message:
        'The split "train" of the config "pages" names the glob "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    },
  ]);
});

void test('a problem of a data_dir that is no supported pattern has the data_dir of the card, and no split and no pattern', () => {
  const { problems } = resolvePages('data_dir: "[!a]"', ['b/test.csv']);

  assert.deepEqual(problems, [
    {
      kind: 'unsupported-data-dir',
      config: 'pages',
      dataDir: '[!a]',
      message:
        'The config "pages" has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    },
  ]);
});

void test('a declared path below a data_dir that is no supported pattern is a problem of the data_dir, and not of the path', () => {
  const { problems } = resolvePages(
    'data_dir: "[!a]"\n  data_files: test.csv',
    ['b/test.csv'],
  );

  assert.deepEqual(problems, [
    {
      kind: 'unsupported-data-dir',
      config: 'pages',
      dataDir: '[!a]',
      message:
        'The config "pages" has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    },
  ]);
});

void test('a data_dir that is no supported pattern is one problem of the config, whatever the number of declared paths', () => {
  const { problems } = resolvePages(
    'data_dir: "[!a]"\n  data_files: [{ split: train, path: [a.csv, b.csv] }, { split: test, path: c.csv }]',
    ['b/a.csv', 'b/b.csv', 'b/c.csv'],
  );

  assert.deepEqual(problems, [
    {
      kind: 'unsupported-data-dir',
      config: 'pages',
      dataDir: '[!a]',
      message:
        'The config "pages" has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    },
  ]);
});

void test('a data_dir and a declared pattern that are both no supported pattern are a problem each', () => {
  const { problems } = resolvePages('data_dir: "[!a]"\n  data_files: "[!b]"', [
    'b/a.csv',
  ]);

  assert.deepEqual(problems, [
    {
      kind: 'unsupported-data-dir',
      config: 'pages',
      dataDir: '[!a]',
      message:
        'The config "pages" has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    },
    {
      kind: 'unsupported-pattern',
      config: 'pages',
      split: 'train',
      pattern: '[!b]',
      message:
        'The split "train" of the config "pages" names the glob "[!b]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    },
  ]);
});

void test('the message of unplaced-files is one sentence that names each file', () => {
  const { problems } = resolvePages('data_dir: d', [
    'd/train.csv',
    'd/b.csv',
    'd/a.csv',
  ]);

  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      'The config "pages" names no data_files, and the search of datasets leaves out d/a.csv, d/b.csv',
    ],
  );
});

void test('the message of unsupported-files is one sentence that names each log and agent task', () => {
  const { problems } = resolvePages('data_dir: d', ['d/b.eval', 'd/a.eval']);

  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      'The config "pages" names no data_files, and the search of datasets finds logs or agent tasks, which are no tables: d/a.eval, d/b.eval',
    ],
  );
});

void test('the message of refused-split-name names the file and the split, and blames no dash where the split has none', () => {
  const { problems } = resolvePages('data_files:', [
    'data/held-out-00000-of-00001.parquet',
    'data/my split-00000-of-00001.parquet',
  ]);

  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      'The config "pages" names no data_files, and the name of data/held-out-00000-of-00001.parquet gives the split "held-out", which datasets does not take as the name of a split',
      'The config "pages" names no data_files, and the name of data/my split-00000-of-00001.parquet gives the split "my split", which datasets does not take as the name of a split',
    ],
  );
});

void test('the message of no-data-files says that the search found none', () => {
  const { problems } = resolvePages('data_files:', ['LICENSE']);

  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      'The config "pages" names no data_files, and the search of datasets finds no data file',
    ],
  );
});
