import assert from 'node:assert/strict';
import { chmod, glob as nodeGlob, readdir, symlink } from 'node:fs/promises';
import { join, posix, sep } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import {
  type DirEntry,
  DirFileSystem,
  type FileSystem,
  TemporaryFiles,
  glob,
  isErrno,
} from './index.ts';

// The shape of a dataset that push_to_hub of Hugging Face datasets writes,
// with a nested split and names that sort apart by "-" against "/".
const tree = {
  'corpus/test-00000-of-00002.parquet': 'x',
  'corpus/test-00001-of-00002.parquet': 'x',
  'corpus/train-00000-of-00001.parquet': 'x',
  'corpus/old/test-00000-of-00001.parquet': 'x',
  'data/en/test-00000.parquet': 'x',
  'data/en/2024/test-00001.parquet': 'x',
  'data/test-00002.parquet': 'x',
  'data/notes.txt': 'x',
  'data/.cache/test-00003.parquet': 'x',
  'a/x.txt': 'x',
  'a-b/y.txt': 'x',
  'README.md': 'x',
  '.gitattributes': 'x',
  '[': 'x',
};

void test.each(
  [
    [
      'corpus/test-*',
      [
        'corpus/test-00000-of-00002.parquet',
        'corpus/test-00001-of-00002.parquet',
      ],
    ],
    [
      'data/**/*.parquet',
      [
        'data/en/2024/test-00001.parquet',
        'data/en/test-00000.parquet',
        'data/test-00002.parquet',
      ],
    ],
    ['*', ['README.md', '[', 'a', 'a-b', 'corpus', 'data']],
    ['*/*.txt', ['a/x.txt', 'a-b/y.txt', 'data/notes.txt']],
    ['*.txt', []],
    [
      '**/test-00000*',
      [
        'corpus/old/test-00000-of-00001.parquet',
        'corpus/test-00000-of-00002.parquet',
        'data/en/test-00000.parquet',
      ],
    ],
    ['[!a]*', ['README.md', '[', 'corpus', 'data']],
    ['.*', ['.gitattributes']],
    ['{a/x.txt,README.md}', ['README.md', 'a/x.txt']],
    ['[', ['[']],
    ['nope/*', []],
  ] as const,
  ([pattern, matches]) =>
    test(`glob of ${JSON.stringify(pattern)} gives the paths that path.posix.matchesGlob of Node matches, depth first in the byte order of the names`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('fs-glob-', {
        files: tree,
      });
      const fileSystem = new DirFileSystem(folder.path);

      // Act
      const found = await glob(fileSystem, pattern);

      // Assert
      assert.deepEqual(found, matches);
    }),
);

test('glob gives a folder before what it holds, and each folder in the byte order of its name, so "a/x.txt" comes before "a-b"', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-glob-', {
    files: { 'a/x.txt': 'x', 'a-b/y.txt': 'x', 'B.txt': 'x' },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const found = await glob(fileSystem, '**');

  // Assert
  assert.deepEqual(found, ['B.txt', 'a', 'a/x.txt', 'a-b', 'a-b/y.txt']);
});

test(
  'glob follows no symbolic link, so ** cannot loop through a link to its own folder',
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-glob-', {
      files: { 'data/test-0.parquet': 'x' },
    });
    await symlink('.', join(folder.path, 'data/again'));
    const fileSystem = new DirFileSystem(folder.path);

    // Act
    const found = await glob(fileSystem, 'data/**');

    // Assert
    assert.deepEqual(found, ['data/again', 'data/test-0.parquet']);
  },
);

test('glob of a pattern longer than minimatch takes rejects with the TypeError of path.matchesGlob before any readDir', async () => {
  // Arrange
  const read: string[] = [];
  const fileSystem: FileSystem = {
    open: () => Promise.reject(new Error('not opened')),
    readDir: (name) => {
      read.push(name);
      return Promise.resolve([]);
    },
    snapshot: () => Promise.resolve('none'),
  };

  // Act
  const found = glob(fileSystem, `${'a'.repeat(70_000)}/*`);

  // Assert
  await assert.rejects(found, TypeError);
  assert.deepEqual(read, []);
});

