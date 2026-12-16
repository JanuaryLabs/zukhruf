import assert from 'node:assert/strict';

import { parse } from 'yaml';

import { test } from '@zukhruf/parameterized-test';

import { DatasetCard, type Features } from './index.ts';

// The front matter of a card as one mapping of YAML.
const front = (card: DatasetCard): Readonly<Record<string, unknown>> => {
  const [, yaml = ''] = card.toString().split(/^---\n/m);
  return parse(yaml);
};

// A config of every kind of feature: a Value, a list of Values, a list of
// structs and a struct, as Features._to_yaml_list writes them.
const EVENTS: Features = new Map([
  ['_id', { dtype: 'string' }],
  ['created_at_ms', { dtype: 'int64' }],
  ['tags', { list: { dtype: 'string' } }],
  [
    'events',
    {
      list: {
        struct: new Map([
          ['session', { dtype: 'string' }],
          ['at_ms', { dtype: 'timestamp[ms]' }],
        ]),
      },
    },
  ],
  [
    'author',
    {
      struct: new Map([
        ['name', { dtype: 'string' }],
        ['scores', { list: { list: { dtype: 'float32' } } }],
      ]),
    },
  ],
]);

const EVENTS_YAML = `  features:
  - name: _id
    dtype: string
  - name: created_at_ms
    dtype: int64
  - name: tags
    list: string
  - name: events
    list:
    - name: session
      dtype: string
    - name: at_ms
      dtype: timestamp[ms]
  - name: author
    struct:
    - name: name
      dtype: string
    - name: scores
      list:
        list: float32
`;

void test.each(
  [
    {
      form: 'one mapping with no config_name, the config default',
      card: `---\ndataset_info:\n${EVENTS_YAML}---\n`,
      config: 'default',
    },
    {
      form: 'one mapping with a config_name',
      card: `---\ndataset_info:\n  config_name: history\n${EVENTS_YAML}---\n`,
      config: 'history',
    },
    {
      form: 'a list of configs',
      card: `---\ndataset_info:\n- config_name: corpus\n  features:\n  - name: _id\n    dtype: string\n- config_name: history\n${EVENTS_YAML}---\n`,
      config: 'history',
    },
  ],
  ({ form, card, config }) =>
    test(`features reads dataset_info written as ${form}`, () => {
      // Arrange
      const parsed = DatasetCard.parse('README.md', card);

      // Act
      const features = parsed.features(config);

      // Assert
      assert.deepEqual(features, EVENTS);
    }),
);

void test('features reads the older sequence key and a list written as a mapping, as datasets reads them', () => {
  // Arrange
  const card = DatasetCard.parse(
    'README.md',
    `---
dataset_info:
  features:
  - name: tags
    sequence: string
  - name: scores
    list:
      dtype: float64
---
`,
  );

  // Act
  const features = card.features('default');

  // Assert
  assert.deepEqual(
    features,
    new Map([
      ['tags', { list: { dtype: 'string' } }],
      ['scores', { list: { dtype: 'float64' } }],
    ]),
  );
});

void test('features reads a sequence of named columns as a struct of a list of each column, as datasets reads the older Sequence of a dict', () => {
  // Arrange
  const card = DatasetCard.parse(
    'README.md',
    `---
dataset_info:
  features:
  - name: answers
    sequence:
    - name: text
      dtype: string
    - name: start
      dtype: int32
---
`,
  );

  // Act
  const features = card.features('default');

  // Assert
  assert.deepEqual(
    features,
    new Map([
      [
        'answers',
        {
          struct: new Map([
            ['text', { list: { dtype: 'string' } }],
            ['start', { list: { dtype: 'int32' } }],
          ]),
        },
      ],
    ]),
  );
});

void test('features is undefined for a config that dataset_info does not declare, and for a card with no dataset_info', () => {
  // Arrange
  const declared = DatasetCard.parse(
    'README.md',
    `---\ndataset_info:\n- config_name: corpus\n  features:\n  - name: _id\n    dtype: string\n---\n`,
  );
  const empty = DatasetCard.parse('README.md', '---\n---\n');

  // Act
  const other = declared.features('queries');
  const none = empty.features('corpus');

  // Assert
  assert.equal(other, undefined);
  assert.equal(none, undefined);
});

