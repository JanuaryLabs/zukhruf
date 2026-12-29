import assert from 'node:assert/strict';
import fsPromises, { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { describe, test } from '@zukhruf/parameterized-test';

import { Mutex } from '../mutex/mutex.ts';
import type { Host, OnDisk, Subject } from '../testing/contract/subject.ts';
import { mountAs, onLinux, onStatfs } from '../testing/network-mount.ts';
import * as lockFile from '../testing/subjects/lock-file.ts';
import * as socket from '../testing/subjects/socket.ts';
import { NetworkDirectoryError } from './file-system/index.ts';

/** A host lock store: its locks are files in its directory. */
function onDisk<H extends Host>(store: Subject<H>, disk: OnDisk<H>): void {
  describe('A lock directory on a network file system', () => {
    test(
      `${store.name} leaves a refused directory untouched`,
      onLinux,
      async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'mutex-test-',
        );
        const mount = mountAs(directory.path, 0x6969n);
        await using host = onStatfs(mount, () => disk.openIn(directory.path));

        // Act
        await assert.rejects(
          onStatfs(mount, () => host.store.acquire('product:42')),
          NetworkDirectoryError,
        );

        // Assert: nothing was campaigned for, served, or locked there.
        assert.deepEqual(await fsPromises.readdir(directory.path), []);
      },
    );
  });
}

// SocketStore checks its directory in its own connector. The other host lock
// stores share the check of LockFileStore. Each test opens its own directory,
// so the stores run at the same time.
describe('On disk', { concurrency: true }, () => {
  for (const store of [lockFile, socket])
    onDisk<Host>(store.subject, store.disk);

  describe('Holder check in a directory that does not exist with LockFileStore', () => {
    test('a look answers that nobody holds the key, and makes no directory', async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'mutex-test-',
      );
      const locks = join(directory.path, 'locks');
      await using host = lockFile.disk.openIn(locks);
      const mutex = new Mutex(host.store);

      // Act
      const held = await mutex.isHeld('report:daily');

      // Assert
      assert.equal(held, false);
      assert.deepEqual(await readdir(directory.path), []);
    });
  });
});