void test.each(
  [
    ['./corpus/*', './corpus'],
    ['corpus//*', 'corpus/'],
    ['a\uD800/*', 'a\uD800'],
  ] as const,
  ([pattern, folder]) =>
    test(`glob of ${JSON.stringify(pattern)}, whose folder ${JSON.stringify(folder)} is no valid name, rejects with ERR_INVALID_ARG_VALUE`, async () => {
      // Arrange
      await using root = await new TemporaryFiles().directory('fs-glob-', {
        files: { 'corpus/test-0.parquet': 'x' },
      });
      const fileSystem = new DirFileSystem(root.path);

      // Act
      const found = glob(fileSystem, pattern);

      // Assert
      await assert.rejects(found, (error: unknown) => {
        assert.ok(error instanceof TypeError);
        assert.equal(Reflect.get(error, 'code'), 'ERR_INVALID_ARG_VALUE');
        assert.ok(
          error.message.includes(JSON.stringify(folder)),
          error.message,
        );
        return true;
      });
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
  'glob rejects with the error of a folder that the process may not read',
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

test('glob rejects with an error of readDir that is not FileNotFoundError', async () => {
  // Arrange: the chmod test above skips as root, as in a CI container.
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

void test.each(
  [
    ['corpus/test-*', ['corpus']],
    ['data/*/corpus-*', ['data', 'data/a', 'data/b']],
    ['data/a/*', ['data/a']],
    ['data/**/*.jsonl', ['data', 'data/a', 'data/b']],
    ['d*/a/*', ['.', 'data', 'data/a']],
    ['hidden/**/*.txt', ['hidden']],
    ['hidden/{a,b}.txt', ['hidden']],
    ['hidden/**/.x/*', ['hidden', 'hidden/.x']],
    ['hidden/{.x,b}/*', ['hidden', 'hidden/.x']],
    ['hidden/{b/.x,.y}/*', ['hidden', 'hidden/.x', 'hidden/.y']],
    ['hidden/}{b/.x,.y}/*', ['hidden', 'hidden/.x', 'hidden/.y']],
    ['hidden/{.x,b}/{c,d}', ['hidden', 'hidden/.x']],
    ['hidden/**/b/.x/*', ['hidden']],
    ['data/{x,y}.txt', ['data', 'data/a', 'data/b']],
  ] as const,
  ([pattern, folders]) =>
    test(`glob of ${JSON.stringify(pattern)} reads only the folders ${JSON.stringify(folders)}`, async () => {
      // Arrange
      const read: string[] = [];
      const listings: Readonly<Record<string, readonly DirEntry[]>> = {
        '.': [
          { name: 'corpus', isDirectory: true },
          { name: 'data', isDirectory: true },
        ],
        corpus: [{ name: 'test-0.parquet', isDirectory: false, type: 'file' }],
        data: [
          { name: 'a', isDirectory: true },
          { name: 'b', isDirectory: true },
        ],
        'data/a': [
          { name: 'corpus-0.jsonl', isDirectory: false, type: 'file' },
        ],
        'data/b': [{ name: 'queries.jsonl', isDirectory: false, type: 'file' }],
        hidden: [
          { name: '.x', isDirectory: true },
          { name: '.y', isDirectory: true },
        ],
      };
      const fileSystem: FileSystem = {
        open: () => Promise.reject(new Error('not opened')),
        readDir: (name) => {
          read.push(name);
          return Promise.resolve(listings[name] ?? []);
        },
        snapshot: () => Promise.resolve('none'),
      };

      // Act
      await glob(fileSystem, pattern);

      // Assert
      assert.deepEqual(read.toSorted(), folders);
    }),
);

// Whether glob goes into a ".trash" at the root.
const againstNode = [
  ['**', 'passes by'],
  ['**/*.parquet', 'passes by'],
  ['{a,b}.parquet', 'passes by'],
  ['{a,b}/*.parquet', 'passes by'],
  ['{.a,b}/**', 'passes by'],
  ['{.a,b}/*.parquet', 'passes by'],
  ['**/.x/**', 'passes by'],
  ['**/.x/*', 'passes by'],
  ['**/.x/**/*.parquet', 'passes by'],
  ['.git/**', 'passes by'],
  ['**/.git/*', 'passes by'],
  ['**/.*', 'passes by'],
  ['**/.*/*', 'enters'],
  ['**/.*/**', 'enters'],
  ['*/**', 'passes by'],
  ['.*/**', 'enters'],
  ['.a/**/*.parquet', 'passes by'],
  ['.a/.b/*', 'passes by'],
  ['**/{.x,b}/*.parquet', 'passes by'],
  ['{a/.x,b}/*.parquet', 'enters'],
  ['{b,.x/y}/*.parquet', 'enters'],
  ['{a{,b}/.x,b}/*.parquet', 'enters'],
  ['{a,b}\\.x/*.parquet', 'enters'],
  ['{a},b/.a}/*', 'enters'],
  ['{[}],a/.x}/*', 'enters'],
  ['**/a/.x/*', 'passes by'],
  ['**//.x/*', 'enters'],
  ['**/./.x/*', 'enters'],
  ['**/b/../.x/*', 'enters'],
  ['**/{,a}/.x/*', 'passes by'],
  ['{,.}x/**', 'passes by'],
  ['{,.}a/*', 'passes by'],
  ['{,b/}.a/*', 'enters'],
  ['{a,**}/*.parquet', 'passes by'],
  ['**/[.]x/*', 'passes by'],
  ['**/@(.x|b)/*', 'passes by'],
  ['**/+(.x)/*', 'passes by'],
  ['**/?x/*', 'passes by'],
  ['**/!(b)/*.parquet', 'passes by'],
  ['{**,q}/.x/*', 'passes by'],
  ['.trash/**', 'enters'],
  ['**/.trash/**', 'enters'],
  ['.linked/**', 'passes by'],
  ['**/.linked/*', 'passes by'],
] as const;

const dotTree = {
  'a.parquet': 'x',
  'b.parquet': 'x',
  '.top.parquet': 'x',
  'a/x.parquet': 'x',
  'a/.x/in.parquet': 'x',
  'a/.x/deep/in.parquet': 'x',
  'a/b/.git/config': 'x',
  '.git/config': 'x',
  '.git/refs/head': 'x',
  '.a/one.parquet': 'x',
  '.a/.b/two.parquet': 'x',
  'b/one.parquet': 'x',
  'b/.a/three.parquet': 'x',
  '.x/y/z.parquet': 'x',
  '.x/.y/z.parquet': 'x',
  '.trash/gone.parquet': 'x',
};

// fs.glob also gives folders that path.matchesGlob does not match, such as "x"
// for "x/**".
async function nodeMatches(root: string, pattern: string): Promise<string[]> {
  const found = await Array.fromAsync(
    nodeGlob(pattern, { cwd: root }),
    (path) => path.replaceAll(sep, '/'),
  );
  return found.filter((path) => posix.matchesGlob(path, pattern)).toSorted();
}

void test.each(againstNode, ([pattern]) =>
  test(`glob of ${JSON.stringify(pattern)} over a tree with dot folders gives what fs.glob of Node gives and path.matchesGlob matches`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-glob-', {
      files: dotTree,
    });
    await symlink(
      join(folder.path, '.a'),
      join(folder.path, '.linked'),
      'junction',
    );
    const expected = await nodeMatches(folder.path, pattern);

    // Act
    const found = await glob(new DirFileSystem(folder.path), pattern);

    // Assert
    assert.deepEqual(found.toSorted(), expected);
  }),
);

const besideClosed = [
  ...againstNode.map(([pattern, way]) => ['.trash', pattern, way] as const),
  ['.x', '**/.x/*', 'enters'],
  // No path in this folder can match: only the part after a ** lets it in.
  ['.x', '**/a/.x/*', 'passes by'],
  ['.a', '**/b/.a/*', 'passes by'],
] as const;

void test.each(besideClosed, ([closed, pattern, way]) =>
  test(`glob of ${JSON.stringify(pattern)} ${way === 'enters' ? 'rejects with the EACCES of' : 'gives what fs.glob gives beside'} a ${closed} that the process may not read`, async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-glob-', {
      files: dotTree,
    });
    const shut = join(folder.path, closed);
    await chmod(shut, 0o000);
    try {
      // Root and Windows read the folder all the same: nothing is refused
      // there, so each pattern gives the matches.
      const refused = await readdir(shut).then(
        () => false,
        (error: unknown) => {
          if (isErrno(error, 'EACCES')) return true;
          throw error;
        },
      );
      const expected = await nodeMatches(folder.path, pattern);

      // Act
      const found = glob(new DirFileSystem(folder.path), pattern);

      // Assert
      if (refused && way === 'enters')
        await assert.rejects(found, (error) => isErrno(error, 'EACCES'));
      else assert.deepEqual((await found).toSorted(), expected);
    } finally {
      await chmod(shut, 0o755);
    }
  }),
);