void test('withFeatures adds the features of a new config and keeps the other configs, the other keys and the text of the card', () => {
  // Arrange
  const card = DatasetCard.parse(
    'README.md',
    `---
pretty_name: agent-backlog
dataset_info:
  config_name: queries
  features:
  - name: text
    dtype: string
  splits:
  - name: test
    num_examples: 2
configs:
- config_name: queries
  data_files: queries.jsonl
---
# agent-backlog
`,
  );

  // Act
  const written = card.withFeatures('history', EVENTS);

  // Assert
  const reread = DatasetCard.parse('README.md', written.toString());
  assert.deepEqual(reread.features('history'), EVENTS);
  assert.deepEqual(
    reread.features('queries'),
    new Map([['text', { dtype: 'string' }]]),
  );
  assert.deepEqual(front(written), {
    pretty_name: 'agent-backlog',
    dataset_info: [
      {
        config_name: 'history',
        features: parse(EVENTS_YAML).features,
      },
      {
        config_name: 'queries',
        features: [{ name: 'text', dtype: 'string' }],
        splits: [{ name: 'test', num_examples: 2 }],
      },
    ],
    configs: [{ config_name: 'queries', data_files: 'queries.jsonl' }],
  });
  assert.ok(written.toString().endsWith('---\n# agent-backlog\n'));
});

void test('withFeatures replaces the features of a config and keeps its other keys', () => {
  // Arrange
  const card = DatasetCard.parse(
    'README.md',
    `---
dataset_info:
- config_name: corpus
  features:
  - name: _id
    dtype: string
- config_name: queries
  features:
  - name: _id
    dtype: string
  splits:
  - name: queries
    num_examples: 4
---
`,
  );
  const features: Features = new Map([
    ['_id', { dtype: 'string' }],
    ['text', { dtype: 'string' }],
    ['at', { dtype: 'timestamp[ms]' }],
  ]);

  // Act
  const written = card.withFeatures('queries', features);

  // Assert
  assert.deepEqual(front(written)['dataset_info'], [
    { config_name: 'corpus', features: [{ name: '_id', dtype: 'string' }] },
    {
      config_name: 'queries',
      features: [
        { name: '_id', dtype: 'string' },
        { name: 'text', dtype: 'string' },
        { name: 'at', dtype: 'timestamp[ms]' },
      ],
      splits: [{ name: 'queries', num_examples: 4 }],
    },
  ]);
});

void test('withFeatures writes every feature in the YAML of Features._to_yaml_list, and a card with features and no config writes no configs', () => {
  // Arrange
  const card = DatasetCard.parse('README.md', '---\n---\n');

  // Act
  const written = card.withFeatures('history', EVENTS);

  // Assert
  assert.equal(
    written.toString(),
    `---\ndataset_info:\n- config_name: history\n${EVENTS_YAML}---\n`,
  );
});

void test('a card parsed from empty front matter has no config and no features, and writes no configs and no dataset_info', () => {
  // Arrange
  const card = DatasetCard.parse('README.md', '---\n---\n');

  // Act
  const text = card.toString();

  // Assert
  assert.deepEqual(card.names(), []);
  assert.equal(card.features('default'), undefined);
  assert.equal(text, '---\n---\n');
});

void test('toString leaves out an empty configs and an empty dataset_info list and keeps the other keys', () => {
  // Arrange
  const card = DatasetCard.parse(
    'README.md',
    '---\npretty_name: agent-backlog\nconfigs: []\ndataset_info: []\n---\n# agent-backlog\n',
  );

  // Act
  const text = card.toString();

  // Assert
  assert.equal(text, '---\npretty_name: agent-backlog\n---\n# agent-backlog\n');
});

