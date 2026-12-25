import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  TemporaryFiles,
  isErrno,
  isMissingFileError,
  isPermissionError,
} from './index.ts';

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

describe('isPermissionError', () => {
  test(
    'the error of a file that the process may not read is a permission error',
    {
      skip:
        (process.platform === 'win32' && 'Windows has no file modes') ||
        (process.getuid?.() === 0 && 'the system refuses root no file'),
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory('errno-');
      const file = join(directory.path, 'denied');
      await writeFile(file, 'content');
      await chmod(file, 0o000);
      const error = await readFile(file).catch((failure: unknown) => failure);

      // Act
      const denied = isPermissionError(error);

      // Assert
      assert.ok(isErrno(error, 'EACCES'));
      assert.equal(denied, true);
    },
  );

  test('an EPERM error is a permission error', () => {
    // Arrange
    // Made by hand: the system gives EPERM for an operation that only root may
    // do, such as a chown, and a test that runs as root would do it.
    const error = Object.assign(new Error('operation not permitted'), {
      code: 'EPERM',
    });

    // Act
    const denied = isPermissionError(error);

    // Assert
    assert.equal(denied, true);
  });

  test('an EBUSY error is not a permission error', () => {
    // Arrange
    // Made by hand: Windows gives EBUSY while another program holds the file.
    // It is refused for now (`patiently`), and no change of access helps.
    const error = Object.assign(new Error('resource busy or locked'), {
      code: 'EBUSY',
    });

    // Act
    const denied = isPermissionError(error);

    // Assert
    assert.equal(denied, false);
  });

  test('the error of a path with no file is not a permission error', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('errno-');
    const error = await readFile(join(directory.path, 'store')).catch(
      (failure: unknown) => failure,
    );

    // Act
    const denied = isPermissionError(error);

    // Assert
    assert.ok(isErrno(error, 'ENOENT'));
    assert.equal(denied, false);
  });

  test(
    'the error of a write on a read-only file system is not a permission error',
    {
      skip:
        spawnSync('unshare', [
          '-Urm',
          'sh',
          '-c',
          'mount --bind -o ro "$0" "$0"',
          tmpdir(),
        ]).status !== 0 &&
        'it needs a read-only bind mount in a user namespace of Linux',
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory('errno-', {
        files: { file: 'content' },
      });
      // The mount is in a namespace of the child, which needs no root, and it
      // ends with the child. So the child makes the error and asks about it.
      const program = `
        import { open } from 'node:fs/promises';
        const { isPermissionError } = await import(process.argv[1]);
        const error = await open(process.argv[2], 'r+').catch((e) => e);
        console.log(JSON.stringify([error.code, isPermissionError(error)]));
      `;

      // Act
      const child = spawnSync(
        'unshare',
        [
          '-Urm',
          'sh',
          '-c',
          'mount --bind -o ro "$0" "$0" && exec "$@"',
          directory.path,
          process.execPath,
          '--conditions=@zukhruf/source',
          '--input-type=module',
          '--eval',
          program,
          import.meta.resolve('./index.ts'),
          join(directory.path, 'file'),
        ],
        { encoding: 'utf8' },
      );

      // Assert
      assert.equal(child.stdout, '["EROFS",false]\n', child.stderr);
    },
  );

  test('a value that is not an error with a code is not a permission error', () => {
    // Arrange
    const values: unknown[] = [
      new Error('no code'),
      { code: 'EACCES' },
      {},
      'EACCES',
      undefined,
    ];

    // Act
    const denied = values.map((value) => isPermissionError(value));

    // Assert
    assert.deepEqual(denied, [false, false, false, false, false]);
  });
});
