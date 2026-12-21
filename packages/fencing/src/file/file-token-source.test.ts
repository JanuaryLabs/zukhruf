import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
// The default export is the module object itself; syncBuiltinESMExports copies
// a function replaced on it to the named exports that durableWrite of
// @zukhruf/fs imports.
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { describe } from 'node:test';

import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';

import { FileTokenSource } from './index.ts';

const real = { open: fsPromises.open };

type Disk = Partial<typeof real>;

// The tests of a file run at the same time (ADR 0026 of @zukhruf/nx), so
// `open` of node:fs/promises is replaced once, for the whole process, by one
// that calls the fake of the onDisk scope it runs in, or the real function
// outside any. A fake that reaches the disk calls `real`, since the named
// exports lead back to the fake.
const disks = new AsyncLocalStorage<Disk>();
Object.assign(fsPromises, {
  open: (...args: Parameters<typeof real.open>) =>
    (disks.getStore()?.open ?? real.open)(...args),
});
syncBuiltinESMExports();

/** Runs `scope` on `disk`: its fakes answer the calls of `scope`, and of each callback and promise started in it. */
function onDisk<T>(disk: Disk, scope: () => T): T {
  return disks.run(disk, scope);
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
  // How durableWrite of @zukhruf/fs orders the write, the syncs and the rename
  // is proven by its own tests (replace-in-one-step.test.ts).
  test("a minted token is the content of its key's counter file when next() returns", async () => {
    // Arrange
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    const tokens = new FileTokenSource(directory.path, { clock: globalThis });

    // Act
    const token = await tokens.next('product:42');

    // Assert
    assert.equal(
      await fsPromises.readFile(
        join(directory.path, 'product%3A42.fence'),
        'utf8',
      ),
      token.toString(),
    );
  });

  test('a token that cannot reach the disk leaves the directory as it was and does not use up a token', async () => {
    // Arrange: one token is minted, then the disk refuses to sync any new file in the directory.
    await using directory = await new TemporaryFiles().directory(
      'zukhruf-fencing-',
    );
    const tokens = new FileTokenSource(directory.path, { clock: globalThis });
    const first = await tokens.next('product:42');
    const filesBefore = await fsPromises.readdir(directory.path);

    // A fake: no non-root way makes a real fsync fail.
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

  test(
    'a directory sync that fails with EIO fails the mint',
    {
      skip:
        process.platform === 'win32'
          ? 'Windows never syncs a directory'
          : false,
    },
    async () => {
      // Arrange: a file system whose directories answer fsync with EIO.
      await using directory = await new TemporaryFiles().directory(
        'zukhruf-fencing-',
      );
      const tokens = new FileTokenSource(directory.path, {
        clock: globalThis,
      });
      // A fake: no non-root way makes a real fsync fail.
      const disk = refuseSync((path) => path === directory.path, 'EIO');

      // Act
      const minting = onDisk(disk, () => tokens.next('product:42'));

      // Assert
      await assert.rejects(minting, { code: 'EIO' });
    },
  );
});
