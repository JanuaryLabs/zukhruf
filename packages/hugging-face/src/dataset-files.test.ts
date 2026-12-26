import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { DirFileSystem } from '@zukhruf/fs';

import {
  type ConfigFiles,
  type DataFilesProblem,
  DatasetCard,
  type DatasetFiles,
  DatasetRepository,
  RefusedCardError,
} from './index.ts';

type Splits = Readonly<Record<string, readonly string[]>>;

/** What `datasets` 5.2.0 gives for a case, or what the package must give where they differ. */
interface Answer {
  readonly rule?: number;
  readonly error?: object;
  readonly throws?: string;
  readonly configs?: readonly {
    readonly name: string;
    readonly splits?: Splits;
    readonly problems?: readonly object[];
  }[];
  readonly undeclared?: readonly string[];
}

interface Oracle {
  readonly cases: Readonly<Record<string, Answer>>;
  readonly divergences: readonly {
    readonly case: string;
    readonly package: Answer;
  }[];
}

function isOracle(value: unknown): value is Oracle {
  return (
    typeof value === 'object' &&
    value !== null &&
    'cases' in value &&
    'divergences' in value
  );
}

const testing = fileURLToPath(new URL('./testing/', import.meta.url));

/** The table that scripts/record.py wrote. */
function readOracle(): Oracle {
  const oracle: unknown = JSON.parse(
    readFileSync(join(testing, 'datasets-5.2.0.json'), 'utf8'),
  );
  assert.ok(isOracle(oracle));
  return oracle;
}

/** The answer for a case folder, or `refused` for its card. dataset-repository.test.ts proves that card.resolve gives the same. */
async function resolveCase(name: string): Promise<DatasetFiles | 'refused'> {
  const folder = new DirFileSystem(join(testing, 'cases', name));
  try {
    return await new DatasetRepository(folder).resolve();
  } catch (error) {
    if (error instanceof RefusedCardError) return 'refused';
    throw error;
  }
}

/** A problem without its sentence, which data-files-problem.test.ts proves for each kind. */
const facts = ({ message: _message, ...rest }: DataFilesProblem) => rest;

/** The splits as entries, whose order counts. */
const shown = (config: ConfigFiles) =>
  config.kind === 'resolved'
    ? { name: config.name, splits: [...config.splits] }
    : { name: config.name, problems: config.problems.map(facts) };

/** The answer for a card whose one config, `x`, has the keys. */
const resolveOne = (keys: string, paths: readonly string[]) =>
  DatasetCard.parse(
    'README.md',
    `---\nconfigs:\n- config_name: x\n  ${keys}\n---\n`,
  ).resolve(paths);

const problemsOfSearch = (paths: readonly string[]) =>
  DatasetCard.parse('README.md', '').resolve(paths).problems.map(facts);

// Where datasets fails for the files of a config, it has an error and no answer.
const unmatched = (split: string, pattern: string, name = 'x') => ({
  name,
  problems: [{ kind: 'unmatched-pattern', config: name, split, pattern }],
});
const noDataFiles = {
  name: 'default',
  problems: [{ kind: 'no-data-files', config: 'default' }],
};
const WHERE_DATASETS_FAILS: Readonly<Record<string, readonly object[]>> = {
  'search-shards-of-a-split-with-a-dash': [
    {
      name: 'default',
      problems: [
        {
          kind: 'refused-split-name',
          config: 'default',
          file: 'data/my-split-00000-of-00001.parquet',
          split: 'my-split',
        },
      ],
    },
  ],
  'search-shards-with-two-shard-numbers': [
    {
      name: 'default',
      problems: [
        {
          kind: 'refused-split-name',
          config: 'default',
          file: 'data/train-00000-of-00001-00000-of-00001.parquet',
          split: 'train-00000-of-00001',
        },
      ],
    },
  ],
  'search-no-data-files': [noDataFiles],
  'search-no-files': [noDataFiles],
  'folder-as-a-path': [unmatched('train', 'd')],
  'folder-as-a-path-with-a-slash': [unmatched('train', 'd')],
  'path-with-no-file': [unmatched('train', 'nope.parquet')],
  'path-with-no-file-after-a-good-config': [
    { name: 'x', splits: [['train', ['a.parquet']]] },
    unmatched('train', 'nope.parquet', 'y'),
  ],
  'glob-with-no-file': [unmatched('train', 'nope-*')],
  'glob-with-no-file-beside-a-split': [unmatched('r', 'nope-*')],
  'extension-in-capitals': [unmatched('train', 'a.PARQUET')],
};

