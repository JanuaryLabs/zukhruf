import assert from 'node:assert/strict';
import fsPromises, { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { TemporaryFiles } from '@zukhruf/fs';
import { describe, test } from '@zukhruf/parameterized-test';
import { NodeCommand } from '@zukhruf/process';

import { Mutex } from '../mutex/mutex.ts';
import { holderSource } from '../testing/contract/peers.ts';
import type {
  Host,
  OnDisk,
  SharedByProcesses,
  Subject,
} from '../testing/contract/subject.ts';
import {
  mountAs,
  networkFileSystems,
  onLinux,
  onStatfs,
} from '../testing/network-mount.ts';
import { outcome } from '../testing/outcome.ts';
import * as lockFile from '../testing/subjects/lock-file.ts';
import * as socket from '../testing/subjects/socket.ts';
import * as sqlite from '../testing/subjects/sqlite.ts';
import * as ticketQueueFile from '../testing/subjects/ticket-queue-file.ts';
import { NetworkDirectoryError } from './file-system/index.ts';

/** Each file under `directory` with its inode, size and change time, so that any write shows. */
async function filesIn(directory: string): Promise<string[]> {
  const entries = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        const { ino, size, mtimeNs } = await stat(path, { bigint: true });
        return `${relative(directory, path)} ${ino} ${size} ${mtimeNs}`;
      }),
  );
  return files.sort();
}

/** A host lock store: its locks are files in its directory. */
function onDisk<H extends Host>(store: Subject<H>, disk: OnDisk<H>): void {
  describe('A lock directory on a network file system', () => {
    void test.each(networkFileSystems, ([fileSystem, type]) =>
      test(
        `${store.name} refuses a directory on ${fileSystem}`,
        onLinux,
        async () => {
          // Arrange
          await using directory = await new TemporaryFiles().directory(
            'mutex-test-',
          );
          const mount = mountAs(directory.path, type);
          await using host = onStatfs(mount, () => disk.openIn(directory.path));

          // Act
          const failure = await onStatfs(mount, () =>
            host.store.acquire('product:42'),
          ).then(
            async (lease) => {
              await lease[Symbol.asyncDispose]();
              return undefined;
            },
            (error: unknown) => error,
          );

          // Assert
          assert.ok(
            failure instanceof NetworkDirectoryError,
            `${store.name} must refuse a lock directory on ${fileSystem}, got ${String(failure)}`,
          );
          assert.equal(failure.fileSystem, fileSystem);
          assert.equal(failure.directory, directory.path);
        },
      ),
    );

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

    void test.each(
      [
        ['a FUSE mount', 0x65735546n],
        ['ext4', 0xef53n],
      ] as const,
      ([name, type]) =>
        test(
          `${store.name} keeps working in a directory on ${name}`,
          onLinux,
          async () => {
            // Arrange
            await using directory = await new TemporaryFiles().directory(
              'mutex-test-',
            );
            const mount = mountAs(directory.path, type);
            await using host = onStatfs(mount, () =>
              disk.openIn(directory.path),
            );

            // Act
            const result = await onStatfs(mount, () =>
              outcome(host.store.acquire('product:42')),
            );

            // Assert
            assert.equal(result, 'granted');
          },
        ),
    );

    test(
      `${store.name} refuses a try on a network directory too`,
      onLinux,
      async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'mutex-test-',
        );
        const mount = mountAs(directory.path, 0x6969n);
        await using host = onStatfs(mount, () => disk.openIn(directory.path));

        // Act
        const trying = onStatfs(mount, () =>
          host.store.tryAcquire('product:42'),
        );

        // Assert
        await assert.rejects(trying, NetworkDirectoryError);
      },
    );
  });

  describe(`Holder check with ${store.name}`, { todo: store.todo }, () => {
    test('looks change no file', async () => {
      // Arrange
      await using fixture = await store.fixture(process.env);
      await using host = await store.open(fixture.location);
      const mutex = new Mutex(host.store);
      const lookTwenty = async () => {
        for (let look = 0; look < 20; look++) {
          await mutex.isHeld('report:daily');
        }
      };

      // Act: look while the key is held, then while it is free.
      const held = await mutex.acquire('report:daily', async () => {
        const files = await filesIn(fixture.location);
        await lookTwenty();
        return { files, filesAfterLooks: await filesIn(fixture.location) };
      });
      const files = await filesIn(fixture.location);
      await lookTwenty();
      const filesAfterLooks = await filesIn(fixture.location);

      // Assert
      assert.deepEqual(
        held.filesAfterLooks,
        held.files,
        'Looks at a held key must not write',
      );
      assert.deepEqual(
        filesAfterLooks,
        files,
        'Looks at a free key must not write',
      );
    });
  });
}

/** A host lock store whose look reads and writes nothing. */
function passiveLooks<H extends Host>(
  store: Subject<H>,
  disk: OnDisk<H>,
  sharing: SharedByProcesses<H>,
): void {
  describe(
    `Holder check in a directory that does not exist with ${store.name}`,
    { todo: store.todo },
    () => {
      test('a look answers that nobody holds the key, and makes no directory', async () => {
        // Arrange
        await using directory = await new TemporaryFiles().directory(
          'mutex-test-',
        );
        const locks = join(directory.path, 'locks');
        await using host = disk.openIn(locks);
        const mutex = new Mutex(host.store);

        // Act
        const held = await mutex.isHeld('report:daily');

        // Assert
        assert.equal(held, false);
        assert.deepEqual(await readdir(directory.path), []);
      });
    },
  );
  describe(
    `Holder check across processes with ${store.name}`,
    { todo: store.todo },
    () => {
      test('a look leaves the files of a killed holder as they are', async (t) => {
        // Arrange: a holder process dies while it holds the key, and leaves its files.
        await using fixture = await store.fixture(process.env);
        await using host = await store.open(fixture.location);
        // The holder process must enter its task.
        await using holder = await new NodeCommand(
          holderSource(sharing.module, fixture.location),
          { name: 'holder', env: process.env, clock: globalThis },
        ).start({
          ready: { message: 'entered' },
          admit: (child) => sharing.admit(host, child),
          signal: t.signal,
        });
        holder.process.signal('SIGKILL');
        await holder.process.ended;
        const mutex = new Mutex(host.store);
        const files = await filesIn(fixture.location);

        // Act
        for (let look = 0; look < 5; look++) {
          await mutex.isHeld('report:daily');
        }

        // Assert: only a caller that acquires removes a gone holder.
        assert.deepEqual(await filesIn(fixture.location), files);
      });
    },
  );
}

// The host lock stores, whose locks are files in their directory. Each test
// opens its own directory, so the stores run at the same time.
describe('On disk', { concurrency: true }, () => {
  for (const store of [lockFile, ticketQueueFile, socket, sqlite])
    onDisk<Host>(store.subject, store.disk);
  // Not SocketStore: a look that finds no leader campaigns to lead, and a
  // campaign makes the directory and writes the term.
  for (const store of [lockFile, ticketQueueFile, sqlite])
    passiveLooks<Host>(store.subject, store.disk, store.sharing);
});
