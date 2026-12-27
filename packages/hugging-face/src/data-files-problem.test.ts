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
      'the split "test" of the config "pages" names "data/test-*", which matches no data file',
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
      'the split "test" of the config "pages" names the glob "data/[!t]*.csv", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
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
        'the split "train" of the config "pages" names "no.csv", which matches no data file',
    },
    {
      kind: 'unsupported-pattern',
      config: 'pages',
      split: 'train',
      pattern: '[!a]',
      message:
        'the split "train" of the config "pages" names the glob "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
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
        'the split "train" of the config "pages" names the glob "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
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
        'the config "pages" has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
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
        'the config "pages" has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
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
        'the config "pages" has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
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
        'the config "pages" has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    },
    {
      kind: 'unsupported-pattern',
      config: 'pages',
      split: 'train',
      pattern: '[!b]',
      message:
        'the split "train" of the config "pages" names the glob "[!b]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported',
    },
  ]);
});

void test('the message of unplaced-files is one reason that names each file', () => {
  const { problems } = resolvePages('data_dir: d', [
    'd/train.csv',
    'd/b.csv',
    'd/a.csv',
  ]);

  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      'the config "pages" names no data_files, and the search of datasets leaves out "d/a.csv", "d/b.csv"',
    ],
  );
});

void test('the message of unsupported-files is one reason that names each log and agent task', () => {
  const { problems } = resolvePages('data_dir: d', ['d/b.eval', 'd/a.eval']);

  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      'the config "pages" names no data_files, and the search of datasets finds logs or agent tasks, which are no tables: "d/a.eval", "d/b.eval"',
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
      'the config "pages" names no data_files, and the name of "data/held-out-00000-of-00001.parquet" gives the split "held-out", which datasets does not take as the name of a split',
      'the config "pages" names no data_files, and the name of "data/my split-00000-of-00001.parquet" gives the split "my split", which datasets does not take as the name of a split',
    ],
  );
});

void test('the message of no-data-files says that the search found none', () => {
  const { problems } = resolvePages('data_files:', ['LICENSE']);

  assert.deepEqual(
    problems.map(({ message }) => message),
    [
      'the config "pages" names no data_files, and the search of datasets finds no data file',
    ],
  );
});

void test('each kind names a pattern, a data_dir, a file and a split by quote: a name with a line break, a colon or 300 characters leaves one line', () => {
  // A dash at the end, so that datasets takes none of them as the name of a split.
  const quoted = {
    'a\nb-': (before: string, after: string) => `"${before}a\\nb-${after}"`,
    'a: b-': (before: string, after: string) => `"${before}a: b-${after}"`,
    ['x-'.repeat(150)]: (before: string) =>
      `"${before}${'x-'.repeat(75).slice(0, 128 - before.length)}"...`,
  };
  const messages = (keys: string, paths: readonly string[]) =>
    resolvePages(keys, paths).problems.map(({ message }) => message);

  const actual = Object.keys(quoted).map((name) => [
    messages(`data_files: ${JSON.stringify(name)}`, []),
    messages(`data_files: ${JSON.stringify(`[!a]${name}`)}`, []),
    messages(`data_dir: ${JSON.stringify(`[!a]${name}`)}`, []),
    messages('data_dir: d', ['d/train.csv', `d/${name}.csv`]),
    messages('data_dir: d', [`d/${name}.eval`]),
    messages('data_files:', [`data/${name}-00000-of-00001.parquet`]),
  ]);

  assert.deepEqual(
    actual,
    Object.values(quoted).map((quote) => [
      [
        `the split "train" of the config "pages" names ${quote('', '')}, which matches no data file`,
      ],
      [
        `the split "train" of the config "pages" names the glob ${quote('[!a]', '')}, which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported`,
      ],
      [
        `the config "pages" has the data_dir ${quote('[!a]', '')}, which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported`,
      ],
      [
        `the config "pages" names no data_files, and the search of datasets leaves out ${quote('d/', '.csv')}`,
      ],
      [
        `the config "pages" names no data_files, and the search of datasets finds logs or agent tasks, which are no tables: ${quote('d/', '.eval')}`,
      ],
      [
        `the config "pages" names no data_files, and the name of ${quote('data/', '-00000-of-00001.parquet')} gives the split ${quote('', '')}, which datasets does not take as the name of a split`,
      ],
    ]),
  );
});

void test('each kind names the config by quote, and a declared split too: a name with a line break or 300 characters leaves one line', () => {
  // A card refuses a config name with a colon, and a declared split with a colon or a line break.
  const long = 'x'.repeat(300);
  const quotedLong = `"${'x'.repeat(128)}"...`;
  const quoted = { 'a\nb': '"a\\nb"', [long]: quotedLong };
  const messages = (config: string, keys: string, paths: readonly string[]) =>
    DatasetCard.parse(
      'README.md',
      `---\nconfigs:\n- config_name: ${JSON.stringify(config)}\n  ${keys}\n---\n`,
    )
      .resolve(paths)
      .problems.map(({ message }) => message);

  const actual = Object.keys(quoted).map((config) => [
    messages(config, `data_files: [{ split: ${long}, path: a }]`, []),
    messages(config, `data_files: [{ split: ${long}, path: "[!a]" }]`, []),
    messages(config, 'data_dir: "[!a]"', []),
    messages(config, 'data_dir: d', ['d/train.csv', 'd/b.csv']),
    messages(config, 'data_dir: d', ['d/a.eval']),
    messages(config, 'data_files:', ['data/a-b-00000-of-00001.parquet']),
    messages(config, 'data_files:', []),
  ]);

  assert.deepEqual(
    actual,
    Object.values(quoted).map((config) => [
      [
        `the split ${quotedLong} of the config ${config} names "a", which matches no data file`,
      ],
      [
        `the split ${quotedLong} of the config ${config} names the glob "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported`,
      ],
      [
        `the config ${config} has the data_dir "[!a]", which holds [^x], [!x], [[:class:]], a backslash or a ** inside a part, and is not supported`,
      ],
      [
        `the config ${config} names no data_files, and the search of datasets leaves out "d/b.csv"`,
      ],
      [
        `the config ${config} names no data_files, and the search of datasets finds logs or agent tasks, which are no tables: "d/a.eval"`,
      ],
      [
        `the config ${config} names no data_files, and the name of "data/a-b-00000-of-00001.parquet" gives the split "a-b", which datasets does not take as the name of a split`,
      ],
      [
        `the config ${config} names no data_files, and the search of datasets finds no data file`,
      ],
    ]),
  );
});
