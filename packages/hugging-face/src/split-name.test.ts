import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DatasetCard, isSplitName } from './index.ts';

// Whether datasets 5.2.0 takes each name: `re.match(_split_re, …)`, for a card
// (utils/metadata.py:96) and for the search (data_files.py:280). Of these names,
// the recorded cases hold `train` and `a..b` only.
const NAMES = {
  train: true,
  données: true,
  'a.b': true,
  dev_small: true,
  train2: true,
  'held-out': false,
  'my split': false,
  'a..b': false,
  '': false,
  // An e and a combining accent, which \w of Python does not take.
  'e\u0301te': false,
};

void test('isSplitName takes the names that datasets takes for a split, such as a letter of any script', () => {
  const taken = Object.keys(NAMES).map((name) => [name, isSplitName(name)]);

  assert.deepEqual(Object.fromEntries(taken), NAMES);
});

void test('the search files the shards of a split under its own name, also when it has a letter outside ASCII', () => {
  const { configs } = DatasetCard.parse('README.md', '').resolve([
    'data/données-00000-of-00001.parquet',
  ]);

  assert.deepEqual(configs, [
    {
      kind: 'resolved',
      name: 'default',
      splits: new Map([['données', ['data/données-00000-of-00001.parquet']]]),
    },
  ]);
});

void test('the search refuses the split of a sharded file for the same names as isSplitName', () => {
  const kinds = Object.keys(NAMES).map((name) => {
    const { configs } = DatasetCard.parse('README.md', '').resolve([
      `data/${name}-00000-of-00001.parquet`,
    ]);
    return [name, configs.every(({ kind }) => kind === 'resolved')];
  });

  assert.deepEqual(Object.fromEntries(kinds), NAMES);
});
