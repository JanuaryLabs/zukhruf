import assert from 'node:assert/strict';
import { once } from 'node:events';
import { symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import {
  DirFileSystem,
  FileNotFoundError,
  type FileSystem,
  TemporaryFiles,
  readFile,
  walkDir,
} from './index.ts';

test('walkDir gives every entry below the root with its path, hidden names too, a folder before what it holds, and each folder in the byte order of its names', async () => {
  // Arrange: the names sort apart by UTF-8 bytes and by UTF-16 code units, by
  // case, and by "-" against "/".
  await using folder = await new TemporaryFiles().directory('fs-walk-', {
    files: {
      '.cache/deep/z.txt': 'x',
      '.gitattributes': 'x',
      'B.txt': 'x',
      'a-b/y.txt': 'x',
      'a/x.txt': 'x',
      '！.txt': 'x',
      '\u{1F600}.txt': 'x',
    },
  });

  // Act
  const walked = await Array.fromAsync(
    walkDir(new DirFileSystem(folder.path), '.'),
  );

  // Assert
  assert.deepEqual(walked, [
    ['.cache', { name: '.cache', isDirectory: true }],
    ['.cache/deep', { name: 'deep', isDirectory: true }],
    ['.cache/deep/z.txt', { name: 'z.txt', isDirectory: false, type: 'file' }],
    [
      '.gitattributes',
      { name: '.gitattributes', isDirectory: false, type: 'file' },
    ],
    ['B.txt', { name: 'B.txt', isDirectory: false, type: 'file' }],
    ['a', { name: 'a', isDirectory: true }],
    ['a/x.txt', { name: 'x.txt', isDirectory: false, type: 'file' }],
    ['a-b', { name: 'a-b', isDirectory: true }],
    ['a-b/y.txt', { name: 'y.txt', isDirectory: false, type: 'file' }],
    ['！.txt', { name: '！.txt', isDirectory: false, type: 'file' }],
    [
      '\u{1F600}.txt',
      { name: '\u{1F600}.txt', isDirectory: false, type: 'file' },
    ],
  ]);
});

test(
  'walkDir gives a symbolic link as an entry of its own and nothing from behind it, and a socket as an entry of the type other',
  {
    skip:
      process.platform === 'win32'
        ? 'a symbolic link needs a privilege on Windows, and a socket is no file there'
        : false,
  },
  async () => {
    // Arrange
    await using folder = await new TemporaryFiles().directory('fs-walk-', {
      files: { '.h.txt': 'x', '.hidden/h.txt': 'x', 'data/a.txt': 'x' },
    });
    const at = (name: string) => join(folder.path, name);
    await symlink('a.txt', at('data/to-file'));
    await symlink('..', at('data/to-parent'));
    await symlink('/dev/null', at('to-device'));
    await symlink('data', at('to-folder'));
    await symlink('gone', at('to-nothing'));
    await using server = createServer();
    server.listen(at('socket'));
    await once(server, 'listening');

    // Act
    const walked = await Array.fromAsync(
      walkDir(new DirFileSystem(folder.path), '.'),
    );

    // Assert
    assert.deepEqual(walked, [
      ['.h.txt', { name: '.h.txt', isDirectory: false, type: 'file' }],
      ['.hidden', { name: '.hidden', isDirectory: true }],
      ['.hidden/h.txt', { name: 'h.txt', isDirectory: false, type: 'file' }],
      ['data', { name: 'data', isDirectory: true }],
      ['data/a.txt', { name: 'a.txt', isDirectory: false, type: 'file' }],
      [
        'data/to-file',
        { name: 'to-file', isDirectory: false, type: 'symlink' },
      ],
      [
        'data/to-parent',
        { name: 'to-parent', isDirectory: false, type: 'symlink' },
      ],
      ['socket', { name: 'socket', isDirectory: false, type: 'other' }],
      ['to-device', { name: 'to-device', isDirectory: false, type: 'symlink' }],
      ['to-folder', { name: 'to-folder', isDirectory: false, type: 'symlink' }],
      [
        'to-nothing',
        { name: 'to-nothing', isDirectory: false, type: 'symlink' },
      ],
    ]);
  },
);

test('walkDir of a folder below the root gives paths that start at the root, so readFile takes them', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-walk-', {
    files: {
      'data/a.txt': 'first',
      'data/en/b.txt': 'second',
      'other/c.txt': 'third',
    },
  });
  const fileSystem = new DirFileSystem(folder.path);

  // Act
  const texts: [path: string, text: string][] = [];
  for await (const [path, { isDirectory }] of walkDir(fileSystem, 'data'))
    if (!isDirectory)
      texts.push([path, await readFile(fileSystem, path, 'utf8')]);

  // Assert
  assert.deepEqual(texts, [
    ['data/a.txt', 'first'],
    ['data/en/b.txt', 'second'],
  ]);
});

void test.each(
  [
    ['.', 'not-made', 'ENOENT'],
    ['data/not-made', '.', 'ENOENT'],
    ['data/a.txt', '.', 'ENOTDIR'],
  ] as const,
  ([name, below, code]) =>
    test(`walkDir of ${JSON.stringify(name)} in the root ${JSON.stringify(below)}, where no folder is, rejects with FileNotFoundError, whose cause is ${code}`, async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('fs-walk-', {
        files: { 'data/a.txt': 'x' },
      });
      const root = join(folder.path, below);

      // Act
      const walked = Array.fromAsync(walkDir(new DirFileSystem(root), name));

      // Assert
      await assert.rejects(walked, (error: unknown) => {
        assert.ok(error instanceof FileNotFoundError);
        assert.equal(error.path, name);
        assert.equal(error.root, root);
        assert.equal(Reflect.get(Object(error.cause), 'code'), code);
        return true;
      });
    }),
);

test('walkDir of a name that is not valid rejects with ERR_INVALID_ARG_VALUE, though a folder is at its path', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('fs-walk-', {
    files: { 'data/a.txt': 'x' },
  });

  // Act
  const walked = Array.fromAsync(
    walkDir(new DirFileSystem(folder.path), './data'),
  );

  // Assert
  await assert.rejects(walked, {
    name: 'TypeError',
    code: 'ERR_INVALID_ARG_VALUE',
    message:
      'The name "./data" is not valid as fs.ValidPath of Go says: a name is relative, with "/" between its folders, no empty, "." or ".." element and no lone surrogate',
  });
});

test('walkDir rejects with the error of a folder that cannot be listed as it is, after the entries before it, and lists no folder after it', async () => {
  // Arrange: a folder on the disk that this process cannot list is one that
  // root can, as in a CI container.
  await using folder = await new TemporaryFiles().directory('fs-walk-', {
    files: { 'a/x.txt': 'x', 'b/y.txt': 'x', 'c/z.txt': 'x' },
  });
  const directory = new DirFileSystem(folder.path);
  const refused = Object.assign(new Error('permission denied'), {
    code: 'EACCES',
  });
  const fileSystem: FileSystem = {
    open: (name) => directory.open(name),
    readDir: (name) =>
      name === 'b' ? Promise.reject(refused) : directory.readDir(name),
    snapshot: () => directory.snapshot(),
  };
  const paths: string[] = [];

  // Act
  const walked = Array.fromAsync(walkDir(fileSystem, '.'), ([path]) =>
    paths.push(path),
  );

  // Assert
  await assert.rejects(walked, (error: unknown) => error === refused);
  assert.deepEqual(paths, ['a', 'a/x.txt', 'b']);
});