void test('each recorded case has the files of each split that datasets gives, or the answer where the package must differ', async () => {
  const { cases, divergences } = readOracle();
  const expected = Object.entries(cases).map(([name, recorded]) => {
    const answer =
      divergences.find((each) => each.case === name)?.package ?? recorded;
    // The rules 1 to 5 are of the card. An error of a later rule is about the files.
    if (
      answer.throws !== undefined ||
      (answer.error !== undefined && (answer.rule ?? 0) <= 5)
    )
      return [name, 'refused'];
    return [
      name,
      WHERE_DATASETS_FAILS[name] ??
        answer.configs?.map(({ name: config, splits, problems }) =>
          splits === undefined
            ? { name: config, problems }
            : { name: config, splits: Object.entries(splits) },
        ),
    ];
  });

  const actual = await Promise.all(
    Object.keys(cases).map(async (name) => {
      const files = await resolveCase(name);
      return [name, files === 'refused' ? files : files.configs.map(shown)];
    }),
  );

  assert.equal(actual.length, 138);
  assert.deepEqual(actual, expected);
});

void test('the undeclared files of the recorded cases are the data files that no config claims', async () => {
  const { cases, divergences } = readOracle();

  const answers = await Promise.all(
    Object.keys(cases).map(async (name) => ({
      name,
      files: await resolveCase(name),
    })),
  );
  const undeclared = Object.fromEntries(
    answers.flatMap(({ name, files }) =>
      files === 'refused' || files.undeclared.length === 0
        ? []
        : [[name, files.undeclared]],
    ),
  );

  const recorded = divergences.filter(
    (each) => each.package.undeclared !== undefined,
  );
  assert.deepEqual(
    recorded.map((each) => [each.case, undeclared[each.case]]),
    recorded.map((each) => [each.case, each.package.undeclared]),
  );
  assert.deepEqual(undeclared, {
    'front-matter-after-a-blank-line': ['b.parquet'],
    'front-matter-with-crlf': ['b.parquet'],
    'front-matter-between-cr-lines': ['b.parquet'],
    'front-matter-with-cr-inside': ['b.parquet'],
    'front-matter-with-spaces-at-its-end': ['b.parquet'],
    'standalone-yaml-replaces-configs': ['a.parquet'],
    'standalone-yaml-without-a-readme': ['a.parquet'],
    'default-config-is-the-only-one': ['b.parquet'],
    'data-files-as-a-string': ['b.parquet'],
    'split-with-a-dot': ['b.parquet'],
    'data-dir-with-a-glob': ['a.parquet'],
    'data-dir-with-no-data-files': ['a.parquet'],
    'data-dir-with-a-path-in-the-first-config': ['a.parquet'],
    'data-dir-with-a-slash-at-its-end': ['a.parquet'],
    'glob-star': ['d/c.parquet'],
    'glob-question-mark': ['ab.parquet'],
    'glob-question-mark-beyond-ascii': ['ab.parquet'],
    'glob-question-mark-beside-a-name-with-an-emoji': ['ab.parquet'],
    'glob-class': ['c.parquet'],
    'glob-any-depth-below-a-folder': ['a.parquet'],
    'braces-in-a-path-are-text': ['a.parquet', 'b.parquet'],
    'braces-in-a-glob-are-text': ['a-1.parquet', 'b-1.parquet'],
    'parentheses-in-a-glob-are-text': ['a-1.parquet'],
    // A pattern that is not supported is not matched, so it claims no file.
    'glob-class-negated': ['a.parquet', 'b.parquet'],
    'glob-class-negated-against-a-slash': [
      'd-a.parquet',
      'd/a.parquet',
      'dba.parquet',
    ],
    'glob-class-negated-with-a-caret': ['^.parquet', 'a.parquet', 'b.parquet'],
    'glob-class-by-its-posix-name': ['a.parquet', 'a].parquet'],
    'glob-with-a-backslash': ['a.parquet', 'b.parquet'],
    'glob-any-depth-inside-a-part': ['a.parquet', 'b.parquet'],
    'hidden-file-by-its-name': ['a.parquet'],
    'hidden-file-by-a-glob': ['a.parquet'],
    'hidden-folder-by-its-name': ['a.parquet'],
    'underscore-folder-by-its-name': ['a.parquet'],
    'underscore-folder-by-a-glob': ['a.parquet'],
    'ignored-name-by-its-name': ['a.json'],
    'folder-as-a-path': ['a.parquet', 'd/c.parquet'],
    'folder-as-a-path-with-a-slash': ['a.parquet', 'd/c.parquet'],
    'file-of-two-splits': ['b.parquet'],
    'path-with-no-file': ['a.parquet', 'b.parquet'],
    'glob-with-no-file': ['a.parquet', 'b.parquet'],
    // A refused config still claims the file that its other pattern matches.
    'glob-with-no-file-beside-a-path': ['b.parquet'],
    'glob-with-no-file-beside-a-split': ['b.parquet'],
    'glob-with-no-file-after-a-good-config': ['b.parquet'],
    'path-with-no-file-after-a-good-config': ['b.parquet'],
    'path-with-no-file-before-a-good-config': ['a.parquet'],
    'undeclared-file': ['extra.parquet'],
  });
});