void test('toString then parse gives back the configs and the features of each config', () => {
  // Arrange
  const card = DatasetCard.parse('README.md', '---\n---\n')
    .withSplit('history', 'train', 'item-history.jsonl')
    .withFeatures('history', EVENTS)
    .withSplit('corpus', 'corpus', 'corpus.jsonl')
    .withFeatures('corpus', new Map([['_id', { dtype: 'string' }]]));

  // Act
  const reread = DatasetCard.parse('README.md', card.toString());

  // Assert
  assert.deepEqual(reread.names(), ['history', 'corpus']);
  assert.deepEqual(
    reread.dataFiles('history'),
    new Map([['train', ['item-history.jsonl']]]),
  );
  assert.deepEqual(reread.features('history'), EVENTS);
  assert.deepEqual(
    reread.features('corpus'),
    new Map([['_id', { dtype: 'string' }]]),
  );
  assert.equal(reread.toString(), card.toString());
});

void test.each(
  [
    {
      problem: 'an unknown dtype',
      features: '  - name: at\n    dtype: datetime\n',
      error:
        /^TypeError: The column "at" of the config "default" of README\.md has the dtype "datetime", which is none of the dtypes of a Value of Hugging Face datasets: null, bool, /,
    },
    {
      problem: 'an unknown dtype inside a list of structs',
      features:
        '  - name: events\n    list:\n    - name: at\n      dtype: timestamp[ms, tz=UTC]\n',
      error:
        /^TypeError: The column "at" of the config "default" of README\.md has the dtype "timestamp\[ms, tz=UTC\]"/,
    },
    {
      problem: 'a column with no name',
      features: '  - dtype: string\n',
      error:
        /^TypeError: Each feature of the config "default" of README\.md has a name, not \{"dtype":"string"\}$/,
    },
    {
      problem: 'a column with two kinds',
      features: '  - name: text\n    dtype: string\n    list: string\n',
      error:
        /^TypeError: The column "text" of the config "default" of README\.md is one of \{ dtype \}, \{ list \} or \{ struct \}, not \{"dtype":"string","list":"string"\}$/,
    },
    {
      problem: 'a class label',
      features:
        '  - name: label\n    dtype:\n      class_label:\n        names:\n          "0": no\n',
      error:
        /^TypeError: The column "label" of the config "default" of README\.md is one of \{ dtype \}, \{ list \} or \{ struct \}/,
    },
    {
      problem: 'a large list',
      features: '  - name: tags\n    large_list: string\n',
      error:
        /^TypeError: The column "tags" of the config "default" of README\.md is one of \{ dtype \}, \{ list \} or \{ struct \}, not \{"large_list":"string"\}$/,
    },
    {
      problem: 'a column twice',
      features:
        '  - name: text\n    dtype: string\n  - name: text\n    dtype: string\n',
      error:
        /^RangeError: The features of the config "default" of README\.md have the column "text" twice$/,
    },
  ],
  ({ problem, features, error }) =>
    test(`features refuses ${problem}, and names the card and the config`, () => {
      // Arrange
      const card = DatasetCard.parse(
        'README.md',
        `---\ndataset_info:\n  features:\n${features}---\n`,
      );

      // Act
      const read = () => card.features('default');

      // Assert
      assert.throws(read, (thrown: unknown) => error.test(String(thrown)));
    }),
);

void test.each(
  [
    {
      problem: 'dataset_info that is not a mapping or a list',
      card: '---\ndataset_info: text\n---\n',
      error:
        /^TypeError: The dataset_info of README\.md is a mapping or a list of mappings, not "text"$/,
    },
    {
      problem: 'a config twice in dataset_info',
      card: '---\ndataset_info:\n- config_name: corpus\n- config_name: corpus\n---\n',
      error:
        /^RangeError: The dataset_info of README\.md has the config "corpus" more than once$/,
    },
  ],
  ({ problem, card, error }) =>
    test(`parse refuses ${problem}`, () => {
      // Act
      const read = () => DatasetCard.parse('README.md', card);

      // Assert
      assert.throws(read, (thrown: unknown) => error.test(String(thrown)));
    }),
);
