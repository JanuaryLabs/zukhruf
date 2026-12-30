import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import { report } from '@zukhruf/errors';

import {
  CardAliasError,
  CardNameError,
  CardPathError,
  CardRepeatError,
  CardValueError,
  CardYamlError,
  type DataFilesPatterns,
  DatasetCard,
  RefusedCardError,
  TwoDefaultConfigsError,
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
  }[];
}

interface Oracle {
  readonly cases: Readonly<Record<string, Answer>>;
  readonly divergences: readonly {
    readonly case: string;
    readonly package: Answer;
  }[];
  readonly written: Readonly<
    Record<string, { readonly text: string; readonly written: string }>
  >;
}

function isOracle(value: unknown): value is Oracle {
  return (
    typeof value === 'object' &&
    value !== null &&
    'cases' in value &&
    'divergences' in value &&
    'written' in value
  );
}

const testing = new URL('./testing/', import.meta.url);

/** The table that scripts/record.py wrote. */
function readOracle(): Oracle {
  const oracle: unknown = JSON.parse(
    readFileSync(new URL('datasets-5.2.0.json', testing), 'utf8'),
  );
  assert.ok(isOracle(oracle));
  return oracle;
}

/** The card of a case folder, as a reader of the folder makes it. */
function readCase(name: string): DatasetCard | 'refused' {
  const [readme, yaml] = ['README.md', '.huggingface.yaml'].map((file) => {
    const url = new URL(`cases/${name}/${file}`, testing);
    return existsSync(url) ? readFileSync(url, 'utf8') : undefined;
  });
  try {
    const card = DatasetCard.parse('README.md', readme ?? '');
    return yaml === undefined
      ? card
      : card.replacedBy('.huggingface.yaml', yaml);
  } catch (error) {
    if (error instanceof RefusedCardError) return 'refused';
    throw error;
  }
}

const oneConfig = (keys: string) =>
  `---\nconfigs:\n- config_name: x\n  ${keys}\n---\n`;

const declaredSplits = (card: DatasetCard, config: string) => [
  ...(card.config(config)?.patterns ?? []),
];

/** The name of the error that the call throws, or `accepted`. */
function outcome(call: () => unknown): string {
  try {
    call();
    return 'accepted';
  } catch (error) {
    return Error.isError(error) ? error.name : typeof error;
  }
}

/** What the call throws, or undefined. */
function thrownBy(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** The message of the RefusedCardError that the call throws. */
function refusal(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    if (error instanceof RefusedCardError) return error.message;
    throw error;
  }
  return 'accepted';
}

void test('the card of each recorded case is refused, or has the config names that datasets gives', () => {
  const { cases, divergences } = readOracle();
  const expected = Object.entries(cases).map(([name, recorded]) => {
    const answer =
      divergences.find((each) => each.case === name)?.package ?? recorded;
    // The rules 1 to 5 are of the card. An error of a later rule is about the files.
    const refused =
      answer.throws !== undefined ||
      (answer.error !== undefined && (answer.rule ?? 0) <= 5);
    return [name, refused ? 'refused' : (answer.configs ?? 'a card')];
  });

  const actual = Object.keys(cases).map((name) => [name, readCase(name)]);

  assert.equal(expected.length, 138);
  assert.deepEqual(
    actual.map(([name, card], index) => {
      if (!(card instanceof DatasetCard)) return [name, card];
      const wanted = expected[index]?.[1];
      // A card with no config is resolved to the one config `default`.
      return [
        name,
        Array.isArray(wanted)
          ? card.configs.length === 0
            ? ['default']
            : card.configs.map((config) => config.name)
          : 'a card',
      ];
    }),
    expected.map(([name, wanted]) => [
      name,
      Array.isArray(wanted)
        ? wanted.map((config: { readonly name: string }) => config.name)
        : wanted,
    ]),
  );
});

