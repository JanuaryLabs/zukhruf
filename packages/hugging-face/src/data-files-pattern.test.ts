// The matcher is internal: no export gives the answer of fsspec before the files
// that datasets skips are taken out, so these tests import the module itself.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { matchPattern, patternMatcher } from './data-files-pattern.ts';

/** Each pattern with the answer of fsspec 2026.9.0 for each path. */
type Recorded = Readonly<
  Record<string, 'raises' | Readonly<Record<string, boolean>>>
>;

function isRecorded(value: unknown): value is Recorded {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).every(
      (answers: unknown) =>
        answers === 'raises' ||
        (typeof answers === 'object' &&
          answers !== null &&
          Object.values(answers).every(
            (answer: unknown) => typeof answer === 'boolean',
          )),
    )
  );
}

/** The table that scripts/record.py wrote. */
function readRecorded(): Recorded {
  const recorded: unknown = JSON.parse(
    readFileSync(
      new URL('./testing/glob-translate.json', import.meta.url),
      'utf8',
    ),
  );
  assert.ok(isRecorded(recorded));
  return recorded;
}

void test('every recorded answer of fsspec is given or refused, except for a pattern and a path that a card and a listing cannot hold', () => {
  const differences = Object.entries(readRecorded()).flatMap(
    ([pattern, answers]) =>
      answers === 'raises'
        ? patternMatcher(pattern) === undefined
          ? []
          : [[pattern, answers]]
        : Object.entries(answers)
            .filter(([path, expected]) => {
              const matches = patternMatcher(pattern);
              return matches !== undefined && matches(path) !== expected;
            })
            .map(([path]) => [pattern, path]),
  );

  assert.deepEqual(differences, [
    ['**/*', 'd/'], // The path of a file does not end with a slash.
    ['d//*', 'd/a'], // The card refuses a pattern with an empty part.
  ]);
});

void test('the recorded patterns that are refused are those of five forms', () => {
  const refused = Object.keys(readRecorded()).filter(
    (pattern) => patternMatcher(pattern) === undefined,
  );

  assert.deepEqual(
    refused.toSorted(),
    [
      ...['[^a].parquet', '[^b].parquet'],
      ...['[[:alpha:]].parquet'],
      ...['[\\a].parquet', '\\*.parquet'],
      ...['**.parquet', 'a**', 'd/a**b/c', '***'],
      ...['[!a].parquet', '[!]a].parquet', 'a[!b]c'],
    ].toSorted(),
  );
});

void test('a bracket that its own part does not close is text, and no refusal', () => {
  assert.deepEqual(matchPattern('a[!/b]*', ['a[!/b]c', 'ac']), {
    kind: 'matched',
    files: ['a[!/b]c'],
  });
});

void test('a pattern with no star, question mark or bracket is compared as text', () => {
  assert.deepEqual(
    matchPattern('{a,b}\\.parquet', ['a.parquet', '{a,b}\\.parquet']),
    { kind: 'matched', files: ['{a,b}\\.parquet'] },
  );
});

void test('the matches come in the order of their UTF-8 bytes', () => {
  assert.deepEqual(
    matchPattern('**', ['😀', 'a0', 'a/x', '～', 'a', 'a-b', 'B']),
    { kind: 'matched', files: ['B', 'a', 'a-b', 'a/x', 'a0', '～', '😀'] },
  );
});

void test('a hidden file or folder is given only to a pattern with as many hidden parts', () => {
  const paths = ['a', '.b', '.h/c', '.h/.d'];

  assert.deepEqual(matchPattern('**', paths), {
    kind: 'matched',
    files: ['a'],
  });
  assert.deepEqual(matchPattern('.*', paths), {
    kind: 'matched',
    files: ['.b'],
  });
  assert.deepEqual(matchPattern('.h/*', paths), {
    kind: 'matched',
    files: ['.h/c'],
  });
  assert.deepEqual(matchPattern('.h/.*', paths), {
    kind: 'matched',
    files: ['.h/.d'],
  });
});

void test('a folder that starts with two underscores is given only to a pattern with as many such folders, and a file with such a name always', () => {
  const paths = ['__a', '__x/c', 'd/c'];

  assert.deepEqual(matchPattern('**', paths), {
    kind: 'matched',
    files: ['__a', 'd/c'],
  });
  assert.deepEqual(matchPattern('__*/*', paths), {
    kind: 'matched',
    files: ['__x/c'],
  });
});

void test('a name that datasets ignores is given only to a pattern with that base name', () => {
  const paths = [
    'README.md',
    'a.json',
    'config.json',
    'd/config.json',
    'dataset_dict.json',
    'dataset_info.json',
    'dataset_infos.json',
    'dummy_data.zip',
  ];

  assert.deepEqual(matchPattern('**', paths), {
    kind: 'matched',
    files: ['a.json'],
  });
  assert.deepEqual(matchPattern('**/config.json', paths), {
    kind: 'matched',
    files: ['config.json', 'd/config.json'],
  });
  assert.deepEqual(matchPattern('README.md', paths), {
    kind: 'matched',
    files: ['README.md'],
  });
});