void test('the problems are those of every refused config, and config gives one config by its name', () => {
  const files = DatasetCard.parse(
    'README.md',
    '---\nconfigs:\n- config_name: x\n  data_files: [a.csv, no.csv, "[!a]"]\n- config_name: y\n  data_files: a.csv\n- config_name: z\n  data_dir: d\n---\n',
  ).resolve(['a.csv']);

  assert.deepEqual(files.problems.map(facts), [
    {
      kind: 'unmatched-pattern',
      config: 'x',
      split: 'train',
      pattern: 'no.csv',
    },
    {
      kind: 'unsupported-pattern',
      config: 'x',
      split: 'train',
      pattern: '[!a]',
    },
    { kind: 'no-data-files', config: 'z' },
  ]);
  assert.deepEqual(
    ['x', 'y', 'z', 'default'].map((name) => files.config(name)?.kind),
    ['refused', 'resolved', 'refused', undefined],
  );
});

void test('the order of the paths and a path given twice change nothing', () => {
  const names = ['～.csv', '😀.csv', 'a/b.csv', 'a.csv'];

  const { undeclared, configs } = resolveOne('data_files: a.csv', [
    ...names,
    ...names,
  ]);

  assert.deepEqual(undeclared, ['a/b.csv', '～.csv', '😀.csv']);
  assert.deepEqual(configs.map(shown), [
    { name: 'x', splits: [['train', ['a.csv']]] },
  ]);
});

void test('a path that is not relative to the root is a TypeError', () => {
  const card = DatasetCard.parse('README.md', '');

  const paths = [
    '',
    '/a.csv',
    './a.csv',
    '../a.csv',
    'd/../a.csv',
    'd//a.csv',
    'd/',
    'a\uD800b.csv',
  ];

  const messages = paths.map((path) => {
    try {
      return card.resolve(['a.csv', path]);
    } catch (error) {
      return error instanceof TypeError ? error.message : error;
    }
  });

  assert.deepEqual(
    messages,
    paths.map(
      (path) =>
        `resolve got the path ${JSON.stringify(path)}: a path is relative to the root of the dataset, with no empty, "." or ".." part and no lone surrogate`,
    ),
  );
});

void test('a data file has a suffix of the five table and text builders at any place of its name', () => {
  const data = [
    'a.arrow',
    'a.csv',
    'a.csv.gz',
    'a.geoparquet',
    'a.gpq',
    'a.json',
    'a.jsonl',
    'a.ndjson',
    'a.parquet',
    'a.tsv',
    'a.txt',
  ];
  const others = ['a.CSV', 'a.md', 'a.zip', 'csv', 'd.csv.d/a', 'LICENSE'];

  assert.deepEqual(
    resolveOne('data_files: "**"', [...others, ...data]).configs.map(shown),
    [{ name: 'x', splits: [['train', data]] }],
  );
  assert.deepEqual(
    resolveOne('data_files: b.csv', [...others, ...data, 'b.csv']).undeclared,
    data,
  );
});

void test('a file that a glob passes over by its name is neither undeclared nor unplaced', () => {
  const skipped = [
    '.cache/huggingface/download/a.parquet.metadata',
    '__x/a.csv',
    'dataset_infos.json',
  ];

  assert.deepEqual(
    resolveOne('data_files: a.csv', [...skipped, 'a.csv']).undeclared,
    [],
  );
  assert.deepEqual(problemsOfSearch([...skipped, 'train.csv']), []);
  assert.deepEqual(problemsOfSearch(skipped), [
    { kind: 'no-data-files', config: 'default' },
  ]);
});

void test('the search of a config with a data_dir is about the files below it only', () => {
  const files = resolveOne('data_dir: d', [
    'd/data/x-00000-of-00001.csv',
    'd/z.csv',
    'd/data/a.csv',
    'b.csv',
    'data/test-00000-of-00001.csv',
  ]);

  assert.deepEqual(files.problems.map(facts), [
    {
      kind: 'unplaced-files',
      config: 'x',
      files: ['d/data/a.csv', 'd/z.csv'],
    },
  ]);
  assert.deepEqual(files.undeclared, ['b.csv', 'data/test-00000-of-00001.csv']);
});

