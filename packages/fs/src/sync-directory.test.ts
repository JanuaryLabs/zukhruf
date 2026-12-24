import assert from 'node:assert/strict';
import { readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe } from 'node:test';

import { test } from '@zukhruf/parameterized-test';

import { syncDirectory } from './index.ts';
import { TemporaryFiles } from './temporary-files.ts';

const neverOnWindows = {
  skip:
    process.platform === 'win32' ? 'Windows never syncs a directory' : false,
};

describe('syncDirectory', () => {
  test('a directory whose entries changed is synced, and keeps its entries', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory('zukhruf-fs-');
    await writeFile(join(directory.path, 'draft'), '42');
    await rename(
      join(directory.path, 'draft'),
      join(directory.path, 'counter'),
    );

    // Act
    await syncDirectory(directory.path);

    // Assert
    assert.deepEqual(await readdir(directory.path), ['counter']);
  });

  void test.each(
    [
      ['a file', 'ENOTDIR', (folder: string) => join(folder, 'counter')],
      ['a missing path', 'ENOENT', (folder: string) => join(folder, 'missing')],
    ] as const,
    ([what, code, pathIn]) =>
      test(`${what} rejects with ${code}`, { ...neverOnWindows }, async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'zukhruf-fs-',
        );
        await writeFile(join(directory.path, 'counter'), '42');

        // Act
        const syncing = syncDirectory(pathIn(directory.path));

        // Assert: without the check, a file would be synced and the wrong path never reported.
        await assert.rejects(syncing, { code });
      }),
  );

  void test.each(['/proc', '/sys'] as const, (path) =>
    test(
      `a file system that answers EINVAL to a directory sync (${path}) still resolves`,
      {
        skip:
          process.platform === 'linux'
            ? false
            : 'only Linux has /proc and /sys, which answer EINVAL',
      },
      async () => {
        // Act
        const syncing = syncDirectory(path);

        // Assert: a sync that fails rejects here and fails the test.
        await syncing;
      },
    ),
  );
});
