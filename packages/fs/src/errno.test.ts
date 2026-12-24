import assert from 'node:assert/strict';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { TemporaryFiles, isErrno, isMissingFileError } from './index.ts';

describe('isErrno', () => {
  test('a Node.js system error matches its own error code only', async () => {
    // Arrange
    const error = await readFile('/no/such/zukhruf/file').catch(
      (failure: unknown) => failure,
    );

    // Act
    const matches = [isErrno(error, 'ENOENT'), isErrno(error, 'EACCES')];

    // Assert
    assert.deepEqual(matches, [true, false]);
  });

  test('a value that is not an error with a code never matches', () => {
    // Arrange
    const values: unknown[] = [
      new Error('no code'),
      { code: 'ENOENT' },
      'ENOENT',
      undefined,
    ];

    // Act
    const matches = values.map((value) => isErrno(value, 'ENOENT'));

    // Assert
    assert.deepEqual(matches, [false, false, false, false]);
  });
});

describe('isMissingFileError', () => {
  test('the error of a path with no file is a missing file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('errno-');
    const error = await lstat(join(directory.path, 'store')).catch(
      (failure: unknown) => failure,
    );

    // Act
    const missing = isMissingFileError(error);

    // Assert
    assert.equal(missing, true);
  });

  test('the error of a path through a file is a missing file', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('errno-');
    const file = join(directory.path, 'file');
    await writeFile(file, 'content');
    const error = await lstat(join(file, 'store')).catch(
      (failure: unknown) => failure,
    );

    // Act
    const missing = isMissingFileError(error);

    // Assert
    assert.equal(missing, true);
  });

  test(
    'the error of a path in a folder that the process may not search is not a missing file',
    { skip: process.platform === 'win32' || process.getuid?.() === 0 },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory('errno-');
      const folder = join(directory.path, 'denied');
      await mkdir(folder);
      await chmod(folder, 0o000);
      try {
        const error = await lstat(join(folder, 'store')).catch(
          (failure: unknown) => failure,
        );

        // Act
        const missing = isMissingFileError(error);

        // Assert
        assert.ok(isErrno(error, 'EACCES'));
        assert.equal(missing, false);
      } finally {
        await chmod(folder, 0o700);
      }
    },
  );

  test(
    'the error of a symbolic link that points at itself is not a missing file',
    { skip: process.platform === 'win32' },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory('errno-');
      const link = join(directory.path, 'link');
      await symlink(link, link);
      const error = await stat(link).catch((failure: unknown) => failure);

      // Act
      const missing = isMissingFileError(error);

      // Assert
      assert.ok(isErrno(error, 'ELOOP'));
      assert.equal(missing, false);
    },
  );

  test('a value that is not an error with a code is not a missing file', () => {
    // Arrange
    const values: unknown[] = [
      new Error('no code'),
      { code: 'ENOENT' },
      'ENOENT',
      undefined,
    ];

    // Act
    const missing = values.map((value) => isMissingFileError(value));

    // Assert
    assert.deepEqual(missing, [false, false, false, false]);
  });
});