void test('the patterns of each recorded case have the recorded splits in their order, and each path is a recorded file', () => {
  const { cases, divergences } = readOracle();

  const differences = Object.entries(cases).flatMap(([name, recorded]) => {
    const answer =
      divergences.find((each) => each.case === name)?.package ?? recorded;
    const card = readCase(name);
    if (card === 'refused') return [];
    return card.configs.flatMap(({ name: config, dataDir, patterns }) => {
      const splits = answer.configs?.find(
        (each) => each.name === config,
      )?.splits;
      if (patterns === undefined || splits === undefined) return [];
      const paths = [...patterns].flatMap(([split, each]) =>
        each
          .filter((pattern) => !/[*?[]/.test(pattern))
          .map((path) => ({
            split,
            file: dataDir === undefined ? path : `${dataDir}/${path}`,
          })),
      );
      const unknown = paths.filter(
        ({ split, file }) => splits[split]?.includes(file) !== true,
      );
      const inOrder =
        Object.keys(splits).join() === [...patterns.keys()].join();
      return inOrder && unknown.length === 0 ? [] : [{ name, config, unknown }];
    });
  });

  assert.deepEqual(differences, []);
});

void test('data_files are patterns by split, with one slash at the end of a path dropped', () => {
  const forms = {
    'data_files: a.parquet': [['train', ['a.parquet']]],
    'data_files: [b/, "*.parquet/"]': [['train', ['b', '*.parquet']]],
    'data_files: [{split: test, path: [c, a]}, {split: été.1, path: b}]': [
      ['test', ['c', 'a']],
      ['été.1', ['b']],
    ],
    'data_files:': [],
    'data_dir: d': [],
  };

  const actual = Object.keys(forms).map((keys) =>
    declaredSplits(DatasetCard.parse('README.md', oneConfig(keys)), 'x'),
  );

  assert.deepEqual(actual, Object.values(forms));
});

void test('data_dir is a path with no slash at its end, and an empty one is absent', () => {
  const dataDirs = ['d', 'd/', 'd/e', '""', ''].map(
    (value) =>
      DatasetCard.parse('README.md', oneConfig(`data_dir: ${value}`)).config(
        'x',
      )?.dataDir,
  );

  assert.deepEqual(dataDirs, ['d', 'd', 'd/e', undefined, undefined]);
});

void test('a scalar is a text where PyYAML reads a text, and any other is refused', () => {
  // Probed with PyYAML 6.0.5.
  const texts = ['y', 'N', '1e3', 'e5', '08', '0o7', '2024-1-5', '+.5', 'v1'];
  const others = [
    ...['yes', 'no', 'on', 'off', 'true', '1', '1.0', '1_000', '1:30'],
    ...['0x1F', '1.5e+3', '2024-01-31', '2024-01-31 10:00:00'],
  ];

  const read = (scalar: string) =>
    DatasetCard.parse('README.md', oneConfig(`data_dir: ${scalar}`)).config('x')
      ?.dataDir;

  assert.deepEqual(texts.map(read), texts);
  assert.deepEqual(
    others.filter((other) => outcome(() => read(other)) !== 'CardValueError'),
    [],
  );
});

void test('a config name with one of the characters that datasets refuses is refused', () => {
  const characters = ['<', '>', ':', '/', '\\', '|', '?', '*'];

  const outcomes = characters.map((character) =>
    outcome(() =>
      DatasetCard.parse(
        'README.md',
        `---\nconfigs:\n- config_name: 'a${character}b'\n---\n`,
      ),
    ),
  );

  assert.deepEqual(
    outcomes,
    characters.map(() => 'CardNameError'),
  );
});

void test('a byte-order mark before the front matter makes it text, as in huggingface_hub', () => {
  const text = `\uFEFF${oneConfig('data_files: a')}`;

  const card = DatasetCard.parse('README.md', text);

  assert.deepEqual(card.configs, []);
  assert.equal(card.toString(), text);
});

void test('a refusal names the file, and a host may print it', () => {
  const card = DatasetCard.parse('README.md', oneConfig('data_files: a'));

  assert.throws(
    () => card.replacedBy('.huggingface.yaml', 'configs: 1'),
    (error) => {
      assert.ok(error instanceof RefusedCardError);
      assert.deepEqual(report(error), {
        kind: 'operational',
        message: '.huggingface.yaml: the configs are a list, not 1',
      });
      return true;
    },
  );
});

void test('the refusal of a split name names the config, the file and the split, and says the rule', () => {
  assert.throws(
    () =>
      DatasetCard.parse(
        'README.md',
        '---\nconfigs:\n- config_name: pages\n  data_files: [{ split: held-out, path: a.csv }]\n---\n',
      ),
    (error) => {
      assert.ok(error instanceof RefusedCardError);
      assert.equal(
        error.message,
        'README.md: the config "pages" has the split "held-out", which datasets does not take as the name of a split: a name is words of letters, digits and underscores, joined by dots',
      );
      return true;
    },
  );
});

void test('an alias inside its own anchor is refused', () => {
  assert.throws(
    () => DatasetCard.parse('README.md', '---\na: &a [*a]\n---\n'),
    CardAliasError,
  );
});

void test('the refusal of each rule is one line that starts with the file, and names the config that breaks it', () => {
  const refusals = {
    'configs: 1': 'README.md: the configs are a list, not 1',
    'configs: [{ config_name: a }, { config_name: a }]':
      'README.md: the config "a" is declared twice',
    'configs: [{ config_name: default }, { config_name: b, default: true }]':
      'README.md: two configs are the default, "default" and "b"',
    'configs: [{ data_files: a }]':
      "README.md: each config has a config_name that is a text, not { data_files: 'a' }",
    'configs: [{ config_name: a/b }]':
      'README.md: the config "a/b" has one of < > : / \\ | ? * in its name, which Hugging Face datasets refuses',
    'configs: [{ config_name: a, default: 1 }]':
      'README.md: the config "a" has a default that is true or false, not 1',
    'configs: [{ config_name: a, data_dir: 1 }]':
      'README.md: the config "a" has a data_dir that is a text, not 1',
    'configs: [{ config_name: a, data_files: ./a }]':
      'README.md: the config "a" names "./a": a path is relative to the root of the dataset, with no empty, "." or ".." part and no lone surrogate',
    'configs: [{ config_name: a, data_files: [{ split: t, path: a }, { split: t, path: b }] }]':
      'README.md: the config "a" has the split "t" twice',
    'configs: [{ config_name: a, data_files: [{ split: "a\\nb", path: a }] }]':
      'README.md: the config "a" has the split "a\\nb", which datasets does not take as the name of a split: a name is words of letters, digits and underscores, joined by dots',
    'configs: [{ config_name: a, data_files: [{ split: 1, path: a }] }]':
      'README.md: the config "a" has a split that is a text, not 1',
    'configs: [{ config_name: a, data_files: [{ splt: t, path: a }] }]':
      'README.md: the config "a" has a split that is a text, not undefined',
    'configs: [{ config_name: a, data_files: [] }]':
      'README.md: the config "a" has data_files that are a path, a list of paths or a list of { split, path }, and no list is empty, not []',
    '- 1': 'README.md: the YAML is a mapping, not [ 1 ]',
    '[1, 2, 3, 4, 5, 6, 7, 8]':
      'README.md: the YAML is a mapping, not [ 1, 2, 3, 4, 5, 6, 7, 8 ]',
  };

  const messages = Object.keys(refusals).map((yaml) =>
    refusal(() => DatasetCard.parse('README.md', `---\n${yaml}\n---\n`)),
  );

  assert.deepEqual(messages, Object.values(refusals));
});

void test('a refusal of each class is a RefusedCardError too, and report calls it operational', () => {
  const classes = {
    'a: "b': CardYamlError,
    'a: *nope': CardAliasError,
    '- 1': CardValueError,
    'configs: [{ config_name: a }, { config_name: a }]': CardRepeatError,
    'configs: [{ config_name: a, data_files: [{ split: t, path: a }, { split: t, path: b }] }]':
      CardRepeatError,
    'configs: [{ config_name: default }, { config_name: b, default: true }]':
      TwoDefaultConfigsError,
    'configs: [{ config_name: a/b }]': CardNameError,
    'configs: [{ config_name: a, data_files: [{ split: a-b, path: a }] }]':
      CardNameError,
    'configs: [{ config_name: a, data_files: [{ split: 1, path: a }] }]':
      CardValueError,
    'configs: [{ config_name: a, data_files: [{ splt: t, path: a }] }]':
      CardValueError,
    'configs: [{ config_name: a, data_files: ./a }]': CardPathError,
  };

  const refusals = Object.keys(classes).map((yaml) => {
    const error = thrownBy(() =>
      DatasetCard.parse('README.md', `---\n${yaml}\n---\n`),
    );
    return { error, report: report(error).kind };
  });

  assert.deepEqual(
    refusals.filter(({ error }) => !(error instanceof RefusedCardError)),
    [],
  );
  assert.deepEqual(
    refusals.map(({ error, report: kind }) => [
      Object.values(classes).find((leaf) => error instanceof leaf),
      kind,
    ]),
    Object.values(classes).map((leaf) => [leaf, 'operational']),
  );
});

void test('the refusal of YAML that cannot be read is one line, with the line of README.md and not of its front matter', () => {
  const refusals = {
    '---\nlicense: mit\na: 1\na: 2\n---\n':
      'README.md: line 4: the YAML cannot be read: Map keys must be unique',
    '\n\n---\na: 1\na: 2\n---\n':
      'README.md: line 5: the YAML cannot be read: Map keys must be unique',
    '\r\n\r\n---\r\na: 1\r\na: 2\r\n---\r\n':
      'README.md: line 5: the YAML cannot be read: Map keys must be unique',
    '---\ra: 1\ra: 2\r---\n':
      'README.md: line 3: the YAML cannot be read: Map keys must be unique',
    '---\nlicense: mit\na: *nope\n---\n':
      'README.md: line 3: the YAML cannot be read: Unresolved alias (the anchor must be set before the alias): "nope"',
    '---\na: *late\nb: &late 1\n---\n':
      'README.md: line 2: the YAML cannot be read: Unresolved alias (the anchor must be set before the alias): "late"',
    '---\nlicense: mit\na: &a [*a]\n---\n':
      'README.md: line 3: the alias "a" is inside its own anchor',
    '---\na: 1\nhello\nb: 2\n---\n':
      'README.md: line 3: the YAML cannot be read: Implicit keys need to be on a single line',
    '---\nlicense: "\\x4\n  1"\n---\n':
      'README.md: line 2: the YAML cannot be read: Invalid escape sequence \\x4\\n',
    '---\na: !!omap [ "x\\ny": 1, "x\\ny": 2 ]\n---\n':
      'README.md: line 2: the YAML cannot be read: Ordered maps must not include duplicate keys: x\\ny',
    '---\na: !!omap [ "x\\ry": 1, "x\\ry": 2 ]\n---\n':
      'README.md: line 2: the YAML cannot be read: Ordered maps must not include duplicate keys: x\\ny',
    [`---\na: &a 1\nb: [${'*a, '.repeat(200)}]\n---\n`]:
      'README.md: the YAML cannot be read: Excessive alias count indicates a resource exhaustion attack',
  };

  const messages = Object.keys(refusals).map((text) =>
    refusal(() => DatasetCard.parse('README.md', text)),
  );

  assert.deepEqual(messages, Object.values(refusals));
});

void test('a merge key whose value is no mapping and no list of mappings is refused with its line', () => {
  const merge =
    'the YAML cannot be read: Merge sources must be maps or map aliases';
  const refusals = {
    'a: { <<: 1 }': `README.md: line 2: ${merge}`,
    'b: &b 1\n<<: *b': `README.md: line 3: ${merge}`,
    '<<:': `README.md: line 2: ${merge}`,
    'b: &b { x: 1 }\nc:\n  <<: [*b, 1]': `README.md: line 4: ${merge}`,
    'b: &b { x: 1 }\nc: { <<: *b }\nd: { <<: [*b] }\ne: { <<: 1 }': `README.md: line 5: ${merge}`,
    '!!str <<: 1': `README.md: line 2: ${merge}`,
    '%YAML 1.2\n--- # c\na: { <<: 1 }\nb: { !!merge <<: 1 }': `README.md: line 5: ${merge}`,
    'a: 1\n<<: *nope':
      'README.md: line 3: the YAML cannot be read: Unresolved alias (the anchor must be set before the alias): "nope"',
  };

  const messages = Object.keys(refusals).map((yaml) =>
    refusal(() => DatasetCard.parse('README.md', `---\n${yaml}\n---\n`)),
  );

  assert.deepEqual(messages, Object.values(refusals));
});

void test('a merge of a mapping, of a list of mappings or of an alias of either is read, and so is << where it is a key as any other', () => {
  const yamls = [
    '<<: { x: 1 }',
    'b: &b { x: 1 }\n<<: *b',
    'b: &b { x: 1 }\n<<: [*b, { y: 1 }]',
    'b: &b [{ x: 1 }]\n<<: *b',
    '<<: []',
    '"<<": 1',
    'a: !!omap [ <<: 1 ]',
    '%YAML 1.2\n--- # c\na: { <<: 1 }\nconfigs: [{ config_name: x, data_files: a.csv }]',
  ];

  const outcomes = yamls.map((yaml) =>
    outcome(() => DatasetCard.parse('README.md', `---\n${yaml}\n---\n`)),
  );

  assert.deepEqual(
    outcomes,
    yamls.map(() => 'accepted'),
  );
});

void test('a YAML that is parsed and has no value is refused with no line, since the fault has none', () => {
  const refusals = {
    'a: !!omap [ &x k: 1, *x : 2 ]':
      'README.md: the YAML cannot be read: Ordered maps must not include duplicate keys',
    'a: { ? [ &c\u0001 v ] : 1 }':
      'README.md: the YAML cannot be read: Anchor must not contain whitespace or control characters: "c\\u0001"',
  };

  const messages = Object.keys(refusals).map((yaml) =>
    refusal(() => DatasetCard.parse('README.md', `---\n${yaml}\n---\n`)),
  );

  assert.deepEqual(messages, Object.values(refusals));
});

void test('the refusal of a .huggingface.yaml has the line of that file', () => {
  const card = DatasetCard.parse('README.md', '\n\n---\nlicense: mit\n---\n');

  const messages = ['a: 1\na: 2\n', '\na: 1\nb: *nope\n'].map((yaml) =>
    refusal(() => card.replacedBy('.huggingface.yaml', yaml)),
  );

  assert.deepEqual(messages, [
    '.huggingface.yaml: line 2: the YAML cannot be read: Map keys must be unique',
    '.huggingface.yaml: line 3: the YAML cannot be read: Unresolved alias (the anchor must be set before the alias): "nope"',
  ]);
});

void test('configsFile is the file of replacedBy when its YAML has the key configs, also with no config in it', () => {
  const card = DatasetCard.parse('README.md', oneConfig('data_files: a'));

  const files = [
    'configs:\n- config_name: corpus\n',
    'configs: []\n',
    'configs:\n',
  ].map((yaml) => card.replacedBy('.huggingface.yaml', yaml).configsFile);

  assert.deepEqual(
    files,
    files.map(() => '.huggingface.yaml'),
  );
  assert.equal(files.length, 3);
});

void test('configsFile stays the file that gave the configs when the YAML of replacedBy has other keys only', () => {
  const card = DatasetCard.parse('repo', oneConfig('data_files: a'));

  const untouched = card.replacedBy('.huggingface.yaml', 'license: mit\n');
  const twice = card
    .replacedBy('first.yaml', 'configs: []\n')
    .replacedBy('second.yaml', 'license: mit\n');

  assert.equal(card.configsFile, 'repo');
  assert.equal(untouched.configsFile, 'repo');
  assert.equal(twice.configsFile, 'first.yaml');
});

void test('configsFile of a card that withSplit or withSplits gives is the file of the card, whose text has every config', () => {
  const card = DatasetCard.parse('README.md', '').replacedBy(
    '.huggingface.yaml',
    'configs:\n- config_name: corpus\n',
  );

  const files = [
    card.withSplit('corpus', 'train', 'a'),
    card.withSplits('corpus', new Map([['train', ['a']]])),
  ].map(({ configsFile }) => configsFile);

  assert.equal(card.configsFile, '.huggingface.yaml');
  assert.deepEqual(files, ['README.md', 'README.md']);
});

void test('replacedBy takes the place of the keys that the YAML has, and keeps the others and the text', () => {
  const card = DatasetCard.parse(
    'README.md',
    '---\nlicense: mit\nconfigs: &all\n- config_name: x\nsame: *all\n---\n# T\n',
  );

  const replaced = card.replacedBy(
    '.huggingface.yaml',
    'configs:\n- config_name: over\n  data_files: b.parquet\n',
  );

  assert.equal(
    replaced.toString(),
    '---\nlicense: mit\nconfigs:\n- config_name: over\n  data_files: b.parquet\nsame:\n- config_name: x\n---\n# T\n',
  );
  assert.deepEqual(
    card.configs.map(({ name }) => name),
    ['x'],
  );
});

void test('replacedBy writes a scalar of the YAML as its author wrote it', () => {
  const card = DatasetCard.parse('README.md', '# T\n');

  const replaced = card.replacedBy(
    '.huggingface.yaml',
    'rate: 1.0e-5\nid: 12345678901234567890\n',
  );

  assert.equal(
    replaced.toString(),
    '---\nrate: 1.0e-5\nid: 12345678901234567890\n---\n# T\n',
  );
});

void test('replacedBy with a YAML that has no key gives an equal card', () => {
  const card = DatasetCard.parse('README.md', oneConfig('data_files: a'));

  const replaced = ['', '# nothing', '{}'].map((yaml) =>
    card.replacedBy('.huggingface.yaml', yaml).toString(),
  );

  assert.deepEqual(new Set(replaced), new Set([card.toString()]));
});

void test('withSplit writes the text that datasets writes for a merged config', () => {
  const recorded = readOracle().written['config-merged'];
  assert.ok(recorded);

  const card = DatasetCard.parse('README.md', recorded.text).withSplit(
    'm',
    'train',
    'm.parquet',
  );

  assert.equal(card.toString(), recorded.written);
});

void test('withSplit sorts the configs by the bytes of their names', () => {
  const card = ['😀', 'a', '～', 'B'].reduce(
    (each, name) => each.withSplit(name, 'train', 'a.parquet'),
    DatasetCard.parse('README.md', ''),
  );

  assert.deepEqual(
    card.configs.map(({ name }) => name),
    ['B', 'a', '～', '😀'],
  );
});

void test('withSplit replaces the entry of the split in its place, and keeps the other splits, the other keys and the first card', () => {
  const text =
    '---\nlicense: mit # why\nconfigs:\n- config_name: x\n  version: 1.0\n  data_files:\n  - split: train\n    path: [a, b]\n  - split: test\n    path: c\n---\n# T\n';
  const card = DatasetCard.parse('README.md', text);

  const written = card.withSplit('x', 'train', 'd').withSplit('x', 'dev', 'e');

  assert.equal(
    written.toString(),
    '---\nlicense: mit # why\nconfigs:\n- config_name: x\n  version: 1.0\n  data_files:\n  - split: train\n    path: d\n  - split: test\n    path: c\n  - split: dev\n    path: e\n---\n# T\n',
  );
  assert.deepEqual(declaredSplits(card, 'x'), [
    ['train', ['a', 'b']],
    ['test', ['c']],
  ]);
});

void test('withSplit writes in double quotes a text that PyYAML refuses without them', () => {
  // Probed with PyYAML 6.0.5. `yaml` reads each of them with no quotes too.
  const card = DatasetCard.parse('README.md', '');

  const written = ['a\tb', 'a\u2028b', 'a\u2029b'].map((path) =>
    card.withSplit('=', 'train', path).toString(),
  );

  assert.deepEqual(
    written,
    ['"a\\tb"', '"a\u2028b"', '"a\u2029b"'].map(
      (path) =>
        `---\nconfigs:\n- config_name: "="\n  data_files:\n  - split: train\n    path: ${path}\n---\n`,
    ),
  );
});

void test('withSplit throws a RangeError for a card that parse would refuse', () => {
  const card = DatasetCard.parse(
    'README.md',
    '---\nconfigs:\n- config_name: x\n- config_name: y\n  default: true\n---\n',
  );
  const refused = [
    ['a/b', 'train', 'a'],
    ['x', 'a-b', 'a'],
    ['default', 'train', 'a'],
    ...['', '/a', './a', '../a', 'a/../b', 'a//b', 'a//', 'a\uD800b'].map(
      (path) => ['x', 'train', path] as const,
    ),
  ] as const;

  const outcomes = refused.map(([config, split, path]) =>
    outcome(() => card.withSplit(config, split, path)),
  );

  assert.deepEqual(
    outcomes,
    refused.map(() => 'RangeError'),
  );
});

void test('withSplits writes the text that datasets writes when a DatasetDict with these splits is pushed: the other splits of the config go, and the other configs stay', () => {
  const recorded = readOracle().written['config-with-other-splits'];
  assert.ok(recorded);
  const card = DatasetCard.parse('README.md', recorded.text);

  const written = card.withSplits(
    'x',
    new Map([
      ['test', ['b.parquet', 'c.parquet']],
      ['dev', ['d.parquet']],
    ]),
  );

  assert.equal(written.toString(), recorded.written);
  assert.equal(card.toString(), recorded.text);
});

void test('withSplits keeps the data_dir, the default and the other keys of the config, which datasets drops', () => {
  const recorded = readOracle().written['config-with-other-keys'];
  assert.ok(recorded);
  const keys = '  data_dir: v1\n  default: true\n  columns:\n  - text\n';

  const written = DatasetCard.parse('README.md', recorded.text).withSplits(
    'x',
    new Map([['dev', ['d.parquet']]]),
  );

  assert.ok(written.toString().includes(keys));
  assert.equal(written.toString().replace(keys, ''), recorded.written);
  assert.equal(written.config('x')?.dataDir, 'v1');
});

void test('withSplits adds a config that the card lacks, in the order of the names', () => {
  const card = ['', '# T\n', oneConfig('data_files: a.parquet')].map((text) =>
    DatasetCard.parse('README.md', text).withSplits(
      'b',
      new Map([
        ['test', ['t.parquet']],
        ['dev', ['d.parquet']],
      ]),
    ),
  );

  assert.deepEqual(
    card.map((each) => each.configs.map(({ name }) => name)),
    [['b'], ['b'], ['b', 'x']],
  );
  assert.deepEqual(
    card.map((each) => declaredSplits(each, 'b')),
    card.map(() => [
      ['test', ['t.parquet']],
      ['dev', ['d.parquet']],
    ]),
  );
});

void test('withSplits throws a RangeError for a card that parse would refuse, such as a config with no split', () => {
  const card = DatasetCard.parse('README.md', oneConfig('data_files: a'));
  const refused = [
    ['x', new Map()],
    ['new', new Map()],
    ['a/b', new Map([['train', ['a']]])],
    ['x', new Map([['a-b', ['a']]])],
    ['x', new Map([['train', ['a', '../b']]])],
  ] as const satisfies readonly (readonly [string, DataFilesPatterns])[];

  const outcomes = refused.map(([config, splits]) =>
    outcome(() => card.withSplits(config, splits)),
  );

  assert.deepEqual(
    outcomes,
    refused.map(() => 'RangeError'),
  );
});

void test('a card with no key is its text alone, after an empty block only when the text would read as front matter', () => {
  const texts = {
    '# T\n': '# T\n',
    '': '',
    '---\n\n---\n# T\n': '# T\n',
    '---\n---\n# T\n': '---\n---\n# T\n',
    '---\n{}\n---\n---\na: 1\n---\n': '---\n{}\n---\n---\na: 1\n---\n',
  };

  const written = Object.keys(texts).map((text) =>
    DatasetCard.parse('README.md', text).toString(),
  );

  assert.deepEqual(written, Object.values(texts));
});

void test('a scalar that nobody changed is written as its author wrote it', () => {
  const text =
    '---\nrate: 1.0e-5\nid: 12345678901234567890\ndate: 2024-01-31 10:00:00 +03:00\nok: yes # why\n---\n';

  const card = DatasetCard.parse('README.md', text);

  assert.equal(card.toString(), text);
});

void test('a card comes back from its own text, for every front matter, text, name and path here', () => {
  const fronts = [
    '',
    '---\n\n---\n',
    '---\n{}\n---\n',
    '\n---\r\nlicense: mit\r\n---\r\n',
    '---\n---\nlicense: mit\n---\n',
    '---\n{license: mit}\n---\n',
    '---\nconfigs: []\n---\n',
    '---\nd: &d\n  data_dir: d/\nconfigs:\n- &x\n  config_name: x\n  <<: *d\n- <<: *x\n  config_name: z\n---\n',
    '---\ntext: |\n  one\n  ---\n  two\n# about them\nconfigs:\n- data_files: [a, "*/"]\n  config_name: x # why\n---\n',
  ];
  const bodies = ['', '# T\n', '\r\nT', '---\na: 1\n---\n', '---\n---\n'];
  const names = [
    ...['x', 'yes', 'y', '1e3', '08', '2024-01-31', '~', '', ' ', '=', '-'],
    ...['#a', "it's", '"', '{a}', '&a', '!a', '%', 'é', '😀', 'a, b'],
    ...['a\rb', 'a\nb', 'a\tb', 'a\u2028b', 'a '.repeat(99)],
  ];
  const cards = fronts.flatMap((front) =>
    bodies.flatMap((body) => {
      const card = DatasetCard.parse('README.md', front + body);
      return [
        card,
        ...names.map((name) =>
          card.withSplit(name, 'train', `${name}.parquet`),
        ),
      ];
    }),
  );

  const seen = (card: DatasetCard) => ({
    configs: card.configs,
    text: card.toString(),
  });

  const reread = cards.map((card) =>
    seen(DatasetCard.parse('README.md', card.toString())),
  );
  const added = names.map((name) =>
    declaredSplits(
      DatasetCard.parse('README.md', '').withSplit(name, 'train', `${name}.a`),
      name,
    ),
  );

  assert.equal(
    cards.length,
    fronts.length * bodies.length * (1 + names.length),
  );
  assert.deepEqual(reread, cards.map(seen));
  assert.deepEqual(
    added,
    names.map((name) => [['train', [`${name}.a`]]]),
  );
});
