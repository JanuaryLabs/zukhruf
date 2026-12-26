import assert from 'node:assert/strict';

import { test } from '@zukhruf/parameterized-test';

import { DirFileSystem, TemporaryFiles, isValidName } from './index.ts';

// isValidPathTests of Go (io/fs/fs_test.go), with "." turned to false.
void test.each(
  [
    ['.', false],
    ['x', true],
    ['x/y', true],

    ['', false],
    ['..', false],
    ['/', false],
    ['x/', false],
    ['/x', false],
    ['x/y/', false],
    ['/x/y', false],
    ['./', false],
    ['./x', false],
    ['x/.', false],
    ['x/./y', false],
    ['../', false],
    ['../x', false],
    ['x/..', false],
    ['x/../y', false],
    ['x//y', false],
    ['x\\', true],
    ['x\\y', true],
    ['x:y', true],
    ['\\x', true],

    // Not in Go's table: a dot is refused only as the whole element "." or "..".
    ['...', true],
    ['.x', true],
    ['..x', true],

    // Not in Go's table: a lone surrogate has no UTF-8, and Go refuses a name that is not valid UTF-8.
    ['a\uD800b', false],
    ['a\uDC00b', false],
    ['a\uDC00\uD800b', false],
    ['x/a\uD800', false],
    ['a\uD800/x', false],
    ['a\uD83D\uDE00b', true],
    ['a\u{20000}b', true],
    ['a\uFFFDb', true],
  ] as const,
  ([name, valid]) =>
    test(`the name ${JSON.stringify(name)} is ${valid ? 'valid' : 'not valid'}`, () => {
      // Act
      const answer = isValidName(name);

      // Assert
      assert.equal(answer, valid);
    }),
);

void test.each([['x\\y'], ['x:y']] as const, ([name]) =>
  test(
    `on Windows ${JSON.stringify(name)} is a valid name, and open of a DirFileSystem refuses it`,
    {
      skip:
        process.platform === 'win32'
          ? false
          : 'only Windows refuses a "\\" or a ":" in a name',
    },
    async () => {
      // Arrange
      await using folder = await new TemporaryFiles().directory('fs-name-');
      const fileSystem = new DirFileSystem(folder.path);

      // Act
      const valid = isValidName(name);
      const opened = fileSystem.open(name);

      // Assert
      await assert.rejects(opened, {
        name: 'TypeError',
        code: 'ERR_INVALID_ARG_VALUE',
      });
      assert.equal(valid, true);
    },
  ),
);