void test('the search below a data_dir that is no supported pattern names the data_dir, and claims no file', () => {
  const files = resolveOne('data_dir: "[!a]"', ['b/a.csv']);

  assert.deepEqual(files.problems.map(facts), [
    { kind: 'unsupported-data-dir', config: 'x', dataDir: '[!a]' },
  ]);
  assert.deepEqual(files.undeclared, ['b/a.csv']);
});

void test('the search below a data_dir that is a supported glob gives the split that the name of a file says', () => {
  const files = resolveOne('data_dir: "[b]"', ['b/test.csv', 'c/train.csv']);

  assert.deepEqual(files.configs.map(shown), [
    { name: 'x', splits: [['test', ['b/test.csv']]] },
  ]);
  assert.deepEqual(files.undeclared, ['c/train.csv']);
});

void test('a declared path below a data_dir with a backslash is compared as text', () => {
  const files = resolveOne("data_dir: 'a\\b'\n  data_files: test.csv", [
    'a\\b/test.csv',
    'ab/test.csv',
    'a/b/test.csv',
  ]);

  assert.deepEqual(files.configs.map(shown), [
    { name: 'x', splits: [['train', ['a\\b/test.csv']]] },
  ]);
  assert.deepEqual(files.undeclared, ['a/b/test.csv', 'ab/test.csv']);
});

void test('a glob below a data_dir with a backslash is refused for the data_dir, and the path beside it claims its file', () => {
  const files = resolveOne(
    "data_dir: 'a\\b'\n  data_files: [test.csv, '*.csv']",
    ['a\\b/test.csv', 'a\\b/z.csv'],
  );

  assert.deepEqual(files.configs.map(shown), [
    {
      name: 'x',
      problems: [
        { kind: 'unsupported-data-dir', config: 'x', dataDir: 'a\\b' },
      ],
    },
  ]);
  assert.deepEqual(files.undeclared, ['a\\b/z.csv']);
});

void test('each sharded file whose split has a refused name is a problem, and so are the data files beside the shards', () => {
  assert.deepEqual(
    problemsOfSearch([
      'b.csv',
      'data/a-b-00000-of-00002.csv',
      'data/a-b-00001-of-00002.csv',
      'data/train-00000-of-00001.csv',
      'data/-00000-of-00001.csv',
    ]),
    [
      {
        kind: 'refused-split-name',
        config: 'default',
        file: 'data/-00000-of-00001.csv',
        split: '',
      },
      {
        kind: 'refused-split-name',
        config: 'default',
        file: 'data/a-b-00000-of-00002.csv',
        split: 'a-b',
      },
      {
        kind: 'refused-split-name',
        config: 'default',
        file: 'data/a-b-00001-of-00002.csv',
        split: 'a-b',
      },
      { kind: 'unplaced-files', config: 'default', files: ['b.csv'] },
    ],
  );
});

void test('each keyword names its split, as a folder and before the suffix of a file', () => {
  const keywords = {
    train: ['train', 'training'],
    validation: ['validation', 'valid', 'dev', 'val'],
    test: ['test', 'testing', 'eval', 'evaluation'],
  };
  const named = Object.entries(keywords).flatMap(([split, each]) =>
    each.flatMap((keyword) =>
      [`${keyword}/a.csv`, `b-${keyword}_1/a.csv`, `a_${keyword}.csv`].map(
        (path) => ({ path, split }),
      ),
    ),
  );

  const found = named.map(({ path }) => {
    const { configs } = DatasetCard.parse('README.md', '').resolve([path]);
    return configs.map(shown);
  });

  assert.deepEqual(
    found,
    named.map(({ path, split }) => [
      { name: 'default', splits: [[split, [path]]] },
    ]),
  );
  // The last rule gives train too, but it leaves no file out.
  assert.deepEqual(problemsOfSearch(['training.csv', 'z.csv']), [
    { kind: 'unplaced-files', config: 'default', files: ['z.csv'] },
  ]);
});

void test('the split of a rule whose files are no data files is not given', () => {
  const { configs } = DatasetCard.parse('README.md', '').resolve([
    'train/a.png',
    'test/a.csv',
    'test/a.png',
  ]);

  assert.deepEqual(configs.map(shown), [
    { name: 'default', splits: [['test', ['test/a.csv']]] },
  ]);
  assert.deepEqual(problemsOfSearch(['train/a.png']), [
    { kind: 'no-data-files', config: 'default' },
  ]);
});
