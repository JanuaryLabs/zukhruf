import assert from 'node:assert/strict';
import { realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';

import { test } from '@zukhruf/parameterized-test';

import { TemporaryFiles, containsPath } from './index.ts';

void test.each(
  [
    ['/a/b', '/a/b/c', 'a path below it'],
    ['/a/b', '/a/b', 'the folder itself'],
    ['/a/b', '/a/b/..cache', 'a name that starts with two dots'],
    ['/a/b', '/a/b/..cache/x', 'a path below a name that starts with two dots'],
    ['/a/b', '/a/b/...', 'a name of three dots'],
    ['/a/b/', '/a/b/c', 'a path below it, when the folder ends with "/"'],
    ['/a/b', '/a/b/', 'the folder itself, when the path ends with "/"'],
    ['/a/b', '/a/b/c/../d', 'a path that goes up and stays below it'],
    ['/', '/a', 'a path below the root'],
    [process.cwd(), 'c', 'a relative path, from the working directory'],
    ['', join(process.cwd(), 'c'), 'a path in the working directory, for ""'],
  ] as const,
  ([folder, path, what]) =>
    test(`a folder contains ${what}`, () => {
      // Act
      const contained = containsPath(folder, path);

      // Assert
      assert.equal(contained, true);
    }),
);

void test.each(
  [
    ['/a/b', '/a', 'its parent'],
    ['/a/b', '/a/b/..', 'its parent, written with ".."'],
    ['/a/b', '/a/x', 'a path beside it'],
    ['/a/b', '/a/bc', 'a path beside it whose name starts with its name'],
    ['/a/b', '/a/b/c/../../x', 'a path that goes up and leaves it'],
    ['/a/b', '/z', 'an absolute path elsewhere'],
    ['a', '../x', 'a relative path that leaves it'],
  ] as const,
  ([folder, path, what]) =>
    test(`a folder does not contain ${what}`, () => {
      // Act
      const contained = containsPath(folder, path);

      // Assert
      assert.equal(contained, false);
    }),
);

void test.each(
  [
    ['C:\\a\\b\\..cache', true, 'contains a name that starts with two dots'],
    ['c:\\A\\B\\c', true, 'contains a path in other letter case'],
    ['C:\\a\\bc', false, 'does not contain a path beside it'],
    ['D:\\a\\b\\c', false, 'does not contain a path on another drive'],
    ['\\\\server\\share\\a\\b', false, 'does not contain a network path'],
  ] as const,
  ([path, expected, what]) =>
    test(
      `on Windows, a folder ${what}`,
      { skip: process.platform !== 'win32' },
      () => {
        // Act
        const contained = containsPath('C:\\a\\b', path);

        // Assert
        assert.equal(contained, expected);
      },
    ),
);

test('a link in the folder is in it by its name, and not by the real path that it leads to', async () => {
  // Arrange
  await using folder = await new TemporaryFiles().directory('contains-path-');
  await using elsewhere = await new TemporaryFiles().directory(
    'contains-path-',
  );
  const link = join(folder.path, 'link');
  await symlink(elsewhere.path, link, 'junction');

  // Act
  const contained = [
    containsPath(folder.path, link),
    containsPath(folder.path, await realpath(link)),
  ];

  // Assert
  assert.deepEqual(contained, [true, false]);
});
