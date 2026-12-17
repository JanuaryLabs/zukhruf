import assert from 'node:assert/strict';
import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import {
  type DirEntry,
  DirFileSystem,
  type FileSystem,
  TemporaryFiles,
  glob,
} from './index.ts';

const tree = {
  'corpus/test-00000-of-00002.parquet': 'x',
  'corpus/test-00001-of-00002.parquet': 'x',
  'corpus/train-00000.parquet': 'x',
  'a/x.txt': 'x',
  'a-b/y.txt': 'x',
  'a/b/c.txt': 'x',
  '.hidden': 'x',
  'README.md': 'x',
  'Ba.txt': 'x',
  'aa.txt': 'x',
  '！.txt': 'x',
  '\u{1F600}.txt': 'x',
  'star*.txt': 'x',
  '[x].txt': 'x',
  'q?.txt': 'x',
  'data/corpus-0.jsonl': 'x',
  'data/sub/corpus-1.jsonl': 'x',
};

const top = [
  '.hidden',
  'Ba.txt',
  'README.md',
  '[x].txt',
  'a',
  'a-b',
  'aa.txt',
  'corpus',
  'data',
  'empty',
  'q?.txt',
  'star*.txt',
  '！.txt',
  '\u{1F600}.txt',
];

// The matches are what fs.Glob(os.DirFS(dir), pattern) of Go 1.26.10 gives
// for the same tree (ADR 0017).
void test.each(
  [
    [
      'corpus/test-*',
      [
        'corpus/test-00000-of-00002.parquet',
        'corpus/test-00001-of-00002.parquet',
      ],
    ],
    ['*', top],
    [
      '*/*',
      [
        'a/b',
        'a/x.txt',
        'a-b/y.txt',
        'corpus/test-00000-of-00002.parquet',
        'corpus/test-00001-of-00002.parquet',
        'corpus/train-00000.parquet',
        'data/corpus-0.jsonl',
        'data/sub',
      ],
    ],
    ['*/*.txt', ['a/x.txt', 'a-b/y.txt']],
    ['a*/*', ['a/b', 'a/x.txt', 'a-b/y.txt']],
    ['?a.txt', ['Ba.txt', 'aa.txt']],
    ['[A-Z]*', ['Ba.txt', 'README.md']],
    [
      '[^a-z]*',
      ['.hidden', 'Ba.txt', 'README.md', '[x].txt', '！.txt', '\u{1F600}.txt'],
    ],
    ['\\**', []],
    ['star\\*.txt', ['star*.txt']],
    ['\\[x\\].txt', ['[x].txt']],
    ['q\\?.txt', ['q?.txt']],
    [
      '*.txt',
      [
        'Ba.txt',
        '[x].txt',
        'aa.txt',
        'q?.txt',
        'star*.txt',
        '！.txt',
        '\u{1F600}.txt',
      ],
    ],
    ['data/*/corpus-*', ['data/sub/corpus-1.jsonl']],
    ['nope/*', []],
    ['corpus', ['corpus']],
    [
      'corpus/test-0000[01]-of-00002.parquet',
      [
        'corpus/test-00000-of-00002.parquet',
        'corpus/test-00001-of-00002.parquet',
      ],
    ],
    ['**', top],
    ['*/', []],
    ['a/b/c.txt', ['a/b/c.txt']],
    ['a/*/c.txt', ['a/b/c.txt']],
    ['[\u{1F600}！].txt', ['！.txt', '\u{1F600}.txt']],
    ['?.txt', ['！.txt', '\u{1F600}.txt']],
    ['README.md', ['README.md']],
    ['missing.md', []],
    ['*/*/*', ['a/b/c.txt', 'data/sub/corpus-1.jsonl']],
    ['a/x.txt/*', []],
    ['[a-c]?.txt', ['aa.txt']],
    ['*[!]*', []],
  ] as const,
  ([pattern, matches]) =>
    test(
      `glob of ${JSON.stringify(pattern)} gives the matches of Go's fs.Glob, folder by folder in the byte order of the names`,
      {
        skip:
          process.platform === 'win32'
            ? 'Windows refuses * and ? in a file name'
            : false,
      },
      async () => {
        // Arrange
        await using folder = await new TemporaryFiles().directory('fs-glob-', {
          files: tree,
        });
        await mkdir(join(folder.path, 'empty'));
        const fileSystem = new DirFileSystem(folder.path);

        // Act
        const found = await glob(fileSystem, pattern);

        // Assert
        assert.deepEqual(found, matches);
      },
    ),
);

