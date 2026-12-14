import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
// The default export is the module object itself; syncBuiltinESMExports copies
// a function replaced on it to the named exports that durableWrite of
// @zukhruf/fs imports.
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { FileTokenSource } from './index.ts';

const real = { open: fsPromises.open, rename: fsPromises.rename };

type Disk = Partial<typeof real>;

// The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so a
// function of node:fs/promises is replaced once, for the whole process, by one
// that calls the fake of the onDisk scope it runs in, or the real function
// outside any. A fake that reaches the disk calls `real`, since the named
// exports lead back to the fake.
const disks = new AsyncLocalStorage<Disk>();
Object.assign(fsPromises, {
  open: (...args: Parameters<typeof real.open>) =>
    (disks.getStore()?.open ?? real.open)(...args),
  rename: (...args: Parameters<typeof real.rename>) =>
    (disks.getStore()?.rename ?? real.rename)(...args),
});
syncBuiltinESMExports();

/** Runs `scope` on `disk`: its fakes answer the calls of `scope`, and of each callback and promise started in it. */
function onDisk<T>(disk: Disk, scope: () => T): T {
  return disks.run(disk, scope);
}

type DiskEvent =
  | { op: 'write' | 'sync'; path: string }
  | { op: 'rename'; from: string; to: string };

/**
 * Records what this process asks the operating system to write and make
 * durable, by faking node:fs/promises `open` (and each handle's `writeFile`
 * and `sync`) and `rename`. It pins those Node APIs: an equivalent call such
 * as `fs.fsync(fd)` would not be seen. Every call still reaches the real disk.
 */
function recordDiskWrites() {
  const events: DiskEvent[] = [];
  return {
    events,
    /** The rename that put a new file into `directory`, and where it sits among the events. */
    replacementIn(directory: string) {
      const index = events.findIndex(
        (event) => event.op === 'rename' && dirname(event.to) === directory,
      );
      const event = events[index];
      assert.ok(
        event?.op === 'rename',
        'The file must be replaced in one step',
      );
      return { index, from: event.from, to: event.to };
    },
    async open(...args: Parameters<typeof real.open>) {
      const handle = await real.open(...args);
      const path = String(args[0]);
      const writeFile = handle.writeFile.bind(handle);
      const sync = handle.sync.bind(handle);
      handle.writeFile = async (...data: Parameters<typeof writeFile>) => {
        events.push({ op: 'write', path });
        return writeFile(...data);
      };
      handle.sync = async () => {
        events.push({ op: 'sync', path });
        return sync();
      };
      return handle;
    },
    async rename(...[from, to]: Parameters<typeof real.rename>) {
      events.push({ op: 'rename', from: String(from), to: String(to) });
      return real.rename(from, to);
    },
  };
}

/** Makes `sync` fail with `code`, as a file system would, on every handle opened at a path that `refused` matches. */
function refuseSync(refused: (path: string) => boolean, code: string) {
  return {
    async open(...args: Parameters<typeof real.open>) {
      const handle = await real.open(...args);
      if (refused(String(args[0]))) {
        handle.sync = async () => {
          throw Object.assign(new Error(`${code}: fsync failed`), {
            code,
            syscall: 'fsync',
          });
        };
      }
      return handle;
    },
  };
}

describe('FileTokenSource durability', () => {
  test('a minted token is written and on disk before it replaces the previous one', async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    const tokens = new FileTokenSource(directory.path, { clock: globalThis });
    const disk = recordDiskWrites();

    // Act
    const token = await onDisk(disk, () => tokens.next('product:42'));

    // Assert: content first, then its sync, then the one-step replacement, which holds the minted token.
    const replacement = disk.replacementIn(directory.path);
    const before = disk.events.slice(0, replacement.index);
    const written = before.findIndex(
      (event) => event.op === 'write' && event.path === replacement.from,
    );
    const synced = before.findIndex(
      (event) => event.op === 'sync' && event.path === replacement.from,
    );
    assert.ok(written >= 0, 'The new counter must be written');
    assert.ok(
      synced > written,
      'The new counter must reach the disk after it is written and before it replaces the old one',
    );
    assert.equal(
      await fsPromises.readFile(replacement.to, 'utf8'),
      token.toString(),
    );
  });

  test(
    'the replacement is on disk before next() returns, so a power loss cannot repeat a token',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows never syncs a directory'
          : false,
    },
    async () => {
      // Arrange
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fencing-',
      );
      const tokens = new FileTokenSource(directory.path, { clock: globalThis });
      const disk = recordDiskWrites();

      // Act
      await onDisk(disk, () => tokens.next('product:42'));

      // Assert
      const replacement = disk.replacementIn(directory.path);
      assert.ok(
        disk.events
          .slice(replacement.index + 1)
          .some(
            (event) => event.op === 'sync' && event.path === directory.path,
          ),
        'The directory that holds the replacement must reach the disk after the rename',
      );
    },
  );

  test('a token that cannot reach the disk leaves the directory as it was and does not use up a token', async () => {
    // Arrange: one token is minted, then the disk refuses to sync any new file in the directory.
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    const tokens = new FileTokenSource(directory.path, { clock: globalThis });
    const first = await tokens.next('product:42');
    const filesBefore = await fsPromises.readdir(directory.path);

    const disk = refuseSync((path) => dirname(path) === directory.path, 'EIO');

    // Act
    await assert.rejects(
      onDisk(disk, () => tokens.next('product:42')),
      { code: 'EIO' },
    );

    // Assert
    assert.deepEqual(
      await fsPromises.readdir(directory.path),
      filesBefore,
      'A failed mint must not leave its draft in the directory',
    );
    const next = await tokens.next('product:42');
    assert.equal(
      next.toString(),
      (BigInt(first.toString()) + 1n).toString(),
      'A failed mint must not use up a token',
    );
  });

  void test.each(
    [
      ['EINVAL', 'mints'],
      ['ENOTSUP', 'mints'],
      ['EIO', 'fails'],
    ] as const,
    ([code, outcome]) =>
      test(
        `a directory sync that fails with ${code} ${outcome === 'mints' ? 'still mints the token' : 'fails the mint'}`,
        {
          skip:
            process.platform === 'win32'
              ? 'Windows never syncs a directory'
              : false,
        },
        async () => {
          // Arrange: a file system whose directories answer fsync with `code`.
          await using directory = await new TemporaryFiles().directory(
            'zukhruf-fencing-',
          );
          const tokens = new FileTokenSource(directory.path, {
            clock: globalThis,
          });
          const disk = refuseSync((path) => path === directory.path, code);

          // Act
          const minting = onDisk(disk, () => tokens.next('product:42'));

          // Assert: a file system that cannot sync directories at all still works; a disk error does not pass silently.
          if (outcome === 'mints') {
            const first = await minting;
            const second = await onDisk(disk, () => tokens.next('product:42'));
            assert.ok(
              second.isNewerThan(first),
              'Tokens must still be minted, each newer than the last',
            );
          } else {
            await assert.rejects(minting, { code });
          }
        },
      ),
  );
});