void test.each(
  [
    ['['],
    ['a['],
    ['[]'],
    ['\\'],
    ['a\\'],
    ['[a-]'],
    ['[^]'],
    ['*/['],
    ['*/\\'],
    ['[a/b]'],
  ] as const,
  ([pattern]) =>
    test(`glob of the malformed pattern ${JSON.stringify(pattern)} rejects with ERR_INVALID_ARG_VALUE before any readDir`, async () => {
      // Arrange
      const read: string[] = [];
      const fileSystem: FileSystem = {
        open: () => Promise.reject(new Error('not opened')),
        readDir: (name) => {
          read.push(name);
          return Promise.resolve([{ name: 'a', isDirectory: true }]);
        },
        snapshot: () => Promise.resolve('none'),
      };

      // Act
      const found = glob(fileSystem, pattern);

      // Assert
      await assert.rejects(found, (error: unknown) => {
        assert.ok(error instanceof TypeError);
        assert.equal(Reflect.get(error, 'code'), 'ERR_INVALID_ARG_VALUE');
        assert.ok(
          error.message.includes(JSON.stringify(pattern)),
          error.message,
        );
        return true;
      });
      assert.deepEqual(read, []);
    }),
);

test('glob gives no match for a folder that the file system does not have', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-glob-', {
    files: { 'corpus/test-0.parquet': 'x' },
  });
  const fileSystem = new DirFileSystem(join(folder.path, 'not-made'));

  // Act
  const found = await glob(fileSystem, 'corpus/test-*');

  // Assert
  assert.deepEqual(found, []);
});

test(
  'glob rejects with the error of a folder that the process may not read, where Go gives no match',
  {
    skip:
      process.platform === 'win32' || process.getuid?.() === 0
        ? 'chmod does not refuse a read on Windows or for root'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-glob-', {
      files: { 'locked/test-0.parquet': 'x' },
    });
    await chmod(join(folder.path, 'locked'), 0o000);
    const fileSystem = new DirFileSystem(folder.path);

    try {
      // Act
      const found = glob(fileSystem, 'locked/test-*');

      // Assert
      await assert.rejects(found, (error: unknown) => {
        assert.equal(Reflect.get(Object(error), 'code'), 'EACCES');
        return true;
      });
    } finally {
      await chmod(join(folder.path, 'locked'), 0o755);
    }
  },
);

test('glob rejects with an error of readDir that is not FileNotFoundError, where Go gives no match', async () => {
  // Arrange: the chmod test below skips as root, as in a CI container.
  const refused = Object.assign(new Error('permission denied'), {
    code: 'EACCES',
  });
  const fileSystem: FileSystem = {
    open: () => Promise.reject(new Error('not opened')),
    readDir: () => Promise.reject(refused),
    snapshot: () => Promise.resolve('none'),
  };

  // Act
  const found = glob(fileSystem, 'locked/test-*');

  // Assert
  await assert.rejects(found, (error: unknown) => {
    assert.equal(error, refused);
    return true;
  });
});

test('glob reads only the folders that the pattern names', async () => {
  // Arrange
  const read: string[] = [];
  const folders: Readonly<Record<string, readonly DirEntry[]>> = {
    data: [
      { name: 'a', isDirectory: true },
      { name: 'b', isDirectory: true },
    ],
    'data/a': [{ name: 'corpus-0.jsonl', isDirectory: false }],
    'data/b': [{ name: 'queries.jsonl', isDirectory: false }],
  };
  const fileSystem: FileSystem = {
    open: () => Promise.reject(new Error('not opened')),
    readDir: (name) => {
      read.push(name);
      return Promise.resolve(folders[name] ?? []);
    },
    snapshot: () => Promise.resolve('none'),
  };

  // Act
  const found = await glob(fileSystem, 'data/*/corpus-*');

  // Assert
  assert.deepEqual(found, ['data/a/corpus-0.jsonl']);
  assert.deepEqual(read.toSorted(), ['data', 'data/a', 'data/b']);
});
